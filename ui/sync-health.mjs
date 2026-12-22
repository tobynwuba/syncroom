import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// ---------------------------------------------------------------------------
// OwnTone log underrun / sync-slip detection
// ---------------------------------------------------------------------------

const UNDERRUN_PATTERNS = [
  /Pulseaudio reports buffer underrun/i,
  /buffer underrun/i,
  /clock drift/i,
  /playback.*out of sync/i,
  /sync.*(slip|drift|lost)/i,
];

export function isUnderrunLogLine(line) {
  if (!line || typeof line !== "string") return false;
  return UNDERRUN_PATTERNS.some((re) => re.test(line));
}

export function defaultOwntoneLogPath() {
  return path.join(os.homedir(), "audio/owntone/var/log/owntone.log");
}

/**
 * Incrementally tails a log file from the current EOF.
 * Handles rotation/truncation; silently tolerates a missing file.
 */
export class LogTailer {
  constructor(filePath, { onLine, startAtEof = true } = {}) {
    this.filePath = filePath;
    this.onLine = onLine || (() => {});
    this.offset = 0;
    this.started = false;
    this.startAtEof = startAtEof;
    this._partial = "";
  }

  /** Seed offset to EOF (or 0 if missing). Call once before polling. */
  init() {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.offset = 0;
        this.started = true;
        return { ok: true, missing: true, offset: 0 };
      }
      const stat = fs.statSync(this.filePath);
      this.offset = this.startAtEof ? stat.size : 0;
      this.started = true;
      return { ok: true, missing: false, offset: this.offset, size: stat.size };
    } catch (err) {
      this.offset = 0;
      this.started = true;
      return { ok: false, error: err.message, offset: 0 };
    }
  }

  /**
   * Read newly appended bytes. Returns { lines, truncated, missing }.
   * On truncation/rotation (size < offset), resets to 0 and reads the new file.
   */
  poll() {
    if (!this.started) this.init();
    try {
      if (!fs.existsSync(this.filePath)) {
        this.offset = 0;
        this._partial = "";
        return { lines: [], truncated: false, missing: true };
      }
      const stat = fs.statSync(this.filePath);
      let truncated = false;
      if (stat.size < this.offset) {
        // Rotated or truncated — start from beginning of the new file.
        this.offset = 0;
        this._partial = "";
        truncated = true;
      }
      if (stat.size === this.offset) {
        return { lines: [], truncated, missing: false };
      }

      const fd = fs.openSync(this.filePath, "r");
      try {
        const length = stat.size - this.offset;
        const buf = Buffer.alloc(length);
        fs.readSync(fd, buf, 0, length, this.offset);
        this.offset = stat.size;
        const chunk = this._partial + buf.toString("utf8");
        const parts = chunk.split(/\r?\n/);
        this._partial = parts.pop() || "";
        const lines = parts.filter((l) => l.length > 0);
        for (const line of lines) {
          try {
            this.onLine(line);
          } catch {}
        }
        return { lines, truncated, missing: false };
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      return { lines: [], truncated: false, missing: false, error: err.message };
    }
  }
}

// ---------------------------------------------------------------------------
// Auto-pause OwnTone when Spotify Connect (Soloist) is idle
// ---------------------------------------------------------------------------

/**
 * Pure idle-controller state machine. Call tick() periodically and on Soloist
 * updates. Returns actions: "stop" | "play" | null.
 *
 * Guards:
 * - Only stops OwnTone when it is currently playing the Spotify pipe.
 * - Only auto-resumes if we were the ones who stopped (or Spotify re-idled
 *   after a manual OwnTone pause, clearing the suppress flag).
 * - Does not fight a manual OwnTone pause while Spotify is still playing.
 */
export function createIdleController({
  idleSec = 20,
  now = () => Date.now(),
} = {}) {
  const ctrl = {
    idleSec: Number(idleSec) || 0,
    idleSince: null,
    weAutoStopped: false,
    suppressAutoResume: false,
    lastSpotifyPlaying: false,
    actionInFlight: false,
    lastActionAt: null,

    setIdleSec(sec) {
      ctrl.idleSec = Math.max(0, Number(sec) || 0);
      if (ctrl.idleSec === 0) ctrl.idleSince = null;
    },

    /**
     * @param {object} snap
     * @param {boolean} snap.soloistConnected
     * @param {boolean} snap.spotifyPlaying  true when Soloist reports playing
     * @param {boolean} [snap.spotifyActive] if false, treat as idle when known
     * @param {boolean} snap.owntonePlayingPipe  OwnTone state===play on pipe item
     * @param {boolean} snap.owntoneStoppedOrPaused  state is stop or pause
     * @param {boolean} snap.queueHasPipe
     * @param {boolean} [snap.manualOwnTonePause] OwnTone left play while Spotify still playing (external)
     */
    tick(snap) {
      if (ctrl.idleSec <= 0) return null;
      if (ctrl.actionInFlight) return null;
      if (!snap.soloistConnected) {
        ctrl.idleSince = null;
        return null;
      }

      // Idle when not playing. Treat active===false as idle only when the
      // caller passes an explicit boolean (omit / undefined when unknown so a
      // default false does not keep OwnTone stopped forever).
      const spotifyIdle =
        !snap.spotifyPlaying || snap.spotifyActive === false;

      if (snap.manualOwnTonePause && snap.spotifyPlaying) {
        ctrl.suppressAutoResume = true;
        ctrl.weAutoStopped = false;
      }

      if (!spotifyIdle) {
        // Spotify is playing again.
        ctrl.lastSpotifyPlaying = true;
        ctrl.idleSince = null;

        if (
          ctrl.weAutoStopped &&
          !ctrl.suppressAutoResume &&
          snap.owntoneStoppedOrPaused &&
          snap.queueHasPipe
        ) {
          ctrl.weAutoStopped = false;
          ctrl.lastActionAt = now();
          return "play";
        }

        return null;
      }

      // Spotify idle
      const wasPlaying = ctrl.lastSpotifyPlaying;
      ctrl.lastSpotifyPlaying = false;

      if (wasPlaying || ctrl.idleSince == null) {
        ctrl.idleSince = now();
        // Leaving a playing session clears the manual-pause suppress so the
        // next play transition can auto-resume a fresh OwnTone session.
        if (wasPlaying) ctrl.suppressAutoResume = false;
      }

      const idleForMs = now() - ctrl.idleSince;
      if (idleForMs < ctrl.idleSec * 1000) return null;

      if (snap.owntonePlayingPipe) {
        ctrl.weAutoStopped = true;
        ctrl.lastActionAt = now();
        return "stop";
      }

      return null;
    },

    markActionDone() {
      ctrl.actionInFlight = false;
    },

    markActionStart() {
      ctrl.actionInFlight = true;
    },
  };

  return ctrl;
}

export function buildSyncHealthSnapshot({
  slipDetected = false,
  lastUnderrunAt = null,
  lastUnderrunReason = null,
  autoPauseIdleSec = 20,
} = {}) {
  return {
    slip_detected: Boolean(slipDetected),
    last_underrun_at: lastUnderrunAt,
    last_underrun_reason: lastUnderrunReason,
    auto_pause_idle_sec: Number(autoPauseIdleSec) || 0,
  };
}
