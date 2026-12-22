import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  LogTailer,
  isUnderrunLogLine,
  defaultOwntoneLogPath,
  createIdleController,
  buildSyncHealthSnapshot,
} from "./sync-health.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, "public");

// ---------------------------------------------------------------------------
// Configuration
//
// Settings come from ui/config.json (see config.example.json). Environment
// variables override the file. Presets refer to OwnTone outputs by name, so no
// device-specific output ids are needed.
// ---------------------------------------------------------------------------
const CONFIG_PATH = process.env.CONFIG_PATH || path.join(__dirname, "config.json");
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

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency RFC 6455 WebSocket client
// ---------------------------------------------------------------------------
class SimpleWS {
  constructor({ name, host, port, path: wsPath = "/", protocol = null, onOpen, onMessage, onClose }) {
    this.name = name;
    this.host = host;
    this.port = port;
    this.wsPath = wsPath;
    this.protocol = protocol;
    this.onOpen = onOpen;
    this.onMessage = onMessage;
    this.onClose = onClose;

    this.socket = null;
    this.connected = false;
    this.handshakeDone = false;
    this.buffer = Buffer.alloc(0);
    this.retryMs = 1000;
    this.maxRetryMs = 15000;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.stopped = false;
    this.lastError = null;
  }

  start() {
    this.stopped = false;
    this._connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.pingTimer);
    if (this.socket) {
      try { this.socket.destroy(); } catch {}
      this.socket = null;
    }
    this.connected = false;
  }

  _scheduleReconnect() {
    if (this.stopped) return;
    clearTimeout(this.reconnectTimer);
    const delay = this.retryMs;
    this.retryMs = Math.min(Math.round(this.retryMs * 1.6), this.maxRetryMs);
    this.reconnectTimer = setTimeout(() => this._connect(), delay);
  }

  _connect() {
    if (this.stopped) return;
    this.handshakeDone = false;
    this.connected = false;
    this.buffer = Buffer.alloc(0);

    const key = crypto.randomBytes(16).toString("base64");
    const socket = net.createConnection({ host: this.host, port: this.port });
    this.socket = socket;

    socket.setTimeout(30000);

    socket.on("connect", () => {
      const headers = [
        "GET " + this.wsPath + " HTTP/1.1",
        "Host: " + this.host + ":" + this.port,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: " + key,
        "Sec-WebSocket-Version: 13",
      ];
      if (this.protocol) {
        headers.push("Sec-WebSocket-Protocol: " + this.protocol);
      }
      socket.write(headers.join("\r\n") + "\r\n\r\n");
    });

    socket.on("data", (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      if (!this.handshakeDone) {
        const sep = this.buffer.indexOf("\r\n\r\n");
        if (sep === -1) return;
        const headerText = this.buffer.slice(0, sep).toString("utf8");
        this.buffer = this.buffer.slice(sep + 4);
        if (!headerText.startsWith("HTTP/1.1 101")) {
          this.lastError = "WS handshake failed: " + headerText.split("\r\n")[0];
          socket.destroy();
          return;
        }
        this.handshakeDone = true;
        this.connected = true;
        this.retryMs = 1000;
        this.lastError = null;
        log("[" + this.name + "] WebSocket connected to " + this.host + ":" + this.port);
        clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => this._sendFrame(0x9, Buffer.alloc(0)), 20000);
        if (this.onOpen) this.onOpen();
      }
      this._drainFrames();
    });

    socket.on("timeout", () => {
      this._sendFrame(0x9, Buffer.alloc(0));
    });

    socket.on("error", (err) => {
      if (this.lastError !== err.message) {
        log("[" + this.name + "] WS error:", err.message);
        this.lastError = err.message;
      }
    });

    socket.on("close", () => {
      clearInterval(this.pingTimer);
      const wasConnected = this.connected;
      this.connected = false;
      this.handshakeDone = false;
      this.socket = null;
      if (wasConnected) {
        log("[" + this.name + "] WebSocket closed");
        if (this.onClose) this.onClose();
      }
      this._scheduleReconnect();
    });
  }

  _drainFrames() {
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        len = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + len) return;

      let payload = this.buffer.slice(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const mask = this.buffer.slice(offset, offset + 4);
        const out = Buffer.alloc(len);
        for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3];
        payload = out;
      }
      this.buffer = this.buffer.slice(offset + maskLen + len);

      if (opcode === 0x1) {
        // Text frame
        if (this.onMessage) this.onMessage(payload.toString("utf8"));
      } else if (opcode === 0x8) {
        // Close
        try { this.socket?.end(); } catch {}
        return;
      } else if (opcode === 0x9) {
        // Ping -> Pong
        this._sendFrame(0xa, payload);
      }
    }
  }

  _sendFrame(opcode, payloadBuf) {
    if (!this.socket || !this.connected) return false;
    const len = payloadBuf.length;
    const mask = crypto.randomBytes(4);
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) masked[i] = payloadBuf[i] ^ mask[i & 3];
    try {
      this.socket.write(Buffer.concat([header, mask, masked]));
      return true;
    } catch {
      return false;
    }
  }

  sendJSON(obj) {
    return this._sendFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8"));
  }
}

// ---------------------------------------------------------------------------
// Application State
// ---------------------------------------------------------------------------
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function currentQueueItem() {
  const ot = state.owntone;
  return ot.queue.find((item) => item.id === ot.player?.item_id) || ot.queue[0] || null;
}

function isPipeItem(item) {
  if (!item) return false;
  return item.data_kind === "pipe" || item.title === "spotify.pipe";
}

function queueHasPipe() {
  return state.owntone.queue.some(isPipeItem) || isPipeItem(currentQueueItem());
}

function isOwntonePlayingPipe() {
  return state.owntone.player?.state === "play" && isPipeItem(currentQueueItem());
}

function isOwntoneStoppedOrPaused() {
  const s = state.owntone.player?.state;
  return s === "stop" || s === "pause" || !s;
}

function syncHealthPayload() {
  return buildSyncHealthSnapshot({
    slipDetected: state.syncHealth.slip_detected,
    lastUnderrunAt: state.syncHealth.last_underrun_at,
    lastUnderrunReason: state.syncHealth.last_underrun_reason,
    autoPauseIdleSec: AUTO_PAUSE_IDLE_SEC,
  });
}

