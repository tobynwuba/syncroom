/**
 * Tests for the speaker busy / prevent-playback suspend cleanup:
 * - busy-suspend log line detection
 * - stop decision with cooldown and in-flight guard
 * - log tailer wiring stops the OwnTone pipe session once per busy event
 *
 * Run: node ui/tests/test-busy-suspend.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createOwntoneClient,
  isSpeakerBusySuspendLine,
  shouldStopAfterBusySuspend,
} from "../lib/owntone.mjs";
import { createIdleController } from "../lib/sync-health.mjs";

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log("\nisSpeakerBusySuspendLine");
assert(
  isSpeakerBusySuspendLine(
    "[2026-12-25 11:28:22] [ INFO] [   player (5920)]   player: Suspending playback, speaker (id=145234671714998) set 'busy' or 'prevent-playback' flag"
  ),
  "matches the 25 Dec KEF busy-suspend line"
);
assert(
  isSpeakerBusySuspendLine(
    "[2026-12-22 23:44:21] [ INFO] [   player (2464)]   player: Suspending playback, speaker (id=145234671714998) set 'busy' or 'prevent-playback' flag"
  ),
  "matches the 22 Dec busy-suspend line"
);
assert(
  !isSpeakerBusySuspendLine(
    "[2026-12-23 12:05:39] [  LOG] [   player (1280)]   player: Source is not providing sufficient data, temporarily suspending playback (deficit=265404/264600 bytes)"
  ),
  "does not match a source-deficit suspend line"
);
assert(!isSpeakerBusySuspendLine(""), "ignores empty line");
assert(!isSpeakerBusySuspendLine(null), "ignores non-string");

console.log("\nshouldStopAfterBusySuspend");
assert(shouldStopAfterBusySuspend({ now: 1000 }), "stops on first busy-suspend");
assert(
  !shouldStopAfterBusySuspend({ now: 5000, lastStopAt: 1000 }),
  "does not stop again inside the cooldown"
);
assert(
  shouldStopAfterBusySuspend({ now: 20000, lastStopAt: 1000 }),
  "stops again after the cooldown"
);
assert(
  !shouldStopAfterBusySuspend({ now: 20000, inFlight: true }),
  "does not stop while a stop is in flight"
);

console.log("\nlog tailer stops the pipe session on busy-suspend");
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "syncroom-busy-"));
  const logPath = path.join(dir, "owntone.log");
  fs.writeFileSync(logPath, "old line before start\n");

  const calls = [];
  const server = await import("node:http").then(({ createServer }) =>
    createServer((req, res) => {
      calls.push(req.method + " " + req.url);
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/player") {
        res.end(JSON.stringify({ state: "pause", item_id: 1 }));
      } else if (req.url === "/api/outputs") {
        res.end(JSON.stringify({ outputs: [] }));
      } else if (req.url === "/api/queue") {
        res.end(JSON.stringify({ items: [{ id: 1, data_kind: "pipe", title: "spotify.pipe" }] }));
      } else {
        res.end("{}");
      }
    })
  );
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  const logs = [];
  const state = {
    owntone: { queue: [], player: null },
    spotify: { connected: true, playing: true },
    syncHealth: {},
    pipeline: {},
  };
  const idleController = createIdleController({ idleSec: 20 });
  const client = createOwntoneClient({
    baseUrl: "http://127.0.0.1:" + port,
    state,
    log: (...a) => logs.push(a.join(" ")),
    broadcastState: () => {},
    idleController,
    autoPauseIdleSec: 20,
    owntoneLogPath: logPath,
    getResyncInFlight: () => false,
    setResyncInFlight: () => {},
    notePlayerStateTransition: () => {},
    clearSlipDetected: () => {},
    buildUnifiedState: () => ({}),
  });
  client.logTailer.init();

  const busy =
    "[2026-12-25 11:28:22] [ INFO] [   player (5920)]   player: Suspending playback, speaker (id=145234671714998) set 'busy' or 'prevent-playback' flag\n";
  fs.appendFileSync(logPath, busy);
  client.pollOwntoneLog();
  await sleep(300);
  const stops = () => calls.filter((c) => c === "PUT /api/player/stop").length;
  assert(stops() === 1, "busy-suspend line triggers one PUT /api/player/stop");
  assert(
    logs.some((l) => l.includes("[BusySuspend]") && l.includes("stopping OwnTone pipe session")),
    "logs why the pipe session was stopped"
  );
  assert(!idleController.actionInFlight, "idle controller action flag is released after the stop");

  fs.appendFileSync(logPath, busy);
  client.pollOwntoneLog();
  await sleep(300);
  assert(stops() === 1, "repeat busy-suspend inside cooldown does not stop again");

  fs.appendFileSync(
    logPath,
    "[2026-12-25 11:30:00] [  LOG] [   player (5920)]   player: Source is not providing sufficient data, temporarily suspending playback (deficit=266364/264600 bytes)\n"
  );
  client.pollOwntoneLog();
  await sleep(300);
  assert(stops() === 1, "deficit suspend line does not trigger a stop");

  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log("\n" + passed + " passed, " + failed + " failed");
process.exit(failed ? 1 : 0);
