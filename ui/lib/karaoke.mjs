import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export const KARAOKE_MODES = {
  umx: {
    id: "umx",
    label: "Fast",
    latency_ms: 2500,
    latency_label: "~2.5s latency",
    model_relpath: "umx/model.onnx",
  },
  mdx_kara: {
    id: "mdx_kara",
    label: "Studio",
    latency_ms: 6300,
    latency_label: "~6.3s latency",
    model_relpath: "UVR_MDXNET_KARA.onnx",
  },
};

function expandHome(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function clampVocalLevel(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 100;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function normalizeMode(mode) {
  if (mode && KARAOKE_MODES[mode]) return mode;
  return "umx";
}

/**
 * Resolve karaoke paths from config / env with sensible ~/audio defaults.
 */
export function resolveKaraokePaths(config = {}) {
  const audioHome = expandHome(
    process.env.AUDIO_HOME ||
      config.audio_home ||
      path.join(os.homedir(), "audio")
  );
  const karaokePython = expandHome(
    process.env.KARAOKE_PYTHON ||
      config.karaoke_python ||
      path.join(audioHome, "karaoke-venv", "bin", "python3")
  );
  const modelsDir = expandHome(
    process.env.KARAOKE_MODELS_DIR ||
      config.karaoke_models_dir ||
      path.join(audioHome, "karaoke-venv", "models")
  );
  const runDir = expandHome(
    process.env.KARAOKE_RUN_DIR ||
      config.karaoke_run_dir ||
      path.join(audioHome, "owntone", "var", "run")
  );
  const controlPath =
    process.env.KARAOKE_CONTROL ||
    config.karaoke_control_path ||
    path.join(runDir, "karaoke-control.json");
  const statusPath =
    process.env.KARAOKE_STATUS ||
    config.karaoke_status_path ||
    path.join(runDir, "karaoke-status.json");
  const workerPath = expandHome(
    process.env.KARAOKE_WORKER ||
      config.karaoke_worker_path ||
      path.join(audioHome, "owntone", "bin", "karaoke_worker.py")
  );

  return {
    audioHome,
    karaokePython,
    modelsDir,
    runDir,
    controlPath,
    statusPath,
    workerPath,
  };
}

export function probeKaraokeAvailability(paths) {
  const pythonOk =
    fs.existsSync(paths.karaokePython) &&
    (() => {
      try {
        fs.accessSync(paths.karaokePython, fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    })();
  const workerOk = fs.existsSync(paths.workerPath);
  const modes = {};
  for (const [id, meta] of Object.entries(KARAOKE_MODES)) {
    const modelPath = path.join(paths.modelsDir, meta.model_relpath);
    modes[id] = {
      ...meta,
      model_path: modelPath,
      model_ok: fs.existsSync(modelPath),
    };
  }
  const anyModel = Object.values(modes).some((m) => m.model_ok);
  const available = pythonOk && workerOk && anyModel;
  let hint = null;
  if (!available) {
    if (!pythonOk) {
      hint = "Karaoke venv not found (set karaoke_python in syncroom-config.json)";
    } else if (!workerOk) {
      hint = "karaoke_worker.py not installed under owntone/bin";
    } else if (!anyModel) {
      hint = "No Karaoke ONNX models found under karaoke models dir";
    } else {
      hint = "Karaoke runtime not configured";
    }
  }
  return { available, pythonOk, workerOk, modes, hint };
}

function readJsonFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(obj) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

/**
 * Create the Karaoke controller used by the UI server.
 * Does not spawn the ML worker — blackhole-to-pipe.py owns that lifecycle.
 */
export function createKaraokeController({
  config = {},
  log = console.log,
  onChange = null,
  clock = () => Date.now(),
} = {}) {
  const paths = resolveKaraokePaths(config);
  let desired = {
    enabled: false,
    vocal_level: 100,
    mode: "umx",
  };

  // Seed from existing control file if present (survives UI restarts).
  const existing = readJsonFile(paths.controlPath);
  if (existing && typeof existing === "object") {
    desired = {
      enabled: Boolean(existing.enabled),
      vocal_level: clampVocalLevel(existing.vocal_level ?? 100),
      mode: normalizeMode(existing.mode),
    };
  } else {
    try {
      writeJsonAtomic(paths.controlPath, {
        ...desired,
        updated_at: clock() / 1000,
      });
    } catch (err) {
      log("[Karaoke] could not seed control file:", err.message);
    }
  }

  function availability() {
    return probeKaraokeAvailability(paths);
  }

  function readStatusFile() {
    return readJsonFile(paths.statusPath) || {};
  }

  function writeControl() {
    writeJsonAtomic(paths.controlPath, {
      enabled: desired.enabled,
      vocal_level: desired.vocal_level,
      mode: desired.mode,
      updated_at: clock() / 1000,
    });
  }

  function snapshot() {
    const avail = availability();
    const statusFile = readStatusFile();
    const mode = normalizeMode(desired.mode);
    const modeMeta = KARAOKE_MODES[mode];

    let status = "off";
    let error = null;
    let latency_ms = null;
    let latency_label = null;
    let provider = null;
    let worker_pid = null;

    if (!avail.available) {
      status = "unavailable";
      error = avail.hint;
    } else if (!desired.enabled) {
      status = "off";
    } else {
      const remote = String(statusFile.status || "").toLowerCase();
      if (remote === "active" || remote === "on") {
        status = "active";
        latency_ms = Number(statusFile.latency_ms) || modeMeta.latency_ms;
        latency_label = statusFile.latency_label || modeMeta.latency_label;
        provider = statusFile.provider || null;
        worker_pid = statusFile.worker_pid || null;
      } else if (remote === "loading" || remote === "starting") {
        status = "loading";
        latency_ms = modeMeta.latency_ms;
        latency_label = modeMeta.latency_label;
      } else if (remote === "error") {
        status = "error";
        error = statusFile.error || "Karaoke worker error";
      } else if (remote === "unavailable") {
        status = "unavailable";
        error = statusFile.error || avail.hint;
      } else {
        // Control says on but bridge has not reported yet.
        status = "loading";
        latency_ms = modeMeta.latency_ms;
        latency_label = modeMeta.latency_label;
      }
      if (statusFile.error && status === "error") {
        error = statusFile.error;
      }
    }

    return {
      enabled: desired.enabled,
      vocal_level: desired.vocal_level,
      mode,
      status,
      available: avail.available,
      latency_ms,
      latency_label,
      provider,
      worker_pid,
      error,
      hint: avail.hint,
      modes: Object.values(KARAOKE_MODES).map((m) => ({
        id: m.id,
        label: m.label,
        latency_ms: m.latency_ms,
        latency_label: m.latency_label,
        model_ok: avail.modes[m.id]?.model_ok || false,
      })),
      paths: {
        python: paths.karaokePython,
        models_dir: paths.modelsDir,
        control: paths.controlPath,
        status: paths.statusPath,
        worker: paths.workerPath,
      },
    };
  }

  function apply(patch = {}) {
    const next = { ...desired };
    if (typeof patch.enabled === "boolean") next.enabled = patch.enabled;
    if (patch.vocal_level !== undefined) next.vocal_level = clampVocalLevel(patch.vocal_level);
    if (patch.mode !== undefined) next.mode = normalizeMode(patch.mode);

    const avail = availability();
    if (next.enabled && !avail.available) {
      return {
        ok: false,
        status: 503,
        error: avail.hint || "Karaoke unavailable",
        karaoke: snapshot(),
      };
    }

    // If enabling a mode whose model is missing, reject.
    if (next.enabled) {
      const modeOk = avail.modes[next.mode]?.model_ok;
      if (!modeOk) {
        return {
          ok: false,
          status: 503,
          error: `Model for mode "${next.mode}" not found`,
          karaoke: snapshot(),
        };
      }
    }

    desired = next;
    try {
      writeControl();
    } catch (err) {
      log("[Karaoke] control write failed:", err.message);
      return {
        ok: false,
        status: 500,
        error: err.message,
        karaoke: snapshot(),
      };
    }
    if (typeof onChange === "function") {
      try {
        onChange(snapshot());
      } catch {}
    }
    return { ok: true, status: 200, karaoke: snapshot() };
  }

  return {
    paths,
    availability,
    snapshot,
    apply,
    getDesired: () => ({ ...desired }),
  };
}
