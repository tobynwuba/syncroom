#!/usr/bin/env node
/**
 * Karaoke API, config, state, and UI-wiring smoke tests.
 * Run: node ui/tests/test-karaoke.mjs
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createKaraokeController,
  probeKaraokeAvailability,
  resolveKaraokePaths,
  KARAOKE_MODES,
} from "../lib/karaoke.mjs";
import { buildUnifiedState } from "../lib/unified-state.mjs";
import { createHttpServer } from "../lib/http-api.mjs";
import { loadConfig } from "../lib/config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(__dirname, "..");
const PUBLIC_DIR = path.join(UI_DIR, "public");

let failed = 0;

function assert(cond, msg) {
  if (!cond) {
    failed += 1;
    console.error("FAIL:", msg);
  } else {
    console.log("ok:", msg);
  }
}

function section(title) {
  console.log("\n== " + title + " ==");
}

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(p, body) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
}

function request(server, method, urlPath, bodyObj) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    const body = bodyObj === undefined ? null : JSON.stringify(bodyObj);
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: urlPath,
        method,
        headers: body
          ? {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(body),
            }
          : {},
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, body: text, json });
        });
      }
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

section("resolveKaraokePaths + availability");
{
  const tmp = mkTempDir("syncroom-karaoke-paths-");
  const python = path.join(tmp, "bin", "python3");
  const worker = path.join(tmp, "owntone", "bin", "karaoke_worker.py");
  const models = path.join(tmp, "models");
  writeFile(python, "#!/bin/sh\n");
  fs.chmodSync(python, 0o755);
  writeFile(worker, "# worker\n");
  writeFile(path.join(models, "umx", "model.onnx"), "fake");

  const paths = resolveKaraokePaths({
    audio_home: tmp,
    karaoke_python: python,
    karaoke_models_dir: models,
    karaoke_worker_path: worker,
    karaoke_run_dir: path.join(tmp, "run"),
  });
  assert(paths.karaokePython === python, "resolves karaoke_python");
  assert(paths.modelsDir === models, "resolves models dir");
  assert(paths.workerPath === worker, "resolves worker path");

  const avail = probeKaraokeAvailability(paths);
  assert(avail.available === true, "available when python+worker+umx model exist");
  assert(avail.modes.umx.model_ok === true, "umx model_ok");
  assert(avail.modes.mdx_kara.model_ok === false, "mdx model missing is ok=false");

  const missing = probeKaraokeAvailability({
    ...paths,
    karaokePython: path.join(tmp, "missing-python"),
  });
  assert(missing.available === false, "unavailable without python");
  assert(/venv|karaoke_python/i.test(missing.hint || ""), "hint mentions missing venv/python");
}

section("createKaraokeController control file + snapshot");
{
  const tmp = mkTempDir("syncroom-karaoke-ctrl-");
  const python = path.join(tmp, "python3");
  const worker = path.join(tmp, "karaoke_worker.py");
  const models = path.join(tmp, "models");
  const runDir = path.join(tmp, "run");
  writeFile(python, "#!/bin/sh\n");
  fs.chmodSync(python, 0o755);
  writeFile(worker, "#\n");
  writeFile(path.join(models, "umx", "model.onnx"), "x");
  writeFile(path.join(models, "UVR_MDXNET_KARA.onnx"), "x");

  let changeCount = 0;
  const karaoke = createKaraokeController({
    config: {
      karaoke_python: python,
      karaoke_models_dir: models,
      karaoke_worker_path: worker,
      karaoke_run_dir: runDir,
      audio_home: tmp,
    },
    log: () => {},
    onChange: () => {
      changeCount += 1;
    },
    clock: () => 1_700_000_000_000,
  });

  const snap0 = karaoke.snapshot();
  assert(snap0.enabled === false, "default enabled=false");
  assert(snap0.vocal_level === 100, "default vocal_level=100");
  assert(snap0.mode === "umx", "default mode=umx");
  assert(snap0.status === "off", "default status=off");
  assert(snap0.available === true, "snapshot available");
  assert(Array.isArray(snap0.modes) && snap0.modes.length === 2, "modes listed");

  const ctrl0 = JSON.parse(fs.readFileSync(path.join(runDir, "karaoke-control.json"), "utf8"));
  assert(ctrl0.enabled === false, "control file seeded disabled");

  const on = karaoke.apply({ enabled: true, vocal_level: 0, mode: "umx" });
  assert(on.ok === true, "enable returns ok");
  assert(on.karaoke.enabled === true, "enabled in result");
  assert(on.karaoke.vocal_level === 0, "vocal_level 0 applied");
  assert(on.karaoke.status === "loading", "status loading until bridge reports");
  assert(changeCount >= 1, "onChange fired");

  const ctrl1 = JSON.parse(fs.readFileSync(path.join(runDir, "karaoke-control.json"), "utf8"));
  assert(ctrl1.enabled === true && ctrl1.vocal_level === 0, "control file updated");

  // Simulate bridge/worker becoming active.
  writeFile(
    path.join(runDir, "karaoke-status.json"),
    JSON.stringify({
      status: "active",
      enabled: true,
      mode: "umx",
      vocal_level: 0,
      latency_ms: 2500,
      latency_label: "~2.5s latency",
      provider: "CPUExecutionProvider",
      worker_pid: 12345,
      error: null,
    })
  );
  const snapActive = karaoke.snapshot();
  assert(snapActive.status === "active", "reads active status from file");
  assert(snapActive.latency_ms === 2500, "latency_ms from status");
  assert(snapActive.provider === "CPUExecutionProvider", "provider from status");

  const level = karaoke.apply({ vocal_level: 50 });
  assert(level.ok && level.karaoke.vocal_level === 50, "vocal_level updates live");

  const mode = karaoke.apply({ mode: "mdx_kara" });
  assert(mode.ok && mode.karaoke.mode === "mdx_kara", "mode switch to Studio");

  const off = karaoke.apply({ enabled: false });
  assert(off.ok && off.karaoke.enabled === false, "disable works");
  assert(off.karaoke.status === "off", "status off when disabled");
}

section("unavailable enable is rejected");
{
  const tmp = mkTempDir("syncroom-karaoke-unavail-");
  const karaoke = createKaraokeController({
    config: {
      karaoke_python: path.join(tmp, "missing"),
      karaoke_models_dir: path.join(tmp, "models"),
      karaoke_worker_path: path.join(tmp, "missing_worker.py"),
      karaoke_run_dir: path.join(tmp, "run"),
      audio_home: tmp,
    },
    log: () => {},
  });
  const res = karaoke.apply({ enabled: true });
  assert(res.ok === false && res.status === 503, "enable rejected with 503");
  assert(res.karaoke.status === "unavailable", "snapshot stays unavailable");
}

section("buildUnifiedState includes karaoke + signal path node");
{
  const baseArgs = {
    state: {
      owntone: {
        connected: true,
        wsConnected: true,
        config: { version: "29.4" },
        outputs: [{ id: "1", name: "Living Room", selected: true, type: "airplay", format: "alac", offset_ms: 0 }],
        player: { state: "play", volume: 40 },
        lastUpdated: Date.now(),
      },
      spotify: {
        connected: true,
        active: true,
        playing: true,
        title: "Test Track",
        artist: "Artist",
        album: "Album",
        artwork_url: null,
        duration_ms: 180000,
        position_ms: 1000,
        position_updated_at: Date.now(),
        device_name: "SyncRoom",
      },
      pipeline: { blackhole_sample_rate_hz: 44100 },
    },
    connectDeviceName: "SyncRoom",
    presetConfig: {},
    currentQueueItem: () => null,
    isPipeItem: () => true,
    syncHealthPayload: () => ({ slip_detected: false }),
  };

  const off = buildUnifiedState({
    ...baseArgs,
    karaokeSnapshot: {
      enabled: false,
      vocal_level: 100,
      mode: "umx",
      status: "off",
      available: true,
      latency_ms: null,
      latency_label: null,
      error: null,
      hint: null,
      modes: Object.values(KARAOKE_MODES),
    },
  });
  assert(off.karaoke && off.karaoke.status === "off", "unified state has karaoke off");
  assert(
    !off.signalPath.nodes.some((n) => n.stage === "Karaoke"),
    "no Karaoke signal-path node when off"
  );

  const on = buildUnifiedState({
    ...baseArgs,
    karaokeSnapshot: {
      enabled: true,
      vocal_level: 25,
      mode: "mdx_kara",
      status: "active",
      available: true,
      latency_ms: 6300,
      latency_label: "~6.3s latency",
      error: null,
      hint: null,
      modes: Object.values(KARAOKE_MODES),
    },
  });
  const node = on.signalPath.nodes.find((n) => n.stage === "Karaoke");
  assert(Boolean(node), "Karaoke node present when enabled");
  assert(/Studio/.test(node.title), "signal path titles Studio mode");
  assert(/25%/.test(node.detail), "signal path shows vocal level");
}

section("config loads karaoke keys");
{
  const tmp = mkTempDir("syncroom-karaoke-cfg-");
  writeFile(
    path.join(tmp, "config.json"),
    JSON.stringify({
      port: 8099,
      karaoke_python: "/tmp/fake-karaoke-python",
      karaoke_models_dir: "/tmp/fake-models",
      audio_home: "/tmp/fake-audio",
    })
  );
  const prev = process.env.CONFIG_PATH;
  process.env.CONFIG_PATH = path.join(tmp, "config.json");
  const cfg = loadConfig(UI_DIR);
  assert(cfg.KARAOKE_PYTHON === "/tmp/fake-karaoke-python", "config karaoke_python");
  assert(cfg.KARAOKE_MODELS_DIR === "/tmp/fake-models", "config karaoke_models_dir");
  assert(cfg.AUDIO_HOME === "/tmp/fake-audio", "config audio_home");
  if (prev === undefined) delete process.env.CONFIG_PATH;
  else process.env.CONFIG_PATH = prev;
}

section("HTTP GET/POST /api/karaoke + /api/state");
{
  const tmp = mkTempDir("syncroom-karaoke-http-");
  const python = path.join(tmp, "python3");
  const worker = path.join(tmp, "karaoke_worker.py");
  const models = path.join(tmp, "models");
  const runDir = path.join(tmp, "run");
  writeFile(python, "#!/bin/sh\n");
  fs.chmodSync(python, 0o755);
  writeFile(worker, "#\n");
  writeFile(path.join(models, "umx", "model.onnx"), "x");

  const karaoke = createKaraokeController({
    config: {
      karaoke_python: python,
      karaoke_models_dir: models,
      karaoke_worker_path: worker,
      karaoke_run_dir: runDir,
      audio_home: tmp,
    },
    log: () => {},
  });

  const state = {
    owntone: {
      connected: true,
      wsConnected: false,
      lastUpdated: Date.now(),
      outputs: [],
      player: { state: "stop", volume: 0 },
      config: { version: "29.4" },
    },
    spotify: { connected: false },
    pipeline: { blackhole_sample_rate_hz: 44100 },
  };

  const buildUnified = () =>
    buildUnifiedState({
      state,
      connectDeviceName: "SyncRoom",
      presetConfig: {},
      currentQueueItem: () => null,
      isPipeItem: () => false,
      syncHealthPayload: () => ({}),
      karaokeSnapshot: karaoke.snapshot(),
    });

  const server = createHttpServer({
    publicDir: PUBLIC_DIR,
    state,
    sseClients: new Set(),
    log: () => {},
    buildUnifiedState: buildUnified,
    owntone: {
      refreshOwnTone: async () => {},
      owntoneFetch: async () => ({ ok: true, status: 200, json: {} }),
      resyncOwnTone: async () => ({ ok: true, status: 200 }),
      syncHealthPayload: () => ({}),
    },
    soloist: { sendSoloistCommand: () => {} },
    karaoke,
    config: {
      OWNTONE_BASE: "http://127.0.0.1:3689",
      OWNTONE_LAUNCHD_LABEL: "com.test.owntone",
      PRESET_CONFIG: {},
      SOLOIST_WS_HOST: "127.0.0.1",
      SOLOIST_WS_PORT: 24879,
      AIRPLAY_PROBE_HOST: "",
      AIRPLAY_PROBE_PORT: 7000,
      AIRPLAY_PROBE_LABEL: "test",
    },
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const get0 = await request(server, "GET", "/api/karaoke");
    assert(get0.status === 200, "GET /api/karaoke 200");
    assert(get0.json.enabled === false, "GET default off");
    assert(get0.json.available === true, "GET available true in fixture");

    const bad = await request(server, "POST", "/api/karaoke", {});
    assert(bad.status === 400, "POST empty body -> 400");

    const postOn = await request(server, "POST", "/api/karaoke", {
      enabled: true,
      vocal_level: 10,
      mode: "umx",
    });
    assert(postOn.status === 200 && postOn.json.ok === true, "POST enable ok");
    assert(postOn.json.karaoke.enabled === true, "POST returns karaoke.enabled");
    assert(postOn.json.state?.karaoke?.enabled === true, "POST returns unified state.karaoke");

    const st = await request(server, "GET", "/api/state");
    assert(st.status === 200, "GET /api/state 200");
    assert(st.json.karaoke?.enabled === true, "/api/state reflects karaoke enabled");
    assert(st.json.karaoke?.vocal_level === 10, "/api/state reflects vocal_level");

    const postOff = await request(server, "POST", "/api/karaoke", { enabled: false });
    assert(postOff.json.karaoke.enabled === false, "POST disable ok");

    // UI wiring: index and app expose karaoke controls.
    const index = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
    assert(index.includes('id="karaoke-toggle-btn"'), "index has karaoke chip");
    assert(index.includes('id="karaoke-enabled"'), "index has karaoke toggle");
    assert(index.includes('id="karaoke-vocals"'), "index has vocals slider");
    assert(index.includes("karaoke-mode-umx"), "index has Fast mode");
    assert(index.includes("karaoke-mode-mdx_kara"), "index has Studio mode");

    const app = fs.readFileSync(path.join(PUBLIC_DIR, "app.js"), "utf8");
    assert(app.includes("renderKaraoke"), "app.js wires renderKaraoke");
    assert(app.includes('/api/karaoke'), "app.js calls /api/karaoke");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

console.log("\n" + (failed === 0 ? "All karaoke checks passed" : failed + " failed"));
if (failed > 0) process.exit(1);
