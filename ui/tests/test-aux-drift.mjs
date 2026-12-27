/**
 * Focused tests for the PulseAudio aux latency / drift logger.
 *
 * Run: node ui/tests/test-aux-drift.mjs
 */
import {
  parseSinkInputs,
  selectOwntoneSinkInput,
  isPulseOutputSelected,
  readingFromSinkInput,
  parseStartBufferMs,
  pulseOutputOffsetMs,
  pulseBufferTargetMs,
  createAuxDriftTracker,
  createAuxDriftMonitor,
  round1,
} from "../lib/aux-drift.mjs";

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

// Real PulseAudio 17.0 "pactl list sink-inputs" layout (tab-indented fields).
const OWNTONE_BLOCK = [
  "Sink Input #7",
  "\tDriver: protocol-native.c",
  "\tOwner Module: n/a",
  "\tClient: 42",
  "\tSink: 0",
  "\tSample Specification: s16le 2ch 44100Hz",
  "\tChannel Map: front-left,front-right",
  "\tFormat: pcm, format.sample_format = \"s16le\"  format.rate = \"44100\"  format.channels = \"2\"",
  "\tCorked: no",
  "\tMute: no",
  "\tVolume: front-left: 65536 / 100% / 0.00 dB,   front-right: 65536 / 100% / 0.00 dB",
  "\t        balance 0.00",
  "\tBuffer Latency: 1972013 usec",
  "\tSink Latency: 22150 usec",
  "\tResample method: speex-float-1",
  "\tProperties:",
  "\t\tmedia.name = \"owntone audio\"",
  "\t\tapplication.name = \"owntone\"",
  "\t\tnative-protocol.peer = \"UNIX socket client\"",
  "",
].join("\n");

const OTHER_BLOCK = [
  "Sink Input #9",
  "\tDriver: protocol-native.c",
  "\tOwner Module: n/a",
  "\tClient: 50",
  "\tSink: 0",
  "\tSample Specification: float32le 2ch 48000Hz",
  "\tChannel Map: front-left,front-right",
  "\tCorked: no",
  "\tMute: no",
  "\tBuffer Latency: 20000 usec",
  "\tSink Latency: 10000 usec",
  "\tResample method: copy",
  "\tProperties:",
  "\t\tmedia.name = \"audio stream\"",
  "\t\tapplication.name = \"Some Other App\"",
  "",
].join("\n");

function owntoneWith({ buffer = 1972013, sink = 22150, corked = "no" } = {}) {
  return OWNTONE_BLOCK
    .replace("Buffer Latency: 1972013 usec", "Buffer Latency: " + buffer + " usec")
    .replace("Sink Latency: 22150 usec", "Sink Latency: " + sink + " usec")
    .replace("Corked: no", "Corked: " + corked);
}

// ---------------------------------------------------------------------------
section("parseSinkInputs");
{
  const inputs = parseSinkInputs(OWNTONE_BLOCK);
  assert(inputs.length === 1, "parses one sink-input block");
  const si = inputs[0];
  assert(si.index === 7, "parses sink-input index");
  assert(si.sampleSpec === "s16le 2ch 44100Hz", "parses Sample Specification");
  assert(si.corked === false, "parses Corked: no");
  assert(si.bufferLatencyUsec === 1972013, "parses Buffer Latency in usec");
  assert(si.sinkLatencyUsec === 22150, "parses Sink Latency in usec");
  assert(si.resampleMethod === "speex-float-1", "parses Resample method");
  assert(si.properties["application.name"] === "owntone", "parses application.name property");
  assert(si.properties["media.name"] === "owntone audio", "parses media.name property");
  assert(si.sink === 0, "parses Sink index");

  const two = parseSinkInputs(OTHER_BLOCK + OWNTONE_BLOCK);
  assert(two.length === 2 && two[0].index === 9 && two[1].index === 7, "parses multiple sink-input blocks");

  assert(parseSinkInputs("").length === 0, "empty pactl output gives no sink-inputs");
  assert(parseSinkInputs(null).length === 0, "null pactl output gives no sink-inputs");

  const corked = parseSinkInputs(owntoneWith({ corked: "yes" }));
  assert(corked[0].corked === true, "parses Corked: yes");
}

