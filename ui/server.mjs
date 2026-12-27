import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createIdleController } from "./lib/sync-health.mjs";
import { loadConfig } from "./lib/config.mjs";
import { createOwntoneClient } from "./lib/owntone.mjs";
import { createSoloistClient, extractArtwork, pickSoloistCover } from "./lib/soloist.mjs";
import { buildUnifiedState as buildUnifiedStateFrom } from "./lib/unified-state.mjs";
import { createHttpServer } from "./lib/http-api.mjs";
import { createKaraokeController } from "./lib/karaoke.mjs";
import {
  createAuxDriftMonitor,
  createAuxDriftTracker,
  AUX_DRIFT_POLL_MS,
  parseStartBufferMs,
  pulseOutputOffsetMs,
  pulseBufferTargetMs,
} from "./lib/aux-drift.mjs";
import {
  isLocalNetworkPrivacyError,
  probeAirPlayViaNc,
  probeAirPlayViaNcConnect,
  probeAirPlayDirect,
  probeAirPlayReceiver,
  AIRPLAY_RTSP_INFO_REQUEST,
  NC_BIN,
} from "./lib/airplay-probe.mjs";
import {
  isAllowedArtworkUrl,
  isAllowedArtworkHostname,
  proxyExternalArtworkUrl,
  fetchAllowedArtwork,
} from "./lib/artwork-proxy.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, "public");

const config = loadConfig(__dirname);
const {
  PORT,
  HOST,
  CONNECT_DEVICE_NAME,
  AUTO_PAUSE_IDLE_SEC,
  OWNTONE_LOG_PATH,
  PRESET_CONFIG,
} = config;

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

const state = {
  owntone: {
    connected: false,
    wsConnected: false,
    config: null,
    outputs: [],
    player: null,
    queue: [],
    lastUpdated: null,
    error: null,
  },
  spotify: {
    connected: false,
    active: false,
    activeKnown: false,
    playing: false,
    paused: false,
    title: null,
    artist: null,
    album: null,
    artwork_url: null,
    duration_ms: 0,
    position_ms: 0,
    position_updated_at: null,
    volume: null,
    device_name: CONNECT_DEVICE_NAME,
    audio_quality: null,
    shuffle: false,
    repeat: "off",
    uri: null,
    track_key: null,
    lastEventAt: null,
  },
  pipeline: {
    blackhole_sample_rate_hz: 44100,
    native_441: true,
    checked_at: null,
  },
  syncHealth: {
    slip_detected: false,
    last_underrun_at: null,
    last_underrun_reason: null,
  },
};

const sseClients = new Set();

// Previous OwnTone player state — used to clear slip on stop/pause -> play.
let prevOwntonePlayerState = null;
let resyncInFlight = false;

const idleController = createIdleController({ idleSec: AUTO_PAUSE_IDLE_SEC });

function clearSlipDetected(reason) {
  if (!state.syncHealth.slip_detected) return;
  state.syncHealth.slip_detected = false;
  log("[SyncHealth] Cleared slip_detected" + (reason ? " (" + reason + ")" : ""));
}

function notePlayerStateTransition(nextState) {
  const prev = prevOwntonePlayerState;
  prevOwntonePlayerState = nextState || null;
  if (!nextState) return;
  if ((prev === "stop" || prev === "pause") && nextState === "play") {
    clearSlipDetected("owntone " + prev + " -> play");
  }
}

const karaoke = createKaraokeController({
  config: {
    karaoke_python: config.KARAOKE_PYTHON,
    karaoke_models_dir: config.KARAOKE_MODELS_DIR,
    audio_home: config.AUDIO_HOME,
  },
  log,
  onChange: () => broadcastState(),
});

let auxDriftMonitor = null;

function buildUnifiedState() {
  return {
    ...buildUnifiedStateFrom({
    state,
    connectDeviceName: CONNECT_DEVICE_NAME,
    presetConfig: PRESET_CONFIG,
    currentQueueItem: () => owntone.currentQueueItem(),
    isPipeItem: (item) => owntone.isPipeItem(item),
    syncHealthPayload: () => owntone.syncHealthPayload(),
    karaokeSnapshot: karaoke.snapshot(),
    }),
    auxDrift: auxDriftMonitor
      ? auxDriftMonitor.snapshot()
      : {
          active: false,
          totalMs: null,
          bufferMs: null,
          sinkMs: null,
          baselineMs: null,
          driftMs: null,
          drifted: false,
          sampleSpec: null,
          resampleMethod: null,
          updatedAt: null,
        },
  };
}

