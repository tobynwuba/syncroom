import { execFile } from "node:child_process";
import fs from "node:fs";

/**
 * PulseAudio aux latency / drift logger.
 *
 * OwnTone's PulseAudio output (pulse.c) sizes its buffer once at stream open
 * (tlength = output buffer duration + offset_ms). With the SyncRoom latency
 * servo in Toby's OwnTone fork, pulse.c holds the queued audio at that tlength:
 * every 2 s it measures the server-side buffer depth plus the sink latency
 * (the same "Buffer Latency" + "Sink Latency" that "pactl list sink-inputs"
 * reports) against target = tlength + sink latency.
 *
 * This monitor samples "pactl list sink-inputs" every 10 s while OwnTone is
 * playing and the PulseAudio output (Mac mini aux) is selected, and compares
 * the total with the same target the servo uses:
 *
 *   target = start_buffer_ms + pulseaudio offset_ms + current sink latency
 *
 * It used to lock a baseline from an early reading instead. That reading could
 * land while the buffer was still refilling, or before the sink latency was
 * accounted for, so the logger kept warning while the servo was on target.
 *
 * pactl readings are single snapshots and occasionally dip by 15 to 30 ms for
 * one poll, so drift is judged on the median of the last 3 readings, and
 * warnings are held back for a short settle period after playback starts or a
 * resync while the buffer refills.
 */

export const AUX_DRIFT_POLL_MS = 10000;
export const AUX_DRIFT_THRESHOLD_MS = 20;
export const AUX_DRIFT_HEALTHY_LOG_MS = 60000;
export const AUX_DRIFT_MEDIAN_WINDOW = 3;
export const AUX_DRIFT_SETTLE_MS = 60000;
export const OWNTONE_DEFAULT_START_BUFFER_MS = 2250;
export const PACTL_TIMEOUT_MS = 2000;
export const PACTL_FALLBACK_PATH = "/opt/homebrew/bin/pactl";

const OWNTONE_NAME_RE = /owntone|forked-daapd/i;

