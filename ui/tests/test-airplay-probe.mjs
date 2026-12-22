#!/usr/bin/env node
/**
 * Smoke / unit checks for the AirPlay probe nc fallback.
 * Run: node ui/tests/test-airplay-probe.mjs
 *
 * On hosts without /usr/bin/nc, installs a tiny mock nc via SYNCROOM_NC_BIN.
 */
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), "syncroom-nc-"));
const mockNc = path.join(mockDir, "nc");

// Minimal nc stand-in: supports `nc -w N host port` (stdio relay) and `nc -z -w N host port`.
fs.writeFileSync(
  mockNc,
  `#!/usr/bin/env node
import net from "node:net";

const args = process.argv.slice(2);
let zero = false;
let waitSec = 2;
const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-z") zero = true;
  else if (args[i] === "-w") waitSec = Number(args[++i] || 2);
  else positional.push(args[i]);
}
const host = positional[0];
const port = Number(positional[1]);
if (!host || !Number.isFinite(port)) process.exit(1);

const socket = net.createConnection({ host, port });
const timer = setTimeout(() => {
  socket.destroy();
  process.exit(1);
}, Math.max(1, waitSec) * 1000);

socket.on("error", () => {
  clearTimeout(timer);
  process.exit(1);
});

socket.on("connect", () => {
  if (zero) {
    clearTimeout(timer);
    socket.end();
    process.exit(0);
  }
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
});

socket.on("close", () => {
  clearTimeout(timer);
  process.exit(0);
});
`,
  { mode: 0o755 }
);

process.env.SYNCROOM_NC_BIN = mockNc;

const {
  isLocalNetworkPrivacyError,
  probeAirPlayViaNc,
  probeAirPlayViaNcConnect,
  probeAirPlayReceiver,
  AIRPLAY_RTSP_INFO_REQUEST,
  NC_BIN,
} = await import("../lib/airplay-probe.mjs");

let failed = 0;

function assert(cond, msg) {
  if (!cond) {
    failed += 1;
    console.error("FAIL:", msg);
  } else {
    console.log("ok:", msg);
  }
}

function startFakeRtspServer() {
  return new Promise((resolve, reject) => {
    const server = net.createServer((sock) => {
      let buf = "";
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (buf.includes("\r\n\r\n")) {
          sock.write("RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Length: 0\r\n\r\n");
          sock.end();
        }
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, port });
    });
  });
}

function startEmptyTcpServer() {
  return new Promise((resolve, reject) => {
    const server = net.createServer((sock) => {
      // Accept TCP but never reply (empty RTSP body path).
      sock.on("data", () => {});
      // Close after a short delay so nc -w does not hang the whole suite.
      setTimeout(() => {
        try { sock.end(); } catch {}
      }, 150);
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, port });
    });
  });
}