section("readingFromSinkInput");
{
  const r = readingFromSinkInput(parseSinkInputs(OWNTONE_BLOCK)[0]);
  assert(r.bufferMs === 1972, "bufferMs converts usec to ms (1972.0)");
  assert(r.sinkMs === 22.2, "sinkMs converts usec to ms (22.2)");
  assert(r.totalMs === 1994.2, "totalMs = bufferMs + sinkMs (1994.2)");
  assert(readingFromSinkInput(null) === null, "null sink-input gives null reading");
  assert(round1(-0.04) === 0, "round1 normalises -0");
}

// ---------------------------------------------------------------------------
section("selectOwntoneSinkInput");
{
  const pick = selectOwntoneSinkInput(parseSinkInputs(OTHER_BLOCK + OWNTONE_BLOCK));
  assert(pick.sinkInput?.index === 7 && pick.matchedBy === "name", "picks OwnTone sink-input by application/media name");

  const fd = parseSinkInputs(OWNTONE_BLOCK.replace('application.name = "owntone"', 'application.name = "forked-daapd"').replace('media.name = "owntone audio"', 'media.name = "forked-daapd audio"'));
  assert(selectOwntoneSinkInput(fd).sinkInput?.index === 7, "matches forked-daapd name");

  const unnamed = OTHER_BLOCK.replace('application.name = "Some Other App"', 'application.name = "unknown"');
  const single = selectOwntoneSinkInput(parseSinkInputs(unnamed));
  assert(single.sinkInput?.index === 9 && single.matchedBy === "single-uncorked", "falls back to the single uncorked sink-input");

  const singleCorked = selectOwntoneSinkInput(parseSinkInputs(unnamed.replace("Corked: no", "Corked: yes")));
  assert(singleCorked.sinkInput === null, "does not fall back to a single corked unnamed sink-input");

  const ambiguous = selectOwntoneSinkInput(parseSinkInputs(OTHER_BLOCK + OTHER_BLOCK.replace("#9", "#10")));
  assert(ambiguous.sinkInput === null, "no pick when several unnamed sink-inputs exist");

  assert(selectOwntoneSinkInput([]).sinkInput === null, "no pick when there are no sink-inputs");
}

// ---------------------------------------------------------------------------
section("isPulseOutputSelected");
{
  assert(isPulseOutputSelected([{ name: "Mac mini aux", type: "Pulseaudio", selected: true }]), "detects selected Pulseaudio output");
  assert(isPulseOutputSelected([{ name: "aux", type: "PulseAudio", selected: true }]), "matches PulseAudio case-insensitively");
  assert(!isPulseOutputSelected([{ name: "Mac mini aux", type: "Pulseaudio", selected: false }]), "false when Pulseaudio output is deselected");
  assert(!isPulseOutputSelected([{ name: "LSX II", type: "AirPlay 2", selected: true }]), "false when only AirPlay is selected");
}

// ---------------------------------------------------------------------------
section("target calculation");
{
  assert(parseStartBufferMs(null) === 2250, "missing owntone.conf gives default start_buffer_ms 2250");
  assert(parseStartBufferMs("general {\n\tloglevel = \"info\"\n}\n") === 2250, "absent start_buffer_ms gives default 2250");
  assert(parseStartBufferMs("general {\n#\tstart_buffer_ms = 1000\n}\n") === 2250, "commented start_buffer_ms is ignored");
  assert(parseStartBufferMs("general {\n\tstart_buffer_ms = 2000\n}\n") === 2000, "reads configured start_buffer_ms");
  assert(parseStartBufferMs("audio {\n\tstart_buffer_ms = 1234\n}\n") === 2250, "start_buffer_ms outside general is ignored");

  assert(pulseOutputOffsetMs([{ type: "AirPlay 2", offset_ms: 0 }, { type: "Pulseaudio", offset_ms: -6 }]) === -6, "reads PulseAudio offset_ms from outputs");
  assert(pulseOutputOffsetMs([{ type: "AirPlay 2", offset_ms: 3 }]) === 0, "offset is 0 when there is no PulseAudio output");
  assert(pulseOutputOffsetMs(undefined) === 0, "offset is 0 when outputs are missing");

  assert(pulseBufferTargetMs(2250, -6) === 2244, "buffer target = 2250 - 6 = 2244 (matches the servo)");
  assert(pulseBufferTargetMs(2250, -3000) === 2250, "offset that would make the delay negative is ignored, as in pulse.c");
  assert(pulseBufferTargetMs(null, -6) === null, "invalid start buffer gives null target");
}