function clearSlipDetected(reason) {
  if (!state.syncHealth.slip_detected) return;
  state.syncHealth.slip_detected = false;
  log("[SyncHealth] Cleared slip_detected" + (reason ? " (" + reason + ")" : ""));
}

function noteUnderrun(line) {
  state.syncHealth.slip_detected = true;
  state.syncHealth.last_underrun_at = Date.now();
  state.syncHealth.last_underrun_reason = String(line).slice(0, 240);
  log("[SyncHealth] Underrun / sync slip:", state.syncHealth.last_underrun_reason);
  broadcastState();
}

function notePlayerStateTransition(nextState) {
  const prev = prevOwntonePlayerState;
  prevOwntonePlayerState = nextState || null;
  if (!nextState) return;
  if ((prev === "stop" || prev === "pause") && nextState === "play") {
    clearSlipDetected("owntone " + prev + " -> play");
  }
}

// Resolve preset output names to the ids OwnTone currently reports.
function resolvePresets(outputs) {
  const byName = new Map(outputs.map((o) => [String(o.name), String(o.id)]));
  const resolved = {};
  for (const [key, preset] of Object.entries(PRESET_CONFIG)) {
    const ids = [];
    for (const name of preset.outputs || []) {
      const id = byName.get(String(name));
      if (id !== undefined) ids.push(id);
    }
    resolved[key] = { label: preset.label || key, outputs: ids };
  }
  return resolved;
}

function detectActivePreset(outputs) {
  const selectedIds = outputs
    .filter((o) => o.selected)
    .map((o) => String(o.id))
    .sort();
  for (const [key, preset] of Object.entries(resolvePresets(outputs))) {
    const target = [...preset.outputs].sort();
    if (
      target.length === selectedIds.length &&
      target.every((id, idx) => id === selectedIds[idx])
    ) {
      return key;
    }
  }
  return "custom";
}

