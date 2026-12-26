import { execFile } from "node:child_process";
import { SimpleWS } from "./simple-ws.mjs";
import { LogTailer, isUnderrunLogLine, buildSyncHealthSnapshot } from "./sync-health.mjs";

/**
 * OwnTone logs this when an AirPlay speaker (for example the KEF LSX II) marks
 * itself busy or sets prevent-playback and no output session is left. OwnTone
 * then pauses playback without closing the Spotify pipe input, so it stops
 * reading spotify.pipe while the bridge keeps the write end open. The unread
 * pipe fills, the bridge blocks, and capture backs up, which is heard as
 * crackling when playback resumes.
 */
const SPEAKER_BUSY_SUSPEND_RE = /player: Suspending playback, speaker \(id=\d+\) set 'busy' or 'prevent-playback' flag/;

export function isSpeakerBusySuspendLine(line) {
  if (!line || typeof line !== "string") return false;
  return SPEAKER_BUSY_SUSPEND_RE.test(line);
}

export const BUSY_SUSPEND_STOP_COOLDOWN_MS = 15000;

/**
 * Decide whether a busy-suspend log line should stop the OwnTone pipe session.
 * Stops at most once per cooldown window and never while a stop is in flight,
 * so repeated busy flags cannot cause a stop loop.
 */
export function shouldStopAfterBusySuspend({
  now,
  lastStopAt = 0,
  inFlight = false,
  cooldownMs = BUSY_SUSPEND_STOP_COOLDOWN_MS,
} = {}) {
  if (inFlight) return false;
  if (lastStopAt && now - lastStopAt < cooldownMs) return false;
  return true;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * OwnTone HTTP API + WebSocket client / state sync, plus idle auto-pause
 * actions that talk to OwnTone and the underrun log watcher.
 */
export function createOwntoneClient({
  baseUrl,
  state,
  log,
  broadcastState,
  idleController,
  autoPauseIdleSec,
  owntoneLogPath,
  getResyncInFlight,
  setResyncInFlight,
  notePlayerStateTransition,
  clearSlipDetected,
  buildUnifiedState,
  onResync = null,
}) {
  async function owntoneFetch(endpoint, options = {}) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    try {
      const res = await fetch(baseUrl + endpoint, {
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
      autoPauseIdleSec,
    });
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
        !getResyncInFlight()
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
        log("[IdlePause] Spotify idle for " + autoPauseIdleSec + "s — stopping OwnTone pipe session");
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
    if (autoPauseIdleSec <= 0) return;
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
    if (getResyncInFlight()) {
      return { ok: false, status: 409, error: "Resync already in progress" };
    }
    setResyncInFlight(true);
    try {
      await refreshOwnTone(false);
      log("[Resync] Stopping OwnTone for clean clock reset");
      if (typeof onResync === "function") {
        try { onResync(); } catch {}
      }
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
      setResyncInFlight(false);
    }
  }

  function noteUnderrun(line) {
    state.syncHealth.slip_detected = true;
    state.syncHealth.last_underrun_at = Date.now();
    state.syncHealth.last_underrun_reason = String(line).slice(0, 240);
    log("[SyncHealth] Underrun / sync slip:", state.syncHealth.last_underrun_reason);
    broadcastState();
  }

  // Speaker busy / prevent-playback suspend: stop the pipe session so OwnTone
  // closes and releases spotify.pipe instead of leaving it open and unread.
  // The bridge then sees the closed pipe, and pipe_autostart begins a clean
  // session the next time the bridge writes audio.
  let busyStopInFlight = false;
  let lastBusyStopAt = 0;

  async function handleSpeakerBusySuspend(line) {
    const now = Date.now();
    if (!shouldStopAfterBusySuspend({ now, lastStopAt: lastBusyStopAt, inFlight: busyStopInFlight })) {
      return false;
    }
    busyStopInFlight = true;
    lastBusyStopAt = now;
    idleController.markActionStart();
    try {
      log(
        "[BusySuspend] Speaker set busy/prevent-playback and OwnTone suspended playback; stopping OwnTone pipe session so spotify.pipe is released: " +
          String(line).slice(0, 200)
      );
      await owntoneFetch("/api/player/stop", { method: "PUT" });
      await refreshOwnTone(false);
      return true;
    } catch (err) {
      log("[BusySuspend] Failed to stop OwnTone pipe session:", err.message);
      return false;
    } finally {
      idleController.markActionDone();
      busyStopInFlight = false;
    }
  }

  const logTailer = new LogTailer(owntoneLogPath, {
    startAtEof: true,
    onLine: (line) => {
      if (isUnderrunLogLine(line)) noteUnderrun(line);
      if (isSpeakerBusySuspendLine(line)) handleSpeakerBusySuspend(line);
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
      log,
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

  // Pipeline sample-rate check (read-only via system_profiler, never runs capture)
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

  return {
    owntoneFetch,
    refreshOwnTone,
    applyIdleAction,
    tickIdleController,
    resyncOwnTone,
    startOwnToneWS,
    pollOwntoneLog,
    logTailer,
    checkBlackHoleSampleRate,
    handleSpeakerBusySuspend,
    currentQueueItem,
    isPipeItem,
    queueHasPipe,
    isOwntonePlayingPipe,
    isOwntoneStoppedOrPaused,
    syncHealthPayload,
  };
}