function broadcastState() {
  if (sseClients.size === 0) return;
  const payload = "event: state\ndata: " + JSON.stringify(buildUnifiedState()) + "\n\n";
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

// Aux drift reference: the same buffer target OwnTone's pulse.c servo holds,
// start_buffer_ms (owntone.conf, default 2250) + the PulseAudio output offset_ms.
// owntone.conf sits next to the log: <prefix>/var/log/owntone.log -> <prefix>/etc/owntone.conf.
const OWNTONE_CONF_PATH =
  process.env.OWNTONE_CONF_PATH ||
  path.join(path.dirname(OWNTONE_LOG_PATH), "..", "..", "etc", "owntone.conf");
let owntoneConfCache = { mtimeMs: -1, startBufferMs: parseStartBufferMs(null) };
function readStartBufferMs() {
  try {
    const st = fs.statSync(OWNTONE_CONF_PATH);
    if (st.mtimeMs !== owntoneConfCache.mtimeMs) {
      owntoneConfCache = {
        mtimeMs: st.mtimeMs,
        startBufferMs: parseStartBufferMs(fs.readFileSync(OWNTONE_CONF_PATH, "utf8")),
      };
    }
  } catch {
    owntoneConfCache = { mtimeMs: -1, startBufferMs: parseStartBufferMs(null) };
  }
  return owntoneConfCache.startBufferMs;
}
function auxBufferTargetMs() {
  return pulseBufferTargetMs(readStartBufferMs(), pulseOutputOffsetMs(state.owntone?.outputs));
}

auxDriftMonitor = createAuxDriftMonitor({
  state,
  log,
  onChange: () => broadcastState(),
  tracker: createAuxDriftTracker({ bufferTargetMs: auxBufferTargetMs() }),
  getBufferTargetMs: auxBufferTargetMs,
});

const owntone = createOwntoneClient({
  baseUrl: config.OWNTONE_BASE,
  state,
  log,
  broadcastState,
  idleController,
  autoPauseIdleSec: AUTO_PAUSE_IDLE_SEC,
  owntoneLogPath: OWNTONE_LOG_PATH,
  getResyncInFlight: () => resyncInFlight,
  setResyncInFlight: (v) => {
    resyncInFlight = v;
  },
  notePlayerStateTransition,
  clearSlipDetected,
  buildUnifiedState,
  onResync: () => auxDriftMonitor.noteResync(),
});

const soloist = createSoloistClient({
  host: config.SOLOIST_WS_HOST,
  port: config.SOLOIST_WS_PORT,
  state,
  log,
  broadcastState,
  onAfterUpdate: () => owntone.tickIdleController(),
});

const handleSoloistMessage = soloist.handleSoloistMessage;

const server = createHttpServer({
  publicDir: PUBLIC_DIR,
  state,
  sseClients,
  log,
  buildUnifiedState,
  owntone,
  soloist,
  karaoke,
  config,
});

async function main() {
  await owntone.refreshOwnTone(true);
  const wsPort = state.owntone.config?.websocket_port || 3688;
  owntone.startOwnToneWS(wsPort);
  soloist.soloistWS.start();
  owntone.checkBlackHoleSampleRate();

  const logInit = owntone.logTailer.init();
  if (logInit.missing) {
    log("[SyncHealth] OwnTone log not found yet (will retry):", OWNTONE_LOG_PATH);
  } else {
    log("[SyncHealth] Tailing OwnTone log from EOF:", OWNTONE_LOG_PATH, "offset=" + logInit.offset);
  }

  setInterval(() => owntone.refreshOwnTone(false), 5000);
  // PulseAudio aux latency drift logger: samples pactl every 10 s only while
  // OwnTone is playing and the PulseAudio (Mac mini aux) output is selected.
  setInterval(() => {
    auxDriftMonitor.tick().catch((err) => log("[AuxDrift] tick failed:", err.message));
  }, AUX_DRIFT_POLL_MS);
  log("[AuxDrift] Initialized: polling pactl every " + AUX_DRIFT_POLL_MS / 1000 + " s while OwnTone plays with the PulseAudio aux output selected");
  setInterval(() => owntone.checkBlackHoleSampleRate(), 60000);
  setInterval(owntone.pollOwntoneLog, 2000);
  // Karaoke status is written by the bridge/worker; poll so SSE clients see
  // loading -> active / error without requiring another UI action.
  let lastKaraokeFingerprint = "";
  setInterval(() => {
    const snap = karaoke.snapshot();
    const fp = [
      snap.enabled,
      snap.status,
      snap.vocal_level,
      snap.mode,
      snap.latency_ms,
      snap.error || "",
      snap.available,
    ].join("|");
    if (fp !== lastKaraokeFingerprint) {
      lastKaraokeFingerprint = fp;
      broadcastState();
    }
  }, 1000);
  if (AUTO_PAUSE_IDLE_SEC > 0) {
    setInterval(owntone.tickIdleController, 1000);
    log("[IdlePause] Auto-pause when Spotify idle for", AUTO_PAUSE_IDLE_SEC, "s");
  } else {
    log("[IdlePause] Disabled (auto_pause_idle_sec=0)");
  }

  server.listen(PORT, HOST, () => {
    log("SyncRoom UI server listening on http://" + HOST + ":" + PORT);
  });
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main();
}

export {
  isLocalNetworkPrivacyError,
  probeAirPlayViaNc,
  probeAirPlayViaNcConnect,
  probeAirPlayDirect,
  probeAirPlayReceiver,
  AIRPLAY_RTSP_INFO_REQUEST,
  NC_BIN,
  handleSoloistMessage,
  state,
  buildUnifiedState,
  extractArtwork,
  pickSoloistCover,
  isAllowedArtworkUrl,
  isAllowedArtworkHostname,
  proxyExternalArtworkUrl,
  fetchAllowedArtwork,
};