function buildUnifiedState() {
  const ot = state.owntone;
  const sp = state.spotify;
  const item = currentQueueItem();
  const isPipe = isPipeItem(item);

  let nowPlaying;
  if (sp.connected && (sp.active || sp.title)) {
    nowPlaying = {
      source: "spotify",
      title: sp.title || "Spotify Connect",
      artist: sp.artist || sp.device_name || CONNECT_DEVICE_NAME,
      album: sp.album || "",
      artwork_url: proxyExternalArtworkUrl(sp.artwork_url),
      duration_ms: sp.duration_ms || 0,
      position_ms: sp.position_ms || 0,
      position_updated_at: sp.position_updated_at || Date.now(),
      state: sp.playing ? "play" : sp.paused ? "pause" : ot.player?.state || "stop",
      audio_quality: sp.audio_quality || null,
      device_name: sp.device_name || CONNECT_DEVICE_NAME,
      can_seek: Boolean(sp.duration_ms > 0),
      can_skip: true,
    };
  } else if (item && !isPipe) {
    nowPlaying = {
      source: "owntone",
      title: item.title || "Unknown Track",
      artist:
        item.artist && item.artist !== "Unknown artist"
          ? item.artist
          : "Local Library",
      album:
        item.album && item.album !== "Unknown album"
          ? item.album
          : "",
      artwork_url: item.artwork_url
        ? "/api/artwork?path=" + encodeURIComponent(item.artwork_url)
        : null,
      duration_ms: ot.player?.item_length_ms || item.length_ms || 0,
      position_ms: ot.player?.item_progress_ms || 0,
      position_updated_at: ot.lastUpdated || Date.now(),
      state: ot.player?.state || "stop",
      audio_quality: item.samplerate
        ? {
            tier: item.type || "local",
            sample_rate_hz: item.samplerate,
          }
        : null,
      device_name: "OwnTone Library",
      can_seek: Boolean((ot.player?.item_length_ms || item.length_ms || 0) > 0),
      can_skip: ot.queue.length > 1,
    };
  } else {
    nowPlaying = {
      source: isPipe ? "spotify-pipe" : "idle",
      title: isPipe ? "Spotify Connect Stream" : "Nothing Playing",
      artist: isPipe
        ? sp.connected
          ? "Ready on " + CONNECT_DEVICE_NAME
          : CONNECT_DEVICE_NAME + " (Spotify)"
        : "Pick " + CONNECT_DEVICE_NAME + " in Spotify",
      album: isPipe ? "Live FIFO -> OwnTone 29.4" : "",
      artwork_url: null,
      duration_ms: 0,
      position_ms: 0,
      position_updated_at: ot.lastUpdated || Date.now(),
      state: ot.player?.state || "stop",
      audio_quality: null,
      device_name: CONNECT_DEVICE_NAME,
      can_seek: false,
      can_skip: sp.connected,
    };
  }

  const selectedOutputs = ot.outputs.filter((o) => o.selected);
  const sampleRateHz = state.pipeline.blackhole_sample_rate_hz || 44100;
  const sampleRateLabel = (sampleRateHz / 1000).toFixed(1) + " kHz";
  const isBitClean = sampleRateHz === 44100;
  const isPlaying = nowPlaying.state === "play";

  const signalPath = {
    quality: !isPlaying ? "idle" : isBitClean ? "bit-clean" : "resampled",
    label: !isPlaying
      ? "Standby · " + sampleRateLabel
      : isBitClean
      ? "Lossless Path · 44.1 kHz"
      : "Resampled · " + sampleRateLabel,
    sample_rate_hz: sampleRateHz,
    nodes: [
      {
        stage: "Source",
        title:
          nowPlaying.source === "owntone"
            ? "OwnTone Local Library"
            : "Spotify Connect (" + CONNECT_DEVICE_NAME + ")",
        detail:
          nowPlaying.audio_quality?.tier
            ? String(nowPlaying.audio_quality.tier)
            : nowPlaying.source === "owntone"
            ? item?.type?.toUpperCase() || "PCM"
            : "44.1 kHz 16-bit PCM",
        status: isPlaying ? "ok" : "idle",
      },
      ...(nowPlaying.source !== "owntone"
        ? [
            {
              stage: "Receiver",
              title: "Spotify Soloist",
              detail: sp.connected ? "WS Telemetry Live" : "Audio Active · WS Standby",
              status: isPlaying ? "ok" : "idle",
            },
            {
              stage: "Virtual Bus",
              title: "BlackHole 2ch",
              detail: isBitClean
                ? "44.1 kHz Native (Zero SRC)"
                : sampleRateLabel + " (SRC Active)",
              status: isBitClean ? "ok" : "warn",
            },
          ]
        : []),
      {
        stage: "Sync Engine",
        title: "OwnTone " + (ot.config?.version || "29.4"),
        detail: isPipe ? "FIFO Pipe · Multi-Protocol Clock" : "Direct Output",
        status: ot.connected ? "ok" : "error",
      },
      ...selectedOutputs.map((o) => ({
        stage: "Speaker",
        title: o.name,
        detail:
          o.type +
          " · " +
          String(o.format || "pcm").toUpperCase() +
          " · " +
          (o.offset_ms > 0 ? "+" : "") +
          o.offset_ms +
          " ms",
        status: isPlaying ? "ok" : "idle",
        output_id: o.id,
      })),
    ],
  };

  return {
    timestamp: Date.now(),
    activePreset: detectActivePreset(ot.outputs),
    presets: Object.entries(resolvePresets(ot.outputs)).map(([id, p]) => ({
      id,
      label: p.label,
      outputs: p.outputs,
    })),
    outputs: ot.outputs,
    player: ot.player,
    nowPlaying,
    spotify: {
      connected: sp.connected,
      active: sp.active,
      playing: sp.playing,
      device_name: sp.device_name,
      volume: sp.volume,
      audio_quality: sp.audio_quality,
    },
    owntone: {
      connected: ot.connected,
      wsConnected: ot.wsConnected,
      version: ot.config?.version || "29.4",
    },
    signalPath,
    sync_health: syncHealthPayload(),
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

// ---------------------------------------------------------------------------
// OwnTone REST + WebSocket
// ---------------------------------------------------------------------------
async function owntoneFetch(endpoint, options = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch(OWNTONE_BASE + endpoint, {
      ...options,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { ok: res.ok, status: res.status, json, text };
  } finally {
    clearTimeout(t);
  }
}

let refreshInFlight = false;
async function refreshOwnTone(includeConfig = false) {
  if (refreshInFlight) return;
  refreshInFlight = true;
  const prevState = state.owntone.player?.state || null;
  try {
    const calls = [
      owntoneFetch("/api/outputs"),
      owntoneFetch("/api/player"),
      owntoneFetch("/api/queue"),
    ];
    if (includeConfig || !state.owntone.config) {
      calls.push(owntoneFetch("/api/config"));
    }
    const [outputsRes, playerRes, queueRes, configRes] = await Promise.all(calls);
    if (outputsRes.ok && outputsRes.json?.outputs) {
      state.owntone.outputs = outputsRes.json.outputs;
    }
    if (playerRes.ok && playerRes.json) {
      state.owntone.player = playerRes.json;
    }
    if (queueRes.ok && queueRes.json?.items) {
      state.owntone.queue = queueRes.json.items;
    }
    if (configRes?.ok && configRes.json) {
      state.owntone.config = configRes.json;
    }
    state.owntone.connected = outputsRes.ok && playerRes.ok;
    state.owntone.error = state.owntone.connected ? null : "OwnTone API unavailable";
    state.owntone.lastUpdated = Date.now();

    const nextState = state.owntone.player?.state || null;
    // Detect manual OwnTone pause while Spotify is still playing (don't fight the user).
    if (
      prevState === "play" &&
      (nextState === "pause" || nextState === "stop") &&
      state.spotify.connected &&
      state.spotify.playing &&
      !idleController.actionInFlight &&
      !resyncInFlight
    ) {
      idleController.suppressAutoResume = true;
      idleController.weAutoStopped = false;
      log("[IdlePause] Manual OwnTone pause/stop while Spotify playing — suppressing auto-resume");
    }
    notePlayerStateTransition(nextState);
    broadcastState();
  } catch (err) {
    state.owntone.connected = false;
    state.owntone.error = err.message;
    broadcastState();
  } finally {
    refreshInFlight = false;
  }
}

async function applyIdleAction(action) {
  if (!action || idleController.actionInFlight) return;
  idleController.markActionStart();
  try {
    if (action === "stop") {
      if (!isOwntonePlayingPipe()) return;
      log("[IdlePause] Spotify idle for " + AUTO_PAUSE_IDLE_SEC + "s — stopping OwnTone pipe session");
      await owntoneFetch("/api/player/stop", { method: "PUT" });
      await refreshOwnTone(false);
    } else if (action === "play") {
      if (!queueHasPipe()) {
        log("[IdlePause] Spotify playing again but OwnTone queue has no pipe item — skipping auto-play");
        return;
      }
      if (!isOwntoneStoppedOrPaused()) return;
      log("[IdlePause] Spotify playing again — starting OwnTone pipe session");
      await owntoneFetch("/api/player/play", { method: "PUT" });
      await refreshOwnTone(false);
    }
  } catch (err) {
    log("[IdlePause] Action failed:", action, err.message);
  } finally {
    idleController.markActionDone();
  }
}

function tickIdleController() {
  if (AUTO_PAUSE_IDLE_SEC <= 0) return;
  const action = idleController.tick({
    soloistConnected: state.spotify.connected,
    spotifyPlaying: state.spotify.playing,
    // Only pass active when Soloist has explicitly reported it.
    spotifyActive: state.spotify.activeKnown ? state.spotify.active : undefined,
    owntonePlayingPipe: isOwntonePlayingPipe(),
    owntoneStoppedOrPaused: isOwntoneStoppedOrPaused(),
    queueHasPipe: queueHasPipe(),
  });
  if (action) applyIdleAction(action);
}

async function resyncOwnTone() {
  if (resyncInFlight) {
    return { ok: false, status: 409, error: "Resync already in progress" };
  }
  resyncInFlight = true;
  try {
    await refreshOwnTone(false);
    log("[Resync] Stopping OwnTone for clean clock reset");
    const stopRes = await owntoneFetch("/api/player/stop", { method: "PUT" });
    await sleep(400);
    const playRes = await owntoneFetch("/api/player/play", { method: "PUT" });
    await refreshOwnTone(false);
    const playing = state.owntone.player?.state === "play";
    clearSlipDetected("resync");
    broadcastState();
    return {
      ok: playing,
      status: playing ? 200 : 502,
      stopped: stopRes.ok,
      played: playRes.ok,
      player_state: state.owntone.player?.state || null,
      sync_health: syncHealthPayload(),
      state: buildUnifiedState(),
      error: playing ? null : "OwnTone did not return to play after resync",
    };
  } catch (err) {
    return { ok: false, status: 500, error: err.message };
  } finally {
    resyncInFlight = false;
  }
}

// ---------------------------------------------------------------------------
// OwnTone log watcher (PulseAudio underrun / sync slip)
// ---------------------------------------------------------------------------
const logTailer = new LogTailer(OWNTONE_LOG_PATH, {
  startAtEof: true,
  onLine: (line) => {
    if (isUnderrunLogLine(line)) noteUnderrun(line);
  },
});

function pollOwntoneLog() {
  try {
    logTailer.poll();
  } catch (err) {
    // Missing or unreadable log is fine — tolerate silently.
    if (err && err.code !== "ENOENT") {
      // Keep quiet for routine absences; only unexpected failures are logged once.
    }
  }
}

let owntoneWS = null;
function startOwnToneWS(wsPort) {
  if (owntoneWS) owntoneWS.stop();
  owntoneWS = new SimpleWS({
    name: "OwnToneWS",
    host: "127.0.0.1",
    port: wsPort || 3688,
    path: "/",
    protocol: "notify",
    onOpen: () => {
      state.owntone.wsConnected = true;
      owntoneWS.sendJSON({
        notify: ["update", "database", "player", "options", "volume", "outputs", "queue"],
      });
      refreshOwnTone(false);
    },
    onMessage: () => {
      refreshOwnTone(false);
    },
    onClose: () => {
      state.owntone.wsConnected = false;
      broadcastState();
    },
  });
  owntoneWS.start();
}

// ---------------------------------------------------------------------------
// Soloist WebSocket Bridge
// ---------------------------------------------------------------------------
const seenSoloistTypes = new Set();

function extractArtwork(obj) {
  if (!obj || typeof obj !== "object") return null;
  const direct =
    obj.artwork_url ||
    obj.image_url ||
    obj.cover_url ||
    obj.album_art_url ||
    obj.image ||
    obj.artwork;
  if (typeof direct === "string" && direct.length > 0) return direct;
  const images = obj.images || obj.album?.images;
  if (Array.isArray(images) && images.length > 0) {
    const first = images[0];
    return typeof first === "string" ? first : first?.url || null;
  }
  return null;
}

function extractArtists(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (typeof obj.artist === "string" && obj.artist) return obj.artist;
  if (typeof obj.artist_name === "string" && obj.artist_name) return obj.artist_name;
  if (Array.isArray(obj.artists) && obj.artists.length > 0) {
    return obj.artists
      .map((a) => (typeof a === "string" ? a : a?.name || ""))
      .filter(Boolean)
      .join(", ");
  }
  return null;
}

function pickSoloistCover(covers) {
  if (!Array.isArray(covers) || covers.length === 0) return null;
  const preferred = ["large", "xlarge", "default", "small"];
  for (const sz of preferred) {
    const found = covers.find((c) => c?.size === sz && c?.url);
    if (found) return found.url;
  }
  return covers[0]?.url || null;
}

function handleSoloistMessage(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  const typeKey = msg.type || msg.event || Object.keys(msg).sort().join(",");
  if (!seenSoloistTypes.has(typeKey)) {
    seenSoloistTypes.add(typeKey);
    log("[SoloistWS] Observed message shape:", typeKey);
  }

  const sp = state.spotify;
  sp.lastEventAt = Date.now();

  const data = msg.data && typeof msg.data === "object" ? msg.data : msg;
  const track = data.item || data.track || data.current_track || data.metadata || data;
  const dec = track?.decorations || null;

  if (typeof data.active === "boolean") {
    sp.active = data.active;
    sp.activeKnown = true;
  }
  if (typeof data.is_active === "boolean") {
    sp.active = data.is_active;
    sp.activeKnown = true;
  }
  if (typeof data.device_name === "string" && data.device_name) {
    sp.device_name = data.device_name;
  }
  if (typeof data.volume === "number") sp.volume = data.volume;
  if (data.audio_quality) sp.audio_quality = data.audio_quality;

  const statusStr = typeof data.status === "string" ? data.status : typeof data.state === "string" ? data.state : null;
  if (statusStr) {
    const s = statusStr.toLowerCase();
    if (s === "playing" || s === "play") {
      sp.playing = true;
      sp.paused = false;
    } else if (s === "paused" || s === "pause") {
      sp.playing = false;
      sp.paused = true;
    } else if (s === "stopped" || s === "inactive" || s === "idle") {
      sp.playing = false;
      sp.paused = false;
    }
  } else if (typeof data.is_playing === "boolean") {
    sp.playing = data.is_playing;
    sp.paused = !data.is_playing;
  }

  // Soloist v2 decorations schema + generic fallbacks
  const title = dec?.identity?.name || track?.title || track?.name || track?.track_name;
  if (typeof title === "string" && title.length > 0) {
    sp.title = title;
  }

  const creators = Array.isArray(dec?.creators)
    ? dec.creators.map((c) => c?.entity?.decorations?.identity?.name || c?.name || "").filter(Boolean).join(", ")
    : null;
  const artist = creators || extractArtists(track) || extractArtists(data);
  if (artist) sp.artist = artist;

  const album =
    dec?.parent?.entity?.decorations?.identity?.name ||
    (typeof track?.album === "string"
      ? track.album
      : track?.album?.name || track?.album_name || track?.album_title);
  if (typeof album === "string" && album.length > 0) sp.album = album;

  const art =
    pickSoloistCover(dec?.visual_identity?.cover) ||
    extractArtwork(track) ||
    extractArtwork(data);

  // Prefer stable ids; fall back to title so a bare metadata event still
  // counts as a track change and does not keep the previous cover.
  const trackKey =
    (typeof track?.uri === "string" && track.uri) ||
    (track?.id != null && String(track.id)) ||
    (track?.track_id != null && String(track.track_id)) ||
    (typeof title === "string" && title) ||
    null;

  if (trackKey && trackKey !== sp.track_key) {
    sp.track_key = trackKey;
    if (!art) {
      // New track without artwork yet — never show the previous cover.
      sp.artwork_url = null;
    }
  }
  if (art) sp.artwork_url = art;

  const dur = dec?.playback?.duration_ms ?? track?.duration_ms ?? data.duration_ms ?? track?.length_ms;
  if (typeof dur === "number") sp.duration_ms = dur;

  const pos = data.position?.position_ms ?? data.position_ms ?? track?.position_ms ?? data.progress_ms;
  if (typeof pos === "number") {
    sp.position_ms = pos;
    sp.position_updated_at = data.position?.timestamp_ms || Date.now();
  }

  if (typeof track?.uri === "string") sp.uri = track.uri;
  if (typeof data.options?.shuffle === "boolean") sp.shuffle = data.options.shuffle;
  if (typeof data.options?.repeat === "string") sp.repeat = data.options.repeat;

  broadcastState();
  tickIdleController();
}

const soloistWS = new SimpleWS({
  name: "SoloistWS",
  host: SOLOIST_WS_HOST,
  port: SOLOIST_WS_PORT,
  path: "/",
  onOpen: () => {
    state.spotify.connected = true;
    broadcastState();
  },
  onMessage: handleSoloistMessage,
  onClose: () => {
    state.spotify.connected = false;
    state.spotify.playing = false;
    broadcastState();
  },
});

function sendSoloistCommand(command, extra = {}) {
  if (!soloistWS.connected) return false;
  return soloistWS.sendJSON({ type: "command", command, ...extra });
}

// ---------------------------------------------------------------------------
// Pipeline sample-rate check (read-only via system_profiler, never runs capture)
// ---------------------------------------------------------------------------
function checkBlackHoleSampleRate() {
  execFile(
    "/usr/sbin/system_profiler",
    ["SPAudioDataType", "-json"],
    { timeout: 4000 },
    (err, stdout) => {
      if (err || !stdout) return;
      try {
        const data = JSON.parse(stdout);
        const groups = data.SPAudioDataType || [];
        for (const g of groups) {
          for (const item of g._items || []) {
            if (String(item._name || "").includes("BlackHole")) {
              const rate = Number(item.coreaudio_device_srate);
              if (rate > 0) {
                state.pipeline.blackhole_sample_rate_hz = rate;
                state.pipeline.native_441 = rate === 44100;
                state.pipeline.checked_at = Date.now();
                broadcastState();
                return;
              }
            }
          }
        }
      } catch {}
    }
  );
}

// ---------------------------------------------------------------------------
// Health & Diagnostics
// ---------------------------------------------------------------------------
function pgrepCheck(pattern) {
  return new Promise((resolve) => {
    execFile("/usr/bin/pgrep", ["-f", pattern], { timeout: 2000 }, (err, stdout) => {
      if (err || !stdout.trim()) {
        resolve({ running: false, pids: [] });
        return;
      }
      const pids = stdout
        .trim()
        .split(/\s+/)
        .map((s) => Number(s))
        .filter((n) => Number.isFinite(n) && n !== process.pid);
      resolve({ running: pids.length > 0, pids });
    });
  });
}

const AIRPLAY_RTSP_INFO_REQUEST =
  "GET /info RTSP/1.0\r\nCSeq: 1\r\nUser-Agent: SyncRoomUI/1.0\r\n\r\n";
// Override with SYNCROOM_NC_BIN only for tests; production uses macOS /usr/bin/nc.
const NC_BIN = process.env.SYNCROOM_NC_BIN || "/usr/bin/nc";

// macOS Local Network TCC can block Node (e.g. /usr/local/bin/node under launchd)
// from opening LAN sockets with EHOSTUNREACH / EACCES / EPERM, while /usr/bin/nc
// still reaches the same AirPlay receiver. Fall back to nc in that case.
function isLocalNetworkPrivacyError(err) {
  const code = err && err.code;
  return code === "EHOSTUNREACH" || code === "EACCES" || code === "EPERM";
}

function probeAirPlayViaNcConnect(host, port) {
  return new Promise((resolve) => {
    execFile(
      NC_BIN,
      ["-z", "-w", "2", String(host), String(port)],
      { timeout: 2500, maxBuffer: 65536 },
      (err) => {
        if (err) {
          resolve({
            ok: false,
            status: "error",
            detail: err.message || "nc -z connect failed",
          });
          return;
        }
        resolve({
          ok: true,
          status: "ok",
          detail: "TCP " + port + " reachable (via nc)",
        });
      }
    );
  });
}

function probeAirPlayViaNc(host, port) {
  return new Promise((resolve) => {
    const start = Date.now();
    let done = false;
    let stdout = "";

    const finish = (result) => {
      if (done) return;
      done = true;
      resolve({ ...result, latency_ms: Date.now() - start });
    };

    const child = execFile(
      NC_BIN,
      ["-w", "2", String(host), String(port)],
      { timeout: 2500, maxBuffer: 65536 },
      (err, out) => {
        if (done) return;
        const body = String(out || stdout || "");
        const firstLine = (body.split(/\r?\n/)[0] || "").trim();

        if (/RTSP\/1\.0\s+200\b/i.test(body) || /\b200\b/.test(firstLine)) {
          finish({ ok: true, status: "ok", detail: "RTSP 200 OK (via nc)" });
          return;
        }

        if (body.trim() && /^RTSP\/1\.0/i.test(firstLine)) {
          finish({ ok: false, status: "error", detail: firstLine + " (via nc)" });
          return;
        }

        // Connected but empty/non-RTSP body: confirm TCP reachability with nc -z.
        // If the RTSP attempt never connected, -z will fail the same way.
        probeAirPlayViaNcConnect(host, port).then((connectResult) => {
          if (!connectResult.ok && err && err.message) {
            finish({
              ok: false,
              status: "error",
              detail: err.message,
            });
            return;
          }
          finish(connectResult);
        });
      }
    );

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      finish({ ok: false, status: "error", detail: err.message });
    });

    try {
      child.stdin.write(AIRPLAY_RTSP_INFO_REQUEST);
      child.stdin.end();
    } catch (err) {
      finish({ ok: false, status: "error", detail: err.message });
    }
  });
}

function probeAirPlayDirect(host, port) {
  return new Promise((resolve) => {
    const start = Date.now();
    const sock = net.createConnection({ host, port });
    let done = false;
    let buf = "";

    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      resolve({ ...result, latency_ms: Date.now() - start });
    };

    const timer = setTimeout(() => {
      finish({ ok: false, status: "timeout", detail: "No response within 1500ms" });
    }, 1500);

    sock.on("connect", () => {
      sock.write(AIRPLAY_RTSP_INFO_REQUEST);
    });

    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const firstLine = buf.split("\r\n")[0];
      if (firstLine && buf.includes("\r\n")) {
        const ok = firstLine.includes("200") || firstLine.startsWith("RTSP/1.0");
        finish({ ok, status: ok ? "ok" : "error", detail: firstLine });
      }
    });

    sock.on("error", (err) => {
      if (isLocalNetworkPrivacyError(err)) {
        finish({
          ok: false,
          status: "error",
          detail: err.message,
          privacyBlocked: true,
          code: err.code,
        });
        return;
      }
      finish({ ok: false, status: "error", detail: err.message });
    });
  });
}