const reading = (total, sink = 14.6) => ({
  index: 7,
  bufferMs: round1(total - sink),
  sinkMs: sink,
  totalMs: total,
  corked: false,
  sampleSpec: "s16le 2ch 44100Hz",
  resampleMethod: "speex-float-1",
});

// ---------------------------------------------------------------------------
section("servo target reference");
{
  const t = createAuxDriftTracker({ bufferTargetMs: 2244 });
  let now = 1_000_000;

  // Buffer still refilling after a restart: 2219.4 was the old false baseline.
  let logs = t.observe(reading(2219.4), now);
  assert(logs.length === 0 && t.snapshot().settling === true, "first reading after start is settling and logs nothing");
  assert(t.snapshot().baselineMs === 2258.6, "reference is buffer target + sink latency (2244 + 14.6 = 2258.6): " + t.snapshot().baselineMs);

  now += 10000;
  t.observe(reading(2256.3), now);
  now += 10000;
  logs = t.observe(reading(2253.1), now);
  assert(logs.length === 0 && t.snapshot().drifted === false, "no warning while settling");

  for (const v of [2254.2, 2263.4, 2252.9, 2253.8, 2259.7]) {
    now += 10000;
    logs = t.observe(reading(v), now);
    assert(!logs.some((l) => l.includes("WARN")), "on-target reading " + v + " does not warn");
  }
  assert(t.snapshot().settling === false, "settling ends after the settle period");

  // Old behaviour compared against 2244.0 and warned on readings near 2260.
  now += 10000;
  logs = t.observe(reading(2262.0), now);
  assert(t.snapshot().drifted === false && !logs.some((l) => l.includes("WARN")), "2262.0 ms is on target, not +18 ms of drift");
  assert(Math.abs(t.snapshot().driftMs) < 5, "drift is small near the servo target: " + t.snapshot().driftMs);

  const s = t.snapshot();
  const keys = ["active", "totalMs", "bufferMs", "sinkMs", "baselineMs", "bufferTargetMs", "medianMs", "driftMs", "drifted", "settling", "sampleSpec", "resampleMethod", "updatedAt"];
  assert(keys.every((k) => k in s), "snapshot exposes all auxDrift fields");
}

// ---------------------------------------------------------------------------
section("sink latency changes move the reference too");
{
  const t = createAuxDriftTracker({ bufferTargetMs: 2244, settleMs: 0 });
  let now = 2_000_000;
  for (let i = 0; i < 3; i++) {
    t.observe(reading(2257.4, 13.4), now);
    now += 10000;
  }
  assert(t.snapshot().baselineMs === 2257.4 && t.snapshot().driftMs === 0, "reference follows sink latency 13.4 (2244 + 13.4)");
}

