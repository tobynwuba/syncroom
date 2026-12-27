import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { defaultOwntoneLogPath } from "./sync-health.mjs";

export const DEFAULT_PRESETS = Object.freeze({
  "all-speakers": {
    label: "All Speakers",
    outputs: ["*"],
  },
});

export function cloneDefaultPresets() {
  return {
    "all-speakers": {
      label: DEFAULT_PRESETS["all-speakers"].label,
      outputs: [...DEFAULT_PRESETS["all-speakers"].outputs],
    },
  };
}

/**
 * Normalize a speaker or Mac name for resilient comparison (straight vs curly
 * apostrophes, whitespace, case).
 */
export function normalizeOutputName(name) {
  return String(name || "")
    .trim()
    .replace(/[\u2018\u2019\u2032]/g, "'")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/**
 * Detect this Mac's local names (ComputerName, LocalHostName, hostname) so
 * SyncRoom can hide the Mac's own AirPlay receiver by default.
 */
export function detectLocalMacNames() {
  const names = new Set();
  if (process.env.SYNCROOM_LOCAL_MAC_NAMES) {
    for (const part of process.env.SYNCROOM_LOCAL_MAC_NAMES.split(",")) {
      const trimmed = part.trim();
      if (trimmed) names.add(trimmed);
    }
    return [...names];
  }
  if (process.platform === "darwin") {
    for (const key of ["ComputerName", "LocalHostName"]) {
      try {
        const out = execFileSync("/usr/sbin/scutil", ["--get", key], {
          encoding: "utf8",
          timeout: 1500,
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (out) names.add(out);
      } catch {}
    }
  }
  const host = os.hostname();
  if (host) {
    names.add(host);
    names.add(host.replace(/\.local$/i, ""));
  }
  return [...names];
}

/**
 * Turn a preset label into a URL-safe slug id unique within existingPresets.
 */
export function slugifyPresetId(label, existingPresets = {}, keepId = null) {
  let base = String(label || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!base) base = "preset";
  if (base.length > 48) base = base.slice(0, 48).replace(/-+$/g, "") || "preset";
  if (keepId && base === keepId) return base;
  if (!existingPresets[base]) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = base + "-" + i;
    if (!existingPresets[candidate]) return candidate;
  }
  return base + "-" + Date.now();
}

/**
 * Validate and normalize preset input { label, outputs }.
 */
export function validatePresetInput(input) {
  const label = String(input?.label ?? "").trim();
  if (!label) return { ok: false, error: "Preset name is required" };
  if (label.length > 60) return { ok: false, error: "Preset name must be 60 characters or fewer" };

  if (!Array.isArray(input?.outputs)) {
    return { ok: false, error: "Preset outputs must be an array of speaker names" };
  }
  const seen = new Set();
  const outputs = [];
  for (const raw of input.outputs) {
    const name = String(raw ?? "").trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    outputs.push(name);
  }
  if (outputs.length === 0) {
    return { ok: false, error: "Select at least one speaker for this preset" };
  }
  return { ok: true, preset: { label, outputs } };
}

/**
 * Persist updated presets into CONFIG_PATH atomically without clobbering other
 * settings in the file.
 */

/**
 * Validate and sanitize a Spotify Connect device name.
 */
export function validateDeviceName(raw) {
  const cleaned = String(raw ?? "").replace(/[\r\n\t"\\]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return { ok: false, error: "Device name is required" };
  if (cleaned.length > 60) return { ok: false, error: "Device name must be 60 characters or fewer" };
  return { ok: true, deviceName: cleaned };
}

/**
 * Persist connect_device_name into CONFIG_PATH atomically without clobbering
 * other settings.
 */
export function saveDeviceNameToConfig(configPath, deviceName) {
  let existing = {};
  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed;
      }
    }
  } catch (err) {
    throw new Error("Could not read existing config at " + configPath + ": " + err.message);
  }
  const next = { ...existing, connect_device_name: deviceName };
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = configPath + ".tmp." + process.pid + "." + Date.now();
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, configPath);
  return fs.statSync(configPath).mtimeMs;
}

/**
 * Update --device-name "..." in start-soloist.sh atomically, keeping file mode.
 */
