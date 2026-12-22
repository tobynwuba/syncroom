import fs from "node:fs";
import path from "node:path";
import { defaultOwntoneLogPath } from "./sync-health.mjs";

/**
 * Load SyncRoom UI config from CONFIG_PATH / config.json with env overrides.
 * @param {string} uiDir Absolute path to the ui/ directory (parent of public/).
 */
export function loadConfig(uiDir) {
  const CONFIG_PATH = process.env.CONFIG_PATH || path.join(uiDir, "config.json");
  let fileConfig = {};
  try {
    if (fs.existsSync(CONFIG_PATH)) {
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

  const CONNECT_DEVICE_NAME = String(setting("CONNECT_DEVICE_NAME", "connect_device_name", "SyncRoom"));

  // Auto-pause OwnTone when Spotify Connect has been idle this many seconds (0 = off).
  const AUTO_PAUSE_IDLE_SEC = Number(setting("AUTO_PAUSE_IDLE_SEC", "auto_pause_idle_sec", 20));

  // OwnTone daemon log path for PulseAudio underrun / sync-slip detection.
  // Empty config/env values fall back to ~/audio/owntone/var/log/owntone.log.
  const OWNTONE_LOG_PATH = String(
    setting("OWNTONE_LOG_PATH", "owntone_log_path", "") || defaultOwntoneLogPath()
  );

  // Presets: { "<id>": { "label": "...", "outputs": ["<OwnTone output name>", ...] } }
  const PRESET_CONFIG = fileConfig.presets || {
    "whole-flat": { label: "Whole Flat", outputs: ["Living Room Speakers", "Aux Speaker", "Bedroom Speaker"] },
    "living-room": { label: "Living Room", outputs: ["Living Room Speakers", "Aux Speaker"] },
    bedroom: { label: "Bedroom", outputs: ["Bedroom Speaker"] },
    "living-room-speakers": { label: "Living Room Speakers Only", outputs: ["Living Room Speakers"] },
  };

  // Optional Karaoke runtime (venv + ONNX models). Empty values use ~/audio defaults.
  const KARAOKE_PYTHON = String(setting("KARAOKE_PYTHON", "karaoke_python", ""));
  const KARAOKE_MODELS_DIR = String(setting("KARAOKE_MODELS_DIR", "karaoke_models_dir", ""));
  const AUDIO_HOME = String(setting("AUDIO_HOME", "audio_home", ""));

  return {
    CONFIG_PATH,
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
    CONNECT_DEVICE_NAME,
    AUTO_PAUSE_IDLE_SEC,
    OWNTONE_LOG_PATH,
    PRESET_CONFIG,
    KARAOKE_PYTHON,
    KARAOKE_MODELS_DIR,
    AUDIO_HOME,
  };
}