// ---------------------------------------------------------------------------
section("single pactl dips are ignored, sustained drift warns");
{
  const t = createAuxDriftTracker({ bufferTargetMs: 2244, settleMs: 0 });
  let now = 3_000_000;
  for (let i = 0; i < 3; i++) {
    t.observe(reading(2257.0), now);
    now += 10000;
  }
  let logs = t.observe(reading(1998.0), now); // isolated dip seen at 20:14 GMT
  assert(t.snapshot().drifted === false && !logs.some((l) => l.includes("WARN")), "single 1998 ms dip does not warn");
  now += 10000;
  logs = t.observe(reading(2250.4), now);
  assert(t.snapshot().drifted === false, "reading after the dip stays healthy");

  // 19:31 GMT jump: 2321.2, 2289.7, 2271.1
  now += 10000;
  t.observe(reading(2321.2), now);
  now += 10000;
  logs = t.observe(reading(2289.7), now);
  assert(t.snapshot().drifted === true, "sustained jump is detected");
  assert(logs.some((l) => l.startsWith("[AuxDrift] WARN drift=") && l.includes("vs target=")), "WARN compares against the target: " + logs[0]);

  const recoveryLogs = [];
  for (const v of [2271.1, 2256.0, 2255.0]) {
    now += 10000;
    logs = t.observe(reading(v), now);
    recoveryLogs.push(...logs);
  }
  assert(t.snapshot().drifted === false, "back on target after recovery");
  assert(recoveryLogs.filter((l) => l.startsWith("[AuxDrift] recovered")).length === 1, "recovery is logged once: " + recoveryLogs.join(" | "));

  // Sustained low offset (for example a speaker added mid-stream) must warn.
  let warned = false;
  for (let i = 0; i < 4; i++) {
    now += 10000;
    logs = t.observe(reading(2210.0), now);
    if (logs.some((l) => l.startsWith("[AuxDrift] WARN drift=-"))) warned = true;
  }
  assert(warned && t.snapshot().drifted === true, "sustained -48 ms offset warns");
}

// ---------------------------------------------------------------------------
section("threshold");
{
  const t = createAuxDriftTracker({ bufferTargetMs: 2244, settleMs: 0, healthyLogMs: 1e12 });
  let now = 4_000_000;
  for (let i = 0; i < 3; i++) {
    t.observe(reading(2258.6 + 19.9), now);
    now += 10000;
  }
  assert(t.snapshot().drifted === false, "+19.9 ms is not drifted (threshold 20)");
  for (let i = 0; i < 3; i++) {
    t.observe(reading(2258.6 + 20), now);
    now += 10000;
  }
  assert(t.snapshot().drifted === true, "+20.0 ms is drifted (threshold >= 20)");
}

// ---------------------------------------------------------------------------
section("missing and corked sink-inputs");
{
  const t = createAuxDriftTracker({ bufferTargetMs: 2244, settleMs: 0 });
  let now = 5_000_000;
  const ok = reading(2258.6);

  let logs = t.observe(null, now);
  assert(logs.length === 0 && t.snapshot().totalMs === null, "missing sink-input logs nothing");

  now += 10000;
  logs = t.observe({ ...ok, corked: true }, now);
  assert(logs.length === 0 && t.snapshot().driftMs === null, "corked sink-input does not compute drift");

  now += 10000;
  logs = t.observe({ ...ok, totalMs: 0, bufferMs: 0, sinkMs: 0 }, now);
  assert(logs.length === 0 && t.snapshot().driftMs === null, "zero total latency does not compute drift");

  for (let i = 0; i < 3; i++) {
    now += 10000;
    t.observe(ok, now);
  }
  assert(t.snapshot().driftMs === 0, "drift computed after usable readings resume");

  now += 10000;
  logs = t.observe({ ...ok, corked: true, totalMs: 1500 }, now);
  assert(t.snapshot().driftMs === null && t.snapshot().drifted === false, "corked reading reports no drift");
  assert(logs.length === 0, "corked reading logs nothing");
}

// ---------------------------------------------------------------------------
section("reset on stop, deselect and resync");
{
  const mk = () => {
    const t = createAuxDriftTracker({ bufferTargetMs: 2244 });
    for (let i = 0; i < 3; i++) t.observe(reading(2258.6), 1000 + i * 10000);
    return t;
  };
  let t = mk();
  assert(t.snapshot().medianMs === 2258.6, "median established before reset checks");
  t.deactivate("playback not playing", 40000);
  assert(t.snapshot().medianMs === null && t.snapshot().active === false && t.snapshot().driftMs === null, "stop resets state and marks inactive");

  t = mk();
  t.deactivate("aux deselected", 40000);
  assert(t.snapshot().active === false && t.snapshot().medianMs === null, "aux deselect resets state");

  t = mk();
  t.noteResync(100000);
  assert(t.snapshot().medianMs === null && t.snapshot().driftMs === null, "resync clears the median window");
  // Buffer refilling after resync: low readings must not warn during settling.
  let warned = false;
  for (let i = 0; i < 4; i++) {
    const logs = t.observe(reading(2219.0), 100000 + i * 10000);
    if (logs.some((l) => l.includes("WARN"))) warned = true;
  }
  assert(!warned, "refill after resync does not warn during settling");
  const logs = t.observe(reading(2219.0), 100000 + 70000);
  assert(logs.some((l) => l.includes("WARN")), "still off target after settling warns");
}