async function main() {
  assert(typeof AIRPLAY_RTSP_INFO_REQUEST === "string", "RTSP request constant exported");
  assert(AIRPLAY_RTSP_INFO_REQUEST.includes("GET /info RTSP/1.0"), "RTSP request is GET /info");
  assert(NC_BIN === mockNc, "NC_BIN honors SYNCROOM_NC_BIN override");

  assert(isLocalNetworkPrivacyError({ code: "EHOSTUNREACH" }), "EHOSTUNREACH is privacy error");
  assert(isLocalNetworkPrivacyError({ code: "EACCES" }), "EACCES is privacy error");
  assert(isLocalNetworkPrivacyError({ code: "EPERM" }), "EPERM is privacy error");
  assert(!isLocalNetworkPrivacyError({ code: "ECONNREFUSED" }), "ECONNREFUSED is not privacy error");
  assert(!isLocalNetworkPrivacyError({ code: "ETIMEDOUT" }), "ETIMEDOUT is not privacy error");
  assert(!isLocalNetworkPrivacyError(null), "null is not privacy error");

  const rtsp = await startFakeRtspServer();
  try {
    const viaNc = await probeAirPlayViaNc("127.0.0.1", rtsp.port);
    assert(viaNc.ok === true, "nc RTSP probe ok");
    assert(viaNc.status === "ok", "nc RTSP status ok");
    assert(viaNc.detail === "RTSP 200 OK (via nc)", "nc RTSP detail string");
    assert(typeof viaNc.latency_ms === "number", "nc RTSP latency_ms present");

    const directOk = await probeAirPlayReceiver("127.0.0.1", rtsp.port);
    assert(directOk.ok === true, "direct Node RTSP probe ok against fake server");
    assert(directOk.status === "ok", "direct Node status ok");
    assert(!("privacyBlocked" in directOk), "privacyBlocked stripped from public result");

    // Force the Node socket path to fail like macOS Local Network TCC, then
    // confirm probeAirPlayReceiver falls back to nc against the same host:port.
    const origCreateConnection = net.createConnection;
    net.createConnection = function patchedCreateConnection() {
      const sock = new net.Socket();
      process.nextTick(() => {
        const err = new Error("connect EHOSTUNREACH 192.168.1.14:7000");
        err.code = "EHOSTUNREACH";
        sock.emit("error", err);
      });
      return sock;
    };
    try {
      const fallback = await probeAirPlayReceiver("127.0.0.1", rtsp.port);
      assert(fallback.ok === true, "EHOSTUNREACH falls back to nc and reports ok");
      assert(fallback.status === "ok", "EHOSTUNREACH fallback status ok");
      assert(
        fallback.detail === "RTSP 200 OK (via nc)",
        "EHOSTUNREACH fallback detail is clean via-nc string"
      );
      assert(typeof fallback.latency_ms === "number", "EHOSTUNREACH fallback latency_ms");
      assert(!("privacyBlocked" in fallback), "fallback result has no privacyBlocked field");
    } finally {
      net.createConnection = origCreateConnection;
    }
  } finally {
    await new Promise((r) => rtsp.server.close(r));
  }

  const empty = await startEmptyTcpServer();
  try {
    const connectOnly = await probeAirPlayViaNcConnect("127.0.0.1", empty.port);
    assert(connectOnly.ok === true, "nc -z connect ok");
    assert(
      connectOnly.detail === "TCP " + empty.port + " reachable (via nc)",
      "nc -z detail string"
    );

    const emptyBody = await probeAirPlayViaNc("127.0.0.1", empty.port);
    assert(emptyBody.ok === true, "empty RTSP body falls back to nc -z ok");
    assert(
      String(emptyBody.detail).includes("via nc"),
      "empty-body fallback detail mentions via nc"
    );
  } finally {
    await new Promise((r) => empty.server.close(r));
  }

  // Simulate the privacy-blocked path: probeAirPlayDirect is not forced here, but
  // isLocalNetworkPrivacyError + probeAirPlayViaNc cover the fallback contract.
  // Also ensure a refused port does not falsely report ok.
  const refused = await probeAirPlayReceiver("127.0.0.1", 1);
  assert(refused.ok === false, "refused port reports not ok");
  assert(refused.status === "error", "refused port status error");

  const disabled = await probeAirPlayReceiver("", 7000);
  assert(disabled.status === "disabled", "empty host disables probe");

  // Default production path should still resolve to /usr/bin/nc when env is unset.
  const check = spawnSync(
    process.execPath,
    [
      "-e",
      "import('file://" +
        path.resolve("ui/lib/airplay-probe.mjs") +
        "').then((m) => { if (m.NC_BIN !== '/usr/bin/nc') process.exit(2); })",
    ],
    {
      env: { ...process.env, SYNCROOM_NC_BIN: "" },
      encoding: "utf8",
    }
  );
  assert(check.status === 0, "default NC_BIN is /usr/bin/nc without override");

  try {
    fs.rmSync(mockDir, { recursive: true, force: true });
  } catch {}

  if (failed) {
    console.error("\n" + failed + " assertion(s) failed");
    process.exit(1);
  }
  console.log("\nAll airplay probe smoke checks passed");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