export function round1(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return null;
  const r = Math.round(n * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

function fmtMs(n) {
  return n === null || n === undefined ? "n/a" : n.toFixed(1) + "ms";
}

function fmtSigned(n) {
  if (n === null || n === undefined) return "n/a";
  return (n > 0 ? "+" : "") + n.toFixed(1) + "ms";
}

/** Parse "pactl list sink-inputs" text into one object per sink-input. */
export function parseSinkInputs(text) {
  if (!text || typeof text !== "string") return [];
  const blocks = [];
  let cur = null;
  let inProps = false;
  for (const raw of text.split(/\r?\n/)) {
    const header = raw.match(/^Sink Input #(\d+)/);
    if (header) {
      cur = {
        index: Number(header[1]),
        driver: null,
        sink: null,
        sampleSpec: null,
        corked: null,
        bufferLatencyUsec: null,
        sinkLatencyUsec: null,
        resampleMethod: null,
        properties: {},
      };
      blocks.push(cur);
      inProps = false;
      continue;
    }
    if (!cur) continue;
    const line = raw.trim();
    if (!line) continue;
    if (inProps) {
      const p = line.match(/^([^=]+?)\s*=\s*(.*)$/);
      if (p) {
        let v = p[2].trim();
        if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) v = v.slice(1, -1);
        cur.properties[p[1].trim()] = v;
      }
      continue;
    }
    if (/^Properties:/.test(line)) {
      inProps = true;
      continue;
    }
    let m;
    if ((m = line.match(/^Driver:\s*(.*)$/))) cur.driver = m[1].trim();
    else if ((m = line.match(/^Sink:\s*(\d+)/))) cur.sink = Number(m[1]);
    else if ((m = line.match(/^Sample Specification:\s*(.*)$/))) cur.sampleSpec = m[1].trim();
    else if ((m = line.match(/^Corked:\s*(\S+)/))) cur.corked = /^yes$/i.test(m[1]);
    else if ((m = line.match(/^Buffer Latency:\s*(\d+(?:\.\d+)?)\s*usec/))) cur.bufferLatencyUsec = Number(m[1]);
    else if ((m = line.match(/^Sink Latency:\s*(\d+(?:\.\d+)?)\s*usec/))) cur.sinkLatencyUsec = Number(m[1]);
    else if ((m = line.match(/^Resample method:\s*(.*)$/))) cur.resampleMethod = m[1].trim();
  }
  return blocks;
}

export function isOwntoneSinkInput(si) {
  if (!si) return false;
  const props = si.properties || {};
  return [props["application.name"], props["media.name"], props["application.process.binary"]]
    .some((v) => typeof v === "string" && OWNTONE_NAME_RE.test(v));
}

/**
 * Pick OwnTone's sink-input. Prefer one whose application/media name mentions
 * OwnTone (or forked-daapd). Otherwise, if exactly one sink-input exists and it
 * is uncorked, assume it is OwnTone's.
 */
export function selectOwntoneSinkInput(inputs) {
  const list = Array.isArray(inputs) ? inputs : [];
  const named = list.filter(isOwntoneSinkInput);
  if (named.length === 1) return { sinkInput: named[0], matchedBy: "name" };
  if (named.length > 1) {
    const uncorked = named.filter((s) => s.corked === false);
    return { sinkInput: uncorked[0] || named[0], matchedBy: "name" };
  }
  if (list.length === 1 && list[0].corked === false) {
    return { sinkInput: list[0], matchedBy: "single-uncorked" };
  }
  return { sinkInput: null, matchedBy: null };
}

/** True when any selected OwnTone output is the PulseAudio (aux) output. */
export function isPulseOutputSelected(outputs) {
  return (Array.isArray(outputs) ? outputs : []).some(
    (o) => o && o.selected && /^pulse\s*audio$/i.test(String(o.type || "").trim())
  );
}

export function readingFromSinkInput(si) {
  if (!si) return null;
  const bufferMs = si.bufferLatencyUsec === null ? null : round1(si.bufferLatencyUsec / 1000);
  const sinkMs = si.sinkLatencyUsec === null ? null : round1(si.sinkLatencyUsec / 1000);
  const totalMs = bufferMs === null || sinkMs === null ? null : round1(bufferMs + sinkMs);
  return {
    index: si.index,
    bufferMs,
    sinkMs,
    totalMs,
    corked: si.corked,
    sampleSpec: si.sampleSpec,
    resampleMethod: si.resampleMethod,
  };
}

/**
 * Read general.start_buffer_ms from an owntone.conf text.
 * Returns the default (2250) when the option is absent, commented out or invalid.
 */
export function parseStartBufferMs(confText, fallback = OWNTONE_DEFAULT_START_BUFFER_MS) {
  if (!confText || typeof confText !== "string") return fallback;
  let section = null;
  for (const raw of confText.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const sec = line.match(/^([A-Za-z_]+)\b[^{]*\{/);
    if (sec) {
      section = sec[1].toLowerCase();
      continue;
    }
    if (/^\}/.test(line)) {
      section = null;
      continue;
    }
    const m = line.match(/^start_buffer_ms\s*=\s*(\d+)\s*$/);
    if (m && (section === "general" || section === null)) {
      const v = Number(m[1]);
      if (Number.isFinite(v) && v > 0) return v;
    }
  }
  return fallback;
}

/** offset_ms of the PulseAudio output from OwnTone's /api/outputs list, or 0. */
export function pulseOutputOffsetMs(outputs) {
  const pulse = (Array.isArray(outputs) ? outputs : []).find(
    (o) => o && /^pulse\s*audio$/i.test(String(o.type || "").trim())
  );
  const v = pulse ? Number(pulse.offset_ms) : 0;
  return Number.isFinite(v) ? v : 0;
}

/**
 * Buffer (tlength) target in ms, mirroring pulse.c:
 *   delay_ms = start_buffer_ms; if (delay_ms + offset_ms >= 0) delay_ms += offset_ms;
 */
export function pulseBufferTargetMs(startBufferMs, offsetMs) {
  const start = Number(startBufferMs);
  if (!Number.isFinite(start) || start <= 0) return null;
  const offset = Number.isFinite(Number(offsetMs)) ? Number(offsetMs) : 0;
  return start + offset >= 0 ? round1(start + offset) : round1(start);
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function emptySnapshot() {
  return {
    active: false,
    totalMs: null,
    bufferMs: null,
    sinkMs: null,
    baselineMs: null,
    bufferTargetMs: null,
    medianMs: null,
    driftMs: null,
    drifted: false,
    settling: false,
    sampleSpec: null,
    resampleMethod: null,
    updatedAt: null,
  };
}

/**
 * Pure target / drift state machine. Feed it readings; it returns the log
 * lines to emit. Kept free of timers and child processes so it is unit-testable.
 *
 * bufferTargetMs: tlength target (start_buffer_ms + pulseaudio offset_ms).
 * When it is null the tracker falls back to the legacy behaviour of locking a
 * baseline from a settled reading.
 */
export function createAuxDriftTracker({
  thresholdMs = AUX_DRIFT_THRESHOLD_MS,
  healthyLogMs = AUX_DRIFT_HEALTHY_LOG_MS,
  medianWindow = AUX_DRIFT_MEDIAN_WINDOW,
  settleMs = AUX_DRIFT_SETTLE_MS,
  bufferTargetMs = null,
} = {}) {
  let snap = emptySnapshot();
  let target = Number.isFinite(bufferTargetMs) ? bufferTargetMs : null;
  let hist = [];
  let settleCount = 0;
  let lastHealthyLogAt = null;
  let inactiveReason = null;
  let settleStartedAt = null;
  let wasDrifted = false;

  function reset(reason) {
    const hadState = snap.active || snap.baselineMs !== null || hist.length > 0 || settleCount > 0;
    snap = emptySnapshot();
    hist = [];
    settleCount = 0;
    lastHealthyLogAt = null;
    inactiveReason = reason || null;
    settleStartedAt = null;
    wasDrifted = false;
    return hadState;
  }

  /** Playback stopped/paused or aux deselected. */
  function deactivate(reason, now = Date.now()) {
    reset(reason);
    snap.updatedAt = now;
  }

  /** Resync: playback restarts and the buffer refills; drop the window and settle again. */
  function noteResync(now = Date.now()) {
    hist = [];
    settleCount = 0;
    snap.medianMs = null;
    snap.driftMs = null;
    snap.drifted = false;
    if (target === null) snap.baselineMs = null;
    lastHealthyLogAt = null;
    settleStartedAt = now;
    wasDrifted = false;
  }

  /** Update the tlength target (for example when OwnTone reports a new offset_ms). */
  function setBufferTargetMs(ms) {
    target = Number.isFinite(ms) ? ms : null;
  }

  function referenceFor(reading) {
    if (target === null) return snap.baselineMs;
    // Like the servo: the tlength target plus the sink latency of this reading.
    return round1(target + (reading.sinkMs || 0));
  }

  /**
   * reading: result of readingFromSinkInput, or null when no sink-input found.
   */
  function observe(reading, now = Date.now()) {
    const logs = [];
    if (!snap.active) settleStartedAt = now;
    snap.active = true;
    snap.updatedAt = now;
    snap.bufferTargetMs = target;

    const usable =
      reading &&
      reading.corked !== true &&
      reading.totalMs !== null &&
      reading.totalMs > 0;

    if (!reading) {
      snap.bufferMs = null;
      snap.sinkMs = null;
      snap.totalMs = null;
      snap.sampleSpec = null;
      snap.resampleMethod = null;
      return logs;
    }

    snap.bufferMs = reading.bufferMs;
    snap.sinkMs = reading.sinkMs;
    snap.totalMs = reading.totalMs;
    snap.sampleSpec = reading.sampleSpec;
    snap.resampleMethod = reading.resampleMethod;

    if (!usable) {
      // Corked or zero latency: keep state, but do not compute drift
      // from a reading that does not reflect steady playback.
      snap.driftMs = null;
      snap.drifted = false;
      return logs;
    }

    // Legacy fallback when no target is known: lock a baseline from a reading.
    if (target === null && snap.baselineMs === null) {
      if (settleCount < 1) {
        settleCount += 1;
        return logs;
      }
      snap.baselineMs = reading.totalMs;
    }

    hist.push(reading.totalMs);
    if (hist.length > medianWindow) hist.shift();
    const med = round1(median(hist));
    snap.medianMs = med;

    const reference = referenceFor(reading);
    snap.baselineMs = reference;
    const driftMs = round1(med - reference);
    snap.driftMs = driftMs;

    const settling = settleStartedAt !== null && now - settleStartedAt < settleMs;
    snap.settling = settling;
    const over = Math.abs(driftMs) >= thresholdMs;
    // Need a full window before judging, and hold warnings during settling
    // unless the buffer has clearly settled on target.
    const warmedUp = hist.length >= medianWindow;
    snap.drifted = warmedUp && over && !settling;

    const refLabel = target === null
      ? "baseline=" + fmtMs(reference)
      : "target=" + fmtMs(reference) + " (buffer target=" + fmtMs(target) + " + sink=" + fmtMs(reading.sinkMs) + ")";

    if (snap.drifted) {
      logs.push(
        "[AuxDrift] WARN drift=" + fmtSigned(driftMs) +
          " (median=" + fmtMs(med) +
          " of last " + hist.length +
          ", total=" + fmtMs(reading.totalMs) +
          " vs " + refLabel +
          ", buffer=" + fmtMs(reading.bufferMs) +
          ", sink=" + fmtMs(reading.sinkMs) + ")"
      );
      wasDrifted = true;
    } else if (wasDrifted && warmedUp && !over) {
      wasDrifted = false;
      lastHealthyLogAt = now;
      logs.push(
        "[AuxDrift] recovered: median=" + fmtMs(med) +
          " drift=" + fmtSigned(driftMs) +
          " (total=" + fmtMs(reading.totalMs) + " vs " + refLabel + ")"
      );
    } else if (!settling && warmedUp && (lastHealthyLogAt === null || now - lastHealthyLogAt >= healthyLogMs)) {
      lastHealthyLogAt = now;
      logs.push(
        "[AuxDrift] total=" + fmtMs(reading.totalMs) +
          " median=" + fmtMs(med) +
          " drift=" + fmtSigned(driftMs) +
          " (vs " + refLabel +
          ", buffer=" + fmtMs(reading.bufferMs) +
          ", sink=" + fmtMs(reading.sinkMs) + ")"
      );
    }
    return logs;
  }

  return {
    observe,
    deactivate,
    noteResync,
    setBufferTargetMs,
    snapshot: () => ({ ...snap }),
    inactiveReason: () => inactiveReason,
  };
}

function pactlCandidates() {
  const out = [];
  for (const dir of String(process.env.PATH || "").split(":")) {
    if (dir) out.push(dir.replace(/\/$/, "") + "/pactl");
  }
  out.push(PACTL_FALLBACK_PATH);
  const seen = new Set();
  return out.filter((p) => {
    if (seen.has(p)) return false;
    seen.add(p);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** Run "pactl list sink-inputs". Resolves to text, or null if pactl is unavailable or fails. */
export function runPactlListSinkInputs({ timeoutMs = PACTL_TIMEOUT_MS, exec = execFile } = {}) {
  const candidates = pactlCandidates();
  return new Promise((resolve) => {
    const tryNext = (i) => {
      if (i >= candidates.length) return resolve(null);
      exec(
        candidates[i],
        ["list", "sink-inputs"],
        { timeout: timeoutMs, maxBuffer: 1024 * 1024, env: process.env },
        (err, stdout) => {
          if (err) {
            if (err.code === "ENOENT" || err.code === "EACCES") return tryNext(i + 1);
            return resolve(null);
          }
          resolve(typeof stdout === "string" ? stdout : String(stdout || ""));
        }
      );
    };
    tryNext(0);
  });
}

/**
 * Wire the tracker to OwnTone state. tick() is meant to be called every 10 s.
 */
export function createAuxDriftMonitor({
  state,
  log = console.log,
  runPactl = runPactlListSinkInputs,
  now = () => Date.now(),
  tracker = createAuxDriftTracker(),
  onChange = null,
  getBufferTargetMs = null,
} = {}) {
  let inFlight = false;
  let lastErrorLoggedAt = -Infinity;

  function refreshTarget() {
    if (typeof getBufferTargetMs !== "function") return;
    try {
      tracker.setBufferTargetMs(getBufferTargetMs());
    } catch {
      // Keep the previous target.
    }
  }

  function shouldMonitor() {
    const playing = state?.owntone?.player?.state === "play";
    return playing && isPulseOutputSelected(state?.owntone?.outputs);
  }

  function emit(lines) {
    for (const l of lines) log(l);
  }

  async function tick() {
    if (inFlight) return tracker.snapshot();
    inFlight = true;
    try {
      if (!shouldMonitor()) {
        const wasActive = tracker.snapshot().active;
        const playing = state?.owntone?.player?.state === "play";
        tracker.deactivate(playing ? "aux deselected" : "playback not playing", now());
        if (wasActive && onChange) onChange();
        return tracker.snapshot();
      }
      let text = null;
      try {
        text = await runPactl();
      } catch {
        text = null;
      }
      // State may have changed while pactl ran.
      if (!shouldMonitor()) {
        tracker.deactivate("playback stopped during poll", now());
        return tracker.snapshot();
      }
      if (text === null) {
        const t = now();
        if (t - lastErrorLoggedAt > 10 * 60 * 1000) {
          lastErrorLoggedAt = t;
          log("[AuxDrift] pactl unavailable or failed; skipping aux latency sample");
        }
        emit(tracker.observe(null, t));
        return tracker.snapshot();
      }
      refreshTarget();
      const { sinkInput } = selectOwntoneSinkInput(parseSinkInputs(text));
      emit(tracker.observe(readingFromSinkInput(sinkInput), now()));
      if (onChange) onChange();
      return tracker.snapshot();
    } finally {
      inFlight = false;
    }
  }

  function noteResync() {
    tracker.noteResync(now());
  }

  return {
    tick,
    noteResync,
    shouldMonitor,
    snapshot: () => tracker.snapshot(),
  };
}