// ---------------------------------------------------------------------------
section("legacy baseline fallback without a target");
{
  const t = createAuxDriftTracker({ settleMs: 0 });
  let now = 6_000_000;
  t.observe(reading(1994.2, 22.2), now);
  now += 10000;
  t.observe(reading(1994.2, 22.2), now);
  assert(t.snapshot().baselineMs === 1994.2, "without a target the baseline locks from a reading");
}

// ---------------------------------------------------------------------------
section("monitor gating and pactl failures");
{
  const state = {
    owntone: {
      player: { state: "stop" },
      outputs: [
        { name: "Mac mini aux", type: "Pulseaudio", selected: true, offset_ms: -6 },
        { name: "LSX II-0442b6", type: "AirPlay 2", selected: true },
      ],
    },
  };
  let calls = 0;
  let text = OWNTONE_BLOCK;
  const logs = [];
  let clock = 100000;
  const m = createAuxDriftMonitor({
    state,
    log: (...a) => logs.push(a.join(" ")),
    runPactl: async () => {
      calls += 1;
      return text;
    },
    now: () => clock,
    tracker: createAuxDriftTracker({ bufferTargetMs: 2244, settleMs: 0 }),
    getBufferTargetMs: () => pulseBufferTargetMs(2250, pulseOutputOffsetMs(state.owntone.outputs)),
  });

  await m.tick();
  assert(calls === 0 && m.snapshot().active === false, "does not call pactl while OwnTone is stopped");

  state.owntone.player.state = "play";
  state.owntone.outputs[0].selected = false;
  await m.tick();
  assert(calls === 0, "does not call pactl when the PulseAudio output is deselected");

  state.owntone.outputs[0].selected = true;
  // OWNTONE_BLOCK: buffer 1972.013 + sink 22.150 = 1994.163 -> far below target.
  for (let i = 0; i < 3; i++) {
    await m.tick();
    clock += 10000;
  }
  assert(calls === 3, "calls pactl while playing with aux selected");
  assert(m.snapshot().bufferTargetMs === 2244, "monitor uses buffer target 2250 - 6 = 2244");
  assert(m.snapshot().baselineMs === 2266.2, "monitor reference = 2244 + sink 22.2: " + m.snapshot().baselineMs);
  assert(m.snapshot().active === true, "monitor is active while playing");
  assert(logs.some((l) => l.startsWith("[AuxDrift] WARN drift=")), "monitor warns when far from target");

  text = null; // pactl missing or failed
  await m.tick();
  clock += 10000;
  assert(m.snapshot().baselineMs === 2266.2, "pactl failure keeps reference and does not throw");
  assert(logs.some((l) => l.includes("pactl unavailable")), "pactl failure is logged once");

  text = ""; // no sink-inputs
  await m.tick();
  clock += 10000;
  assert(m.snapshot().totalMs === null && m.snapshot().baselineMs === 2266.2, "no sink-inputs: total cleared, reference kept");

  m.noteResync();
  assert(m.snapshot().medianMs === null, "monitor noteResync clears the median window");

  state.owntone.player.state = "pause";
  const before = calls;
  await m.tick();
  assert(calls === before && m.snapshot().active === false, "pause stops polling and marks inactive");

  state.owntone.player.state = "play";
  const throwing = createAuxDriftMonitor({
    state,
    log: () => {},
    runPactl: async () => {
      throw new Error("boom");
    },
  });
  let threw = false;
  try {
    await throwing.tick();
  } catch {
    threw = true;
  }
  assert(!threw, "monitor swallows pactl exceptions");
}

console.log("\n" + passed + " passed, " + failed + " failed");
process.exit(failed ? 1 : 0);