export function updateSoloistDeviceNameScript(scriptPath, deviceName) {
  if (!scriptPath || !fs.existsSync(scriptPath)) {
    return { updated: false, reason: "script_not_found" };
  }
  const orig = fs.readFileSync(scriptPath, "utf8");
  const stat = fs.statSync(scriptPath);
  const re = /(--device-name\s+)"[^"]*"/;
  if (!re.test(orig)) {
    return { updated: false, reason: "flag_not_found" };
  }
  // start-soloist.sh runs under zsh, where $, ` and \ are special inside double quotes.
  const escaped = String(deviceName)
    .replace(/\\/g, "\\\\")
    .replace(/\$/g, "\\\$")
    .replace(/`/g, "\\`");
  const next = orig.replace(re, (_match, flag) => flag + '"' + escaped + '"');
  if (next === orig) {
    return { updated: true, unchanged: true };
  }
  const tmpPath = scriptPath + ".tmp." + process.pid + "." + Date.now();
  fs.writeFileSync(tmpPath, next, { encoding: "utf8", mode: stat.mode });
  fs.renameSync(tmpPath, scriptPath);
  return { updated: true, unchanged: false };
}

export function savePresetsToConfig(configPath, presets) {
  let existing = {};
  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed;
      }
    }
  } catch (err) {
    throw new Error("Could not read existing config at " + configPath + ": " + err.message);
  }
  const next = { ...existing, presets };
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = configPath + ".tmp." + process.pid + "." + Date.now();
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, configPath);
  return fs.statSync(configPath).mtimeMs;
}

export function normalizePresetsObject(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return cloneDefaultPresets();
  }
  const out = {};
  for (const [id, p] of Object.entries(raw)) {
    if (!p || typeof p !== "object") continue;
    const label = String(p.label || id).trim();
    const outputs = Array.isArray(p.outputs)
      ? p.outputs.map((s) => String(s || "").trim()).filter(Boolean)
      : [];
    out[id] = { label: label || id, outputs };
  }
  return out;
}

/**
 * Load SyncRoom UI config from CONFIG_PATH / config.json with env overrides.
 * @param {string} uiDir Absolute path to the ui/ directory (parent of public/).
 */
