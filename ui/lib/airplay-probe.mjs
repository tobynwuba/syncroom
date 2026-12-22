import net from "node:net";
import { execFile } from "node:child_process";

export const AIRPLAY_RTSP_INFO_REQUEST =
  "GET /info RTSP/1.0\r\nCSeq: 1\r\nUser-Agent: SyncRoomUI/1.0\r\n\r\n";
// Override with SYNCROOM_NC_BIN only for tests; production uses macOS /usr/bin/nc.
export const NC_BIN = process.env.SYNCROOM_NC_BIN || "/usr/bin/nc";

// macOS Local Network TCC can block Node (e.g. /usr/local/bin/node under launchd)
// from opening LAN sockets with EHOSTUNREACH / EACCES / EPERM, while /usr/bin/nc
// still reaches the same AirPlay receiver. Fall back to nc in that case.
export function isLocalNetworkPrivacyError(err) {
  const code = err && err.code;
  return code === "EHOSTUNREACH" || code === "EACCES" || code === "EPERM";
}

export function probeAirPlayViaNcConnect(host, port) {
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

export function probeAirPlayViaNc(host, port) {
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

export function probeAirPlayDirect(host, port) {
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

/**
 * Probe an AirPlay receiver via Node RTSP GET /info, falling back to nc when
 * macOS Local Network privacy blocks the Node socket.
 * @param {string} [host=""] Empty host disables the probe.
 * @param {number} [port=7000]
 */
export async function probeAirPlayReceiver(host = "", port = 7000) {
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
