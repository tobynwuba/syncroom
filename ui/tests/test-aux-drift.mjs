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
section("baseline lock and drift");
{
  const t = createAuxDriftTracker();
  const reading = (total) => ({
    index: 7,
    bufferMs: round1(total - 22.2),
    sinkMs: 22.2,
    totalMs: total,
    corked: false,
    sampleSpec: "s16le 2ch 44100Hz",
    resampleMethod: "speex-float-1",
  });
  let now = 1_000_000;

  let logs = t.observe(reading(1980.0), now);
  assert(logs.length === 0 && t.snapshot().baselineMs === null, "first settled-pending reading does not lock the baseline");
  assert(t.snapshot().active === true, "tracker is active while observing playback");

  now += 10000;
  logs = t.observe(reading(1994.2), now);
  assert(t.snapshot().baselineMs === 1994.2, "baseline locks on the next reading after settling");
  assert(logs.length === 1 && logs[0].startsWith("[AuxDrift] Baseline set: total=1994.2ms"), "logs baseline once: " + logs[0]);
  assert(logs[0].includes("buffer=1972.0ms") && logs[0].includes("sink=22.2ms") && logs[0].includes("spec=s16le 2ch 44100Hz") && logs[0].includes("resample=speex-float-1"), "baseline log includes buffer, sink, spec and resample");
  assert(t.snapshot().driftMs === 0 && t.snapshot().drifted === false, "drift is 0 right after baseline");

  now += 10000;
  logs = t.observe(reading(1998.0), now);
  assert(logs.length === 0, "healthy reading within 60 s is not logged");
  assert(t.snapshot().driftMs === 3.8 && t.snapshot().drifted === false, "small drift stays healthy");

  now += 50000;
  logs = t.observe(reading(1990.0), now);
  assert(logs.length === 1 && logs[0] === "[AuxDrift] total=1990.0ms drift=-4.2ms (buffer=1967.8ms, sink=22.2ms)", "healthy log once every 60 s: " + logs[0]);

  now += 10000;
  logs = t.observe(reading(2009.2), now);
  assert(t.snapshot().driftMs === 15 && t.snapshot().drifted === true, "+15.0 ms is drifted (threshold >= 15)");
  assert(logs.length === 1 && logs[0].startsWith("[AuxDrift] WARN drift=+15.0ms"), "WARN logged immediately at threshold: " + logs[0]);
  assert(logs[0].includes("total=2009.2ms vs baseline=1994.2ms"), "WARN log compares total with baseline");

  now += 10000;
  logs = t.observe(reading(1974.2), now);
  assert(t.snapshot().driftMs === -20 && t.snapshot().drifted === true, "-20.0 ms is drifted");
  assert(logs.length === 1 && logs[0].startsWith("[AuxDrift] WARN drift=-20.0ms"), "WARN logged on every tick while drifted: " + logs[0]);

  now += 10000;
  logs = t.observe(reading(2009.1), now);
  assert(t.snapshot().driftMs === 14.9 && t.snapshot().drifted === false, "+14.9 ms is not drifted");

  const s = t.snapshot();
  const keys = ["active", "totalMs", "bufferMs", "sinkMs", "baselineMs", "driftMs", "drifted", "sampleSpec", "resampleMethod", "updatedAt"];
  assert(keys.every((k) => k in s), "snapshot exposes all auxDrift fields");
}

// ---------------------------------------------------------------------------
section("missing and corked sink-inputs");
{
  const t = createAuxDriftTracker();
  let now = 5_000_000;
  const ok = { index: 7, bufferMs: 1972, sinkMs: 22.2, totalMs: 1994.2, corked: false, sampleSpec: "s16le 2ch 44100Hz", resampleMethod: "speex-float-1" };

  let logs = t.observe(null, now);
  assert(logs.length === 0 && t.snapshot().baselineMs === null && t.snapshot().totalMs === null, "missing sink-input does not lock baseline");

  now += 10000;
  logs = t.observe({ ...ok, corked: true }, now);
  assert(logs.length === 0 && t.snapshot().baselineMs === null, "corked sink-input does not lock baseline");

  now += 10000;
  logs = t.observe({ ...ok, totalMs: 0, bufferMs: 0, sinkMs: 0 }, now);
  assert(logs.length === 0 && t.snapshot().baselineMs === null, "zero total latency does not lock baseline");

  now += 10000;
  t.observe(ok, now); // settle reading
  now += 10000;
  logs = t.observe(ok, now);
  assert(t.snapshot().baselineMs === 1994.2, "baseline locks after usable readings resume");

  now += 10000;
  logs = t.observe({ ...ok, corked: true, totalMs: 1500 }, now);
  assert(t.snapshot().baselineMs === 1994.2 && t.snapshot().driftMs === null && t.snapshot().drifted === false, "corked reading keeps baseline and reports no drift");
  assert(logs.length === 0, "corked reading logs nothing");

  now += 10000;
  t.observe(null, now);
  assert(t.snapshot().baselineMs === 1994.2, "missing sink-input while still playing keeps baseline");
}