export function loadConfig(uiDir) {
  const CONFIG_PATH = process.env.CONFIG_PATH || path.join(uiDir, "config.json");
  let fileConfig = {};
  let configMtimeMs = 0;
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      configMtimeMs = fs.statSync(CONFIG_PATH).mtimeMs;
      fileConfig = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    }
  } catch (err) {
    console.error("Could not read " + CONFIG_PATH + ": " + err.message);
  }

  function setting(envName, key, fallback) {
    if (process.env[envName] !== undefined && process.env[envName] !== "") return process.env[envName];
    if (fileConfig[key] !== undefined && fileConfig[key] !== null) return fileConfig[key];
    return fallback;
  }

  function boolSetting(envName, key, fallback) {
    const raw = setting(envName, key, fallback);
    if (typeof raw === "boolean") return raw;
    if (typeof raw === "string") {
      const low = raw.trim().toLowerCase();
      if (low === "false" || low === "0" || low === "no") return false;
      if (low === "true" || low === "1" || low === "yes") return true;
    }
    return Boolean(raw);
  }

  const PORT = Number(setting("PORT", "port", 8080));
  const HOST = String(setting("HOST", "host", "0.0.0.0"));
  const OWNTONE_BASE = String(setting("OWNTONE_URL", "owntone_url", "http://127.0.0.1:3689"));
  const soloistWs = new URL(String(setting("SOLOIST_WS_URL", "soloist_ws_url", "ws://127.0.0.1:8081")));
  const SOLOIST_WS_HOST = soloistWs.hostname;
  const SOLOIST_WS_PORT = Number(soloistWs.port || 8081);

  // Optional RTSP GET /info probe of one AirPlay receiver (for example the main
  // AirPlay 2 speakers). Leave airplay_probe_host empty to disable the probe.
  const AIRPLAY_PROBE_HOST = String(setting("AIRPLAY_PROBE_HOST", "airplay_probe_host", ""));
  const AIRPLAY_PROBE_PORT = Number(setting("AIRPLAY_PROBE_PORT", "airplay_probe_port", 7000));
  const AIRPLAY_PROBE_LABEL = String(setting("AIRPLAY_PROBE_LABEL", "airplay_probe_label", "AirPlay receiver"));

  // launchd label of the OwnTone LaunchAgent, used by the restart button.
  const OWNTONE_LAUNCHD_LABEL = String(
    setting("OWNTONE_LAUNCHD_LABEL", "owntone_launchd_label", "com." + (process.env.USER || "YOUR_USER") + ".owntone")
  );

  // launchd label of the Soloist LaunchAgent, used when applying a new Spotify Connect name.
  const SOLOIST_LAUNCHD_LABEL = String(
    setting("SOLOIST_LAUNCHD_LABEL", "soloist_launchd_label", "com." + (process.env.USER || "YOUR_USER") + ".soloist")
  );

  const CONNECT_DEVICE_NAME = String(setting("CONNECT_DEVICE_NAME", "connect_device_name", "SyncRoom"));

  // Auto-pause OwnTone when Spotify Connect has been idle this many seconds (0 = off).
  const AUTO_PAUSE_IDLE_SEC = Number(setting("AUTO_PAUSE_IDLE_SEC", "auto_pause_idle_sec", 20));

  // OwnTone daemon log path for PulseAudio underrun / sync-slip detection.
  // Empty config/env values fall back to ~/audio/owntone/var/log/owntone.log.
  const OWNTONE_LOG_PATH = String(
    setting("OWNTONE_LOG_PATH", "owntone_log_path", "") || defaultOwntoneLogPath()
  );

  // Hide this Mac's own AirPlay receiver by default (use local PulseAudio output instead).
  const HIDE_SELF_AIRPLAY = boolSetting("HIDE_SELF_AIRPLAY", "hide_self_airplay", true);
  const LOCAL_MAC_NAMES = Array.isArray(fileConfig.local_mac_names)
    ? fileConfig.local_mac_names.map((s) => String(s || "").trim()).filter(Boolean)
    : detectLocalMacNames();

  // Presets: { "<id>": { "label": "...", "outputs": ["<OwnTone output name>", ...] } }
  // Generic default when no presets are present in syncroom-config.json.
  const PRESET_CONFIG =
    fileConfig.presets && typeof fileConfig.presets === "object" && !Array.isArray(fileConfig.presets)
      ? normalizePresetsObject(fileConfig.presets)
      : cloneDefaultPresets();

  // Optional Karaoke runtime (venv + ONNX models). Empty values use ~/audio defaults.
  const KARAOKE_PYTHON = String(setting("KARAOKE_PYTHON", "karaoke_python", ""));
  const KARAOKE_MODELS_DIR = String(setting("KARAOKE_MODELS_DIR", "karaoke_models_dir", ""));
  const AUDIO_HOME = String(setting("AUDIO_HOME", "audio_home", ""));
  const resolvedAudioHome = AUDIO_HOME || path.join(os.homedir(), "audio");
  const SOLOIST_SCRIPT_PATH = String(
    setting("SOLOIST_SCRIPT_PATH", "soloist_script_path", path.join(resolvedAudioHome, "soloist", "bin", "start-soloist.sh"))
  );

  return {
    CONFIG_PATH,
    configMtimeMs,
    fileConfig,
    setting,
    PORT,
    HOST,
    OWNTONE_BASE,
    SOLOIST_WS_HOST,
    SOLOIST_WS_PORT,
    AIRPLAY_PROBE_HOST,
    AIRPLAY_PROBE_PORT,
    AIRPLAY_PROBE_LABEL,
    OWNTONE_LAUNCHD_LABEL,
    SOLOIST_LAUNCHD_LABEL,
    SOLOIST_SCRIPT_PATH,
    CONNECT_DEVICE_NAME,
    AUTO_PAUSE_IDLE_SEC,
    OWNTONE_LOG_PATH,
    HIDE_SELF_AIRPLAY,
    LOCAL_MAC_NAMES,
    PRESET_CONFIG,
    KARAOKE_PYTHON,
    KARAOKE_MODELS_DIR,
    AUDIO_HOME,
  };
}