async function probeAirPlayReceiver(host = AIRPLAY_PROBE_HOST, port = AIRPLAY_PROBE_PORT) {
  const start = Date.now();
  if (!host) {
    return { ok: false, status: "disabled", detail: "airplay_probe_host not configured" };
  }

  const direct = await probeAirPlayDirect(host, port);
  if (direct.privacyBlocked) {
    const viaNc = await probeAirPlayViaNc(host, port);
    return { ...viaNc, latency_ms: Date.now() - start };
  }

  const { privacyBlocked, code, ...result } = direct;
  return result;
}

async function getHealthReport() {
  const [owntoneProc, pulseProc, soloistProc, bhCapProc, bhBridgeProc, airplayProbe] =
    await Promise.all([
      pgrepCheck("/audio/owntone/sbin/owntone"),
      pgrepCheck("pulseaudio"),
      pgrepCheck("/audio/soloist/bin/soloist --device-name"),
      pgrepCheck("blackhole-capture"),
      pgrepCheck("blackhole-to-pipe.py"),
      probeAirPlayReceiver(),
    ]);

  return {
    timestamp: Date.now(),
    daemons: {
      owntone: {
        ...owntoneProc,
        api_ok: state.owntone.connected,
        ws_ok: state.owntone.wsConnected,
      },
      pulseaudio: pulseProc,
      soloist: {
        ...soloistProc,
        ws_ok: state.spotify.connected,
        ws_target: SOLOIST_WS_HOST + ":" + SOLOIST_WS_PORT,
      },
      blackhole_capture: bhCapProc,
      blackhole_bridge: bhBridgeProc,
    },
    airplay_probe: {
      label: AIRPLAY_PROBE_LABEL,
      host: AIRPLAY_PROBE_HOST,
      port: AIRPLAY_PROBE_PORT,
      ...airplayProbe,
    },
    pipeline: state.pipeline,
    sync_health: syncHealthPayload(),
  };
}