// ---------------------------------------------------------------------------
section("reset on stop, deselect and resync");
{
  const mk = () => {
    const t = createAuxDriftTracker();
    const ok = { index: 7, bufferMs: 1972, sinkMs: 22.2, totalMs: 1994.2, corked: false, sampleSpec: "x", resampleMethod: "y" };
    t.observe(ok, 1000);
    t.observe(ok, 11000);
    return t;
  };
  let t = mk();
  assert(t.snapshot().baselineMs === 1994.2, "baseline established before reset checks");
  t.deactivate("playback not playing", 20000);
  assert(t.snapshot().baselineMs === null && t.snapshot().active === false && t.snapshot().driftMs === null, "stop resets baseline and marks inactive");

  t = mk();
  t.deactivate("aux deselected", 20000);
  assert(t.snapshot().baselineMs === null && t.snapshot().active === false, "aux deselect resets baseline");

  t = mk();
  t.noteResync();
  assert(t.snapshot().baselineMs === null && t.snapshot().driftMs === null, "resync clears baseline");
  const ok2 = { index: 7, bufferMs: 1970, sinkMs: 22.2, totalMs: 1992.2, corked: false, sampleSpec: "x", resampleMethod: "y" };
  t.observe(ok2, 30000);
  const logs = t.observe(ok2, 40000);
  assert(t.snapshot().baselineMs === 1992.2 && logs.some((l) => l.includes("Baseline set")), "baseline re-locks after resync once playback settles");
}

// ---------------------------------------------------------------------------
section("monitor gating and pactl failures");
{
  const state = {
    owntone: {
      player: { state: "stop" },
      outputs: [
        { name: "Mac mini aux", type: "Pulseaudio", selected: true },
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
  });

  await m.tick();
  assert(calls === 0 && m.snapshot().active === false, "does not call pactl while OwnTone is stopped");

  state.owntone.player.state = "play";
  state.owntone.outputs[0].selected = false;
  await m.tick();
  assert(calls === 0, "does not call pactl when the PulseAudio output is deselected");

  state.owntone.outputs[0].selected = true;
  await m.tick();
  clock += 10000;
  await m.tick();
  assert(calls === 2, "calls pactl while playing with aux selected");
  assert(m.snapshot().baselineMs === 1994.2 && m.snapshot().active === true, "monitor locks baseline from pactl output");
  assert(logs.some((l) => l.startsWith("[AuxDrift] Baseline set")), "monitor logs baseline");

  text = null; // pactl missing or failed
  clock += 10000;
  await m.tick();
  assert(m.snapshot().baselineMs === 1994.2, "pactl failure keeps baseline and does not throw");
  assert(logs.some((l) => l.includes("pactl unavailable")), "pactl failure is logged once");

  text = ""; // no sink-inputs
  clock += 10000;
  await m.tick();
  assert(m.snapshot().totalMs === null && m.snapshot().baselineMs === 1994.2, "no sink-inputs: total cleared, baseline kept");

  text = owntoneWith({ buffer: 1992013 });
  clock += 10000;
  await m.tick();
  assert(m.snapshot().driftMs === 20 && m.snapshot().drifted === true, "drift computed from later pactl sample (+20 ms)");
  assert(logs.some((l) => l.startsWith("[AuxDrift] WARN drift=+20.0ms")), "monitor logs WARN on drift");

  m.noteResync();
  assert(m.snapshot().baselineMs === null, "monitor noteResync clears baseline");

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

