/**
 * Focused smoke tests for sync-health helpers:
 * - underrun log line parser
 * - LogTailer EOF-start + rotation/truncation
 * - auto-pause idle timer transitions
 *
 * Run: node ui/tests/test-sync-health.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isUnderrunLogLine,
  LogTailer,
  createIdleController,
  buildSyncHealthSnapshot,
} from "../lib/sync-health.mjs";

let passed = 0;
let failed = 0;

function assert(cond, msg) {
  if (cond) {
    passed += 1;
    console.log("  ok  -", msg);
  } else {
    failed += 1;
    console.error("  FAIL -", msg);
  }
}

function section(title) {
  console.log("\n" + title);
}

// ---------------------------------------------------------------------------
section("isUnderrunLogLine");
assert(
  isUnderrunLogLine("Pulseaudio reports buffer underrun"),
  "matches canonical PulseAudio underrun line"
);
assert(
  isUnderrunLogLine("[2026-03-22] player: Pulseaudio reports buffer underrun on aux"),
  "matches underrun with prefix noise"
);
assert(isUnderrunLogLine("WARNING: buffer underrun detected"), "matches generic buffer underrun");
assert(isUnderrunLogLine("clock drift detected on output"), "matches clock drift");
assert(!isUnderrunLogLine("player: state changed to play"), "ignores normal player lines");
assert(!isUnderrunLogLine(""), "ignores empty string");
assert(!isUnderrunLogLine(null), "ignores null");

// ---------------------------------------------------------------------------
section("LogTailer EOF-start and rotation");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "syncroom-log-"));
const logPath = path.join(tmpDir, "owntone.log");

fs.writeFileSync(
  logPath,
  "old line historical Pulseaudio reports buffer underrun\nkeep quiet\n",
  "utf8"
);

const seen = [];
const tailer = new LogTailer(logPath, {
  startAtEof: true,
  onLine: (line) => seen.push(line),
});
const init = tailer.init();
assert(init.ok && !init.missing, "init succeeds on existing file");
assert(init.offset === fs.statSync(logPath).size, "starts at EOF (skips history)");

let poll = tailer.poll();
assert(poll.lines.length === 0 && seen.length === 0, "first poll after EOF yields no lines");

fs.appendFileSync(logPath, "Pulseaudio reports buffer underrun\nbenign info line\n", "utf8");
poll = tailer.poll();
assert(poll.lines.length === 2, "reads two newly appended lines");
assert(seen[0] === "Pulseaudio reports buffer underrun", "callback received underrun line");
assert(seen[1] === "benign info line", "callback received second line");

// Truncation / rotation: rewrite file smaller
fs.writeFileSync(logPath, "rotated: Pulseaudio reports buffer underrun\n", "utf8");
poll = tailer.poll();
assert(poll.truncated === true, "detects truncation/rotation");
assert(
  poll.lines.some((l) => l.includes("Pulseaudio reports buffer underrun")),
  "reads underrun from rotated file"
);

// Missing file tolerance
const missingPath = path.join(tmpDir, "missing.log");
const missingTailer = new LogTailer(missingPath, { startAtEof: true });
const missingInit = missingTailer.init();
assert(missingInit.missing === true, "init tolerates missing file");
const missingPoll = missingTailer.poll();
assert(missingPoll.missing === true && missingPoll.lines.length === 0, "poll tolerates missing file");

// Cleanup
fs.rmSync(tmpDir, { recursive: true, force: true });

// ---------------------------------------------------------------------------
section("createIdleController transitions");
let now = 1_000_000;
const ctrl = createIdleController({ idleSec: 2, now: () => now });

const base = {
  soloistConnected: true,
  spotifyPlaying: true,
  spotifyActive: true,
  owntonePlayingPipe: true,
  owntoneStoppedOrPaused: false,
  queueHasPipe: true,
};

assert(ctrl.tick(base) === null, "no action while Spotify playing");

// Spotify goes idle — not yet long enough
assert(
  ctrl.tick({ ...base, spotifyPlaying: false, spotifyActive: false }) === null,
  "no stop before idle threshold"
);
now += 1000;
assert(
  ctrl.tick({ ...base, spotifyPlaying: false, spotifyActive: false }) === null,
  "still waiting under threshold"
);
now += 1500;
assert(
  ctrl.tick({ ...base, spotifyPlaying: false, spotifyActive: false, owntonePlayingPipe: true }) ===
    "stop",
  "stops OwnTone after idle threshold while playing pipe"
);
assert(ctrl.weAutoStopped === true, "records weAutoStopped");

// Spotify plays again while OwnTone stopped
assert(
  ctrl.tick({
    ...base,
    spotifyPlaying: true,
    owntonePlayingPipe: false,
    owntoneStoppedOrPaused: true,
  }) === "play",
  "auto-plays OwnTone when Spotify resumes after our stop"
);
assert(ctrl.weAutoStopped === false, "clears weAutoStopped after play action");

// Manual pause guard: user paused OwnTone while Spotify still playing
ctrl.weAutoStopped = false;
ctrl.suppressAutoResume = false;
ctrl.tick({ ...base, spotifyPlaying: true, manualOwnTonePause: true });
assert(ctrl.suppressAutoResume === true, "manual pause sets suppressAutoResume");
assert(
  ctrl.tick({
    ...base,
    spotifyPlaying: true,
    owntoneStoppedOrPaused: true,
    owntonePlayingPipe: false,
  }) === null,
  "does not fight user — no auto-play while suppress set"
);

// After Spotify idles, suppress clears; next session can auto-manage again
now += 1;
ctrl.tick({ ...base, spotifyPlaying: false, owntonePlayingPipe: false });
assert(ctrl.suppressAutoResume === false, "idle clears suppressAutoResume");

// Empty queue: no play
ctrl.weAutoStopped = true;
assert(
  ctrl.tick({
    ...base,
    spotifyPlaying: true,
    owntoneStoppedOrPaused: true,
    owntonePlayingPipe: false,
    queueHasPipe: false,
  }) === null,
  "skips auto-play when queue has no pipe item"
);

// Disabled (idleSec=0)
const off = createIdleController({ idleSec: 0, now: () => now });
assert(off.tick({ ...base, spotifyPlaying: false }) === null, "idleSec=0 disables controller");

// active===undefined must not force idle when playing
const ctrl2 = createIdleController({ idleSec: 1, now: () => now });
ctrl2.tick({ ...base, spotifyPlaying: true, spotifyActive: undefined });
now += 2000;
assert(
  ctrl2.tick({
    ...base,
    spotifyPlaying: true,
    spotifyActive: undefined,
    owntonePlayingPipe: true,
  }) === null,
  "undefined spotifyActive does not treat playing session as idle"
);

// ---------------------------------------------------------------------------
section("buildSyncHealthSnapshot");
const snap = buildSyncHealthSnapshot({
  slipDetected: true,
  lastUnderrunAt: 123,
  lastUnderrunReason: "Pulseaudio reports buffer underrun",
  autoPauseIdleSec: 20,
});
assert(snap.slip_detected === true, "snapshot slip_detected");
assert(snap.last_underrun_at === 123, "snapshot last_underrun_at");
assert(snap.auto_pause_idle_sec === 20, "snapshot auto_pause_idle_sec");

// ---------------------------------------------------------------------------
console.log("\n" + passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
