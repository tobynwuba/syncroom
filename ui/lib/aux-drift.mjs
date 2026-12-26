import { execFile } from "node:child_process";
import fs from "node:fs";

/**
 * PulseAudio aux latency / drift logger.
 *
 * OwnTone's PulseAudio output (pulse.c) sizes its buffer once at stream open
 * (tlength = output buffer duration + offset_ms) and then feeds it open loop;
 * upstream still carries "TODO for Pulseaudio - Add real sync with AirPlay".
 * If the Mac mini's CoreAudio clock and OwnTone's playback clock diverge, the
 * real PulseAudio buffer depth moves away from its starting value and the aux
 * speaker drifts against the KEF without anything being logged.
 *
 * This monitor samples "pactl list sink-inputs" every 10 s while OwnTone is
 * playing and the PulseAudio output (Mac mini aux) is selected, records the
 * settled buffer + sink latency as a baseline, and logs how far the total has
 * moved since then.
 */

export const AUX_DRIFT_POLL_MS = 10000;
export const AUX_DRIFT_THRESHOLD_MS = 15;
export const AUX_DRIFT_HEALTHY_LOG_MS = 60000;
export const AUX_DRIFT_SETTLE_READINGS = 1;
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

function emptySnapshot() {
  return {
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
  };
}

/**
 * Pure baseline / drift state machine. Feed it readings; it returns the log
 * lines to emit. Kept free of timers and child processes so it is unit-testable.
 */
export function createAuxDriftTracker({
  thresholdMs = AUX_DRIFT_THRESHOLD_MS,
  healthyLogMs = AUX_DRIFT_HEALTHY_LOG_MS,
  settleReadings = AUX_DRIFT_SETTLE_READINGS,
} = {}) {
  let snap = emptySnapshot();
  let settleCount = 0;
  let lastHealthyLogAt = null;
  let inactiveReason = null;

  function reset(reason) {
    const hadState = snap.active || snap.baselineMs !== null || settleCount > 0;
    snap = emptySnapshot();
    settleCount = 0;
    lastHealthyLogAt = null;
    inactiveReason = reason || null;
    return hadState;
  }

  /** Playback stopped/paused or aux deselected. */
  function deactivate(reason, now = Date.now()) {
    reset(reason);
    snap.updatedAt = now;
  }

  /** Resync: drop the baseline but keep monitoring; next settled reading re-locks it. */
  function noteResync() {
    snap.baselineMs = null;
    snap.driftMs = null;
    snap.drifted = false;
    settleCount = 0;
    lastHealthyLogAt = null;
  }

  /**
   * reading: result of readingFromSinkInput, or null when no sink-input found.
   */
  function observe(reading, now = Date.now()) {
    const logs = [];
    snap.active = true;
    snap.updatedAt = now;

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
      // Corked or zero latency: keep the baseline, but do not compute drift
      // from a reading that does not reflect steady playback.
      snap.driftMs = null;
      snap.drifted = false;
      return logs;
    }

    if (snap.baselineMs === null) {
      if (settleCount < settleReadings) {
        settleCount += 1;
        return logs;
      }
      snap.baselineMs = reading.totalMs;
      snap.driftMs = 0;
      snap.drifted = false;
      lastHealthyLogAt = now;
      logs.push(
        "[AuxDrift] Baseline set: total=" + fmtMs(snap.baselineMs) +
          " (buffer=" + fmtMs(reading.bufferMs) +
          ", sink=" + fmtMs(reading.sinkMs) +
          ", spec=" + (reading.sampleSpec || "unknown") +
          ", resample=" + (reading.resampleMethod || "unknown") + ")"
      );
      return logs;
    }

    const driftMs = round1(reading.totalMs - snap.baselineMs);
    snap.driftMs = driftMs;
    snap.drifted = Math.abs(driftMs) >= thresholdMs;

    if (snap.drifted) {
      logs.push(
        "[AuxDrift] WARN drift=" + fmtSigned(driftMs) +
          " (total=" + fmtMs(reading.totalMs) +
          " vs baseline=" + fmtMs(snap.baselineMs) +
          ", buffer=" + fmtMs(reading.bufferMs) +
          ", sink=" + fmtMs(reading.sinkMs) + ")"
      );
    } else if (lastHealthyLogAt === null || now - lastHealthyLogAt >= healthyLogMs) {
      lastHealthyLogAt = now;
      logs.push(
        "[AuxDrift] total=" + fmtMs(reading.totalMs) +
          " drift=" + fmtSigned(driftMs) +
          " (buffer=" + fmtMs(reading.bufferMs) +
          ", sink=" + fmtMs(reading.sinkMs) + ")"
      );
    }
    return logs;
  }

  return {
    observe,
    deactivate,
    noteResync,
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
} = {}) {
  let inFlight = false;
  let lastErrorLoggedAt = -Infinity;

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
      const { sinkInput } = selectOwntoneSinkInput(parseSinkInputs(text));
      emit(tracker.observe(readingFromSinkInput(sinkInput), now()));
      if (onChange) onChange();
      return tracker.snapshot();
    } finally {
      inFlight = false;
    }
  }

  function noteResync() {
    tracker.noteResync();
  }

  return {
    tick,
    noteResync,
    shouldMonitor,
    snapshot: () => tracker.snapshot(),
  };
}