// ---------------------------------------------------------------------------
// HTTP Helpers & Routes
// ---------------------------------------------------------------------------
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1024 * 256) {
        req.destroy();
        reject(new Error("Payload too large"));
      }
    });
    req.on("end", () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { resolve({}); }
    });
    req.on("error", reject);
  });
}

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function serveStatic(res, pathname) {
  let rel = pathname === "/" ? "/index.html" : pathname;
  rel = path.normalize(rel).replace(/^(\.\.[/\\])+/, "");
  const fullPath = path.join(PUBLIC_DIR, rel);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  fs.readFile(fullPath, (err, content) => {
    if (err) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    const ext = path.extname(fullPath);
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      // Always revalidate so mobile Safari / PWA pick up app.js after git pull.
      "Cache-Control": "no-cache",
    });
    res.end(content);
  });
}

// ---------------------------------------------------------------------------
// Spotify CDN artwork proxy (same-origin for mobile Safari / content blockers)
// ---------------------------------------------------------------------------
const ARTWORK_FETCH_TIMEOUT_MS = 8000;
const ARTWORK_MAX_BYTES = 5 * 1024 * 1024;
const ARTWORK_MAX_REDIRECTS = 3;

function isPrivateOrLocalHostname(hostname) {
  const h = String(hostname || "")
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h === "localhost.localdomain") return true;
  if (h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  if (h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd")) return true;

  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const parts = ipv4.slice(1).map(Number);
    if (parts.some((n) => n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

function isAllowedArtworkHostname(hostname) {
  const host = String(hostname || "").toLowerCase();
  if (!host || isPrivateOrLocalHostname(host)) return false;
  if (host === "i.scdn.co" || host === "mosaic.scdn.co") return true;
  if (host.endsWith(".scdn.co") && host.length > ".scdn.co".length) return true;
  if (host.endsWith(".spotifycdn.com") && host.length > ".spotifycdn.com".length) return true;
  if (host === "spotifycdn.com") return true;
  return false;
}

/** Strict allowlist for /api/artwork?url= — https only, Spotify CDN hosts, no private IPs. */
function isAllowedArtworkUrl(raw) {
  if (!raw || typeof raw !== "string") return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  if (!isAllowedArtworkHostname(parsed.hostname)) return false;
  return true;
}

function proxyExternalArtworkUrl(url) {
  if (!url) return null;
  if (typeof url !== "string") return null;
  if (url.startsWith("/")) return url;
  return "/api/artwork?url=" + encodeURIComponent(url);
}

async function fetchAllowedArtwork(targetUrl) {
  let current = targetUrl;
  for (let hop = 0; hop <= ARTWORK_MAX_REDIRECTS; hop++) {
    if (!isAllowedArtworkUrl(current)) {
      return { ok: false, status: 400, error: "Disallowed artwork URL" };
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), ARTWORK_FETCH_TIMEOUT_MS);
    try {
      const upstream = await fetch(current, {
        method: "GET",
        redirect: "manual",
        signal: ac.signal,
        headers: { Accept: "image/*,*/*;q=0.8" },
      });

      if ([301, 302, 303, 307, 308].includes(upstream.status)) {
        const loc = upstream.headers.get("location");
        if (!loc) return { ok: false, status: 502, error: "Artwork redirect missing Location" };
        current = new URL(loc, current).href;
        continue;
      }

      if (!upstream.ok) {
        return { ok: false, status: 502, error: "Artwork upstream HTTP " + upstream.status };
      }

      const contentType = (upstream.headers.get("content-type") || "")
        .split(";")[0]
        .trim()
        .toLowerCase();
      if (!contentType.startsWith("image/")) {
        return { ok: false, status: 502, error: "Artwork upstream is not an image" };
      }

      if (!upstream.body) {
        const buf = Buffer.from(await upstream.arrayBuffer());
        if (buf.length > ARTWORK_MAX_BYTES) {
          return { ok: false, status: 502, error: "Artwork too large" };
        }
        return { ok: true, status: 200, contentType, body: buf };
      }

      const reader = upstream.body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > ARTWORK_MAX_BYTES) {
          try {
            await reader.cancel();
          } catch {}
          return { ok: false, status: 502, error: "Artwork too large" };
        }
        chunks.push(Buffer.from(value));
      }
      return { ok: true, status: 200, contentType, body: Buffer.concat(chunks) };
    } catch (err) {
      return { ok: false, status: 502, error: err.name === "AbortError" ? "Artwork fetch timeout" : err.message };
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, status: 502, error: "Too many artwork redirects" };
}

async function applyPreset(name) {
  if (!PRESET_CONFIG[name]) return { ok: false, status: 404, error: "Unknown preset: " + name };
  await refreshOwnTone(false);
  const preset = resolvePresets(state.owntone.outputs)[name];
  if (!preset.outputs.length) {
    return { ok: false, status: 409, error: "None of the outputs in preset " + name + " are known to OwnTone" };
  }
  const res = await owntoneFetch("/api/outputs/set", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ outputs: preset.outputs }),
  });
  if (!res.ok) {
    // Fallback to toggling each output individually
    const targetSet = new Set(preset.outputs);
    await Promise.all(
      state.owntone.outputs.map((o) =>
        owntoneFetch("/api/outputs/" + encodeURIComponent(o.id), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ selected: targetSet.has(String(o.id)) }),
        })
      )
    );
  }
  await refreshOwnTone(false);
  return { ok: true, status: 200, preset: name, state: buildUnifiedState() };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://" + (req.headers.host || "localhost"));
  const pathname = url.pathname;
  const method = req.method;

  try {
    // SSE stream
    if (method === "GET" && pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write("retry: 2000\n");
      res.write("event: state\ndata: " + JSON.stringify(buildUnifiedState()) + "\n\n");
      sseClients.add(res);
      const keepAlive = setInterval(() => {
        try { res.write(": ping\n\n"); } catch {}
      }, 20000);
      req.on("close", () => {
        clearInterval(keepAlive);
        sseClients.delete(res);
      });
      return;
    }

    // Unified state
    if (method === "GET" && pathname === "/api/state") {
      if (!state.owntone.lastUpdated) await refreshOwnTone(true);
      return sendJSON(res, 200, buildUnifiedState());
    }

    // Health & diagnostics
    if (method === "GET" && pathname === "/api/health") {
      const report = await getHealthReport();
      return sendJSON(res, 200, report);
    }

    // One-tap resync: stop -> brief wait -> play to re-lock the OwnTone clock
    if (method === "POST" && pathname === "/api/resync") {
      const result = await resyncOwnTone();
      return sendJSON(res, result.status || (result.ok ? 200 : 500), result);
    }

    // Restart OwnTone
    if (method === "POST" && pathname === "/api/actions/restart-owntone") {
      const uid = process.getuid();
      const target = "gui/" + uid + "/" + OWNTONE_LAUNCHD_LABEL;
      return execFile(
        "/bin/launchctl",
        ["kickstart", "-k", target],
        { timeout: 10000 },
        (err, stdout, stderr) => {
          if (err) {
            log("[Action] restart-owntone failed:", err.message, stderr);
            return sendJSON(res, 500, {
              ok: false,
              error: err.message,
              stderr: stderr.trim(),
            });
          }
          log("[Action] restart-owntone succeeded:", target);
          setTimeout(() => refreshOwnTone(true), 1500);
          return sendJSON(res, 200, { ok: true, target, stdout: stdout.trim() });
        }
      );
    }

    // Presets
    const presetMatch = pathname.match(/^\/api\/presets\/([a-z0-9-]+)$/);
    if (method === "POST" && presetMatch) {
      const result = await applyPreset(presetMatch[1]);
      return sendJSON(res, result.status, result);
    }

    // Output offset convenience route
    const offsetMatch = pathname.match(/^\/api\/outputs\/([^/]+)\/offset$/);
    if (method === "PUT" && offsetMatch) {
      const body = await readBody(req);
      const offset_ms = Math.round(Number(body.offset_ms));
      if (!Number.isFinite(offset_ms) || offset_ms < -2000 || offset_ms > 2000) {
        return sendJSON(res, 400, { ok: false, error: "offset_ms must be between -2000 and 2000" });
      }
      const r = await owntoneFetch("/api/outputs/" + encodeURIComponent(offsetMatch[1]), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ offset_ms }),
      });
      await refreshOwnTone(false);
      return sendJSON(res, r.ok ? 200 : r.status, {
        ok: r.ok,
        id: offsetMatch[1],
        offset_ms,
        state: buildUnifiedState(),
      });
    }

    // Outputs list & update
    if (method === "GET" && pathname === "/api/outputs") {
      const r = await owntoneFetch("/api/outputs");
      return sendJSON(res, r.status, r.json || { outputs: [] });
    }
    const outputMatch = pathname.match(/^\/api\/outputs\/([^/]+)$/);
    if (method === "PUT" && outputMatch) {
      const body = await readBody(req);
      const allowed = {};
      if (typeof body.selected === "boolean") allowed.selected = body.selected;
      if (typeof body.volume === "number") {
        allowed.volume = Math.max(0, Math.min(100, Math.round(body.volume)));
      }
      if (typeof body.offset_ms === "number") {
        allowed.offset_ms = Math.max(-2000, Math.min(2000, Math.round(body.offset_ms)));
      }
      const r = await owntoneFetch("/api/outputs/" + encodeURIComponent(outputMatch[1]), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(allowed),
      });
      await refreshOwnTone(false);
      return sendJSON(res, r.ok ? 200 : r.status, { ok: r.ok, state: buildUnifiedState() });
    }

    // OwnTone player & queue proxy
    if (method === "GET" && pathname === "/api/player") {
      const r = await owntoneFetch("/api/player");
      return sendJSON(res, r.status, r.json || {});
    }
    if (method === "GET" && pathname === "/api/queue") {
      const r = await owntoneFetch("/api/queue");
      return sendJSON(res, r.status, r.json || {});
    }
    if (method === "PUT" && pathname === "/api/player/volume") {
      const body = await readBody(req);
      const vol = Math.max(0, Math.min(100, Math.round(Number(body.volume ?? url.searchParams.get("volume")))));
      const r = await owntoneFetch("/api/player/volume?volume=" + vol, { method: "PUT" });
      await refreshOwnTone(false);
      return sendJSON(res, r.ok ? 200 : r.status, { ok: r.ok, volume: vol, state: buildUnifiedState() });
    }
    if (method === "PUT" && /^\/api\/player\/(play|pause|stop|next|previous)$/.test(pathname)) {
      const r = await owntoneFetch(pathname, { method: "PUT" });
      await refreshOwnTone(false);
      return sendJSON(res, r.ok ? 200 : r.status, { ok: r.ok, state: buildUnifiedState() });
    }

    // Unified transport controls (Soloist WS when Spotify active, else OwnTone)
    const transportMatch = pathname.match(/^\/api\/transport\/(play|pause|toggle|next|prev|seek|volume)$/);
    if (method === "POST" && transportMatch) {
      const action = transportMatch[1];
      const body = await readBody(req);
      const unified = buildUnifiedState();
      const useSpotify = state.spotify.connected && unified.nowPlaying.source !== "owntone";

      if (useSpotify) {
        if (action === "toggle") {
          sendSoloistCommand(state.spotify.playing ? "pause" : "play");
        } else if (action === "seek") {
          sendSoloistCommand("seek", { position_ms: Math.max(0, Math.round(Number(body.position_ms || 0))) });
        } else if (action === "volume") {
          sendSoloistCommand("set_volume", { volume: Math.max(0, Math.min(100, Math.round(Number(body.volume || 0)))) });
        } else if (action === "next") {
          sendSoloistCommand("skip_next");
        } else if (action === "prev") {
          sendSoloistCommand("skip_prev");
        } else {
          sendSoloistCommand(action);
        }
        return sendJSON(res, 200, { ok: true, routedTo: "soloist", action });
      } else {
        let ep = null;
        if (action === "play") ep = "/api/player/play";
        else if (action === "pause") ep = "/api/player/pause";
        else if (action === "toggle") {
          ep = state.owntone.player?.state === "play" ? "/api/player/pause" : "/api/player/play";
        } else if (action === "next") ep = "/api/player/next";
        else if (action === "prev") ep = "/api/player/previous";
        else if (action === "seek") {
          ep = "/api/player/seek?position_ms=" + Math.max(0, Math.round(Number(body.position_ms || 0)));
        } else if (action === "volume") {
          ep = "/api/player/volume?volume=" + Math.max(0, Math.min(100, Math.round(Number(body.volume || 0))));
        }
        if (ep) {
          const r = await owntoneFetch(ep, { method: "PUT" });
          await refreshOwnTone(false);
          return sendJSON(res, r.ok ? 200 : r.status, {
            ok: r.ok,
            routedTo: "owntone",
            action,
            state: buildUnifiedState(),
          });
        }
      }
    }

    // Artwork proxy: OwnTone ?path= or Spotify CDN ?url=
    if (method === "GET" && pathname === "/api/artwork") {
      const externalUrl = url.searchParams.get("url");
      if (externalUrl) {
        const result = await fetchAllowedArtwork(externalUrl);
        if (!result.ok) {
          res.writeHead(result.status);
          res.end(result.error || "Artwork proxy failed");
          return;
        }
        res.writeHead(200, {
          "Content-Type": result.contentType,
          "Cache-Control": "public, max-age=86400, immutable",
        });
        res.end(result.body);
        return;
      }

      const artPath = url.searchParams.get("path") || "";
      const clean = artPath.replace(/^\.\//, "/");
      if (!clean.startsWith("/artwork/")) {
        res.writeHead(400);
        res.end("Invalid artwork path");
        return;
      }
      const upstream = await fetch(OWNTONE_BASE + clean);
      if (!upstream.ok) {
        res.writeHead(upstream.status);
        res.end();
        return;
      }
      const buf = Buffer.from(await upstream.arrayBuffer());
      res.writeHead(200, {
        "Content-Type": upstream.headers.get("content-type") || "image/jpeg",
        "Cache-Control": "public, max-age=300",
      });
      res.end(buf);
      return;
    }

    // Static assets
    if (method === "GET" || method === "HEAD") {
      return serveStatic(res, pathname);
    }

    sendJSON(res, 404, { error: "Not Found" });
  } catch (err) {
    log("[HTTP Error]", method, pathname, err.message);
    sendJSON(res, 500, { error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------
async function main() {
  await refreshOwnTone(true);
  const wsPort = state.owntone.config?.websocket_port || 3688;
  startOwnToneWS(wsPort);
  soloistWS.start();
  checkBlackHoleSampleRate();

  const logInit = logTailer.init();
  if (logInit.missing) {
    log("[SyncHealth] OwnTone log not found yet (will retry):", OWNTONE_LOG_PATH);
  } else {
    log("[SyncHealth] Tailing OwnTone log from EOF:", OWNTONE_LOG_PATH, "offset=" + logInit.offset);
  }

  setInterval(() => refreshOwnTone(false), 5000);
  setInterval(() => checkBlackHoleSampleRate(), 60000);
  setInterval(pollOwntoneLog, 2000);
  if (AUTO_PAUSE_IDLE_SEC > 0) {
    setInterval(tickIdleController, 1000);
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

