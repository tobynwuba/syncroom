import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { fetchAllowedArtwork } from "./artwork-proxy.mjs";
import { probeAirPlayReceiver } from "./airplay-probe.mjs";
import { resolvePresets } from "./unified-state.mjs";

const ASSET_VERSION_FILES = ["styles.css", "album-art.js", "app.js"];
const ASSET_URL_RE = /(\/(?:styles\.css|album-art\.js|app\.js))(?=["'\s>])/g;
const APP_IMPORT_ALBUM_ART_RE = /(from\s*["'])(\.\/album-art\.js)(["'])/g;

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1024 * 256) {
        req.destroy();
        reject(new Error("Payload too large"));
      }
    });
    req.on("end", () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { resolve({}); }
    });
    req.on("error", reject);
  });
}

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

/**
 * Short content hash of the main UI assets so a git pull / file edit
 * changes the token without requiring a server restart.
 */
export function computeAssetVersion(publicDir) {
  const hash = crypto.createHash("sha256");
  for (const name of ASSET_VERSION_FILES) {
    try {
      hash.update(fs.readFileSync(path.join(publicDir, name)));
    } catch {
      hash.update(name);
    }
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 8);
}

/** Rewrite absolute asset URLs in HTML to include ?v=<token>. */
export function applyAssetCacheBust(html, version) {
  const token = String(version || "").trim();
  if (!token) return html;
  return String(html).replace(ASSET_URL_RE, `$1?v=${token}`);
}

/** Rewrite the album-art ES module import inside app.js to the same ?v= token. */
export function applyAppJsCacheBust(jsSource, version) {
  const token = String(version || "").trim();
  if (!token) return jsSource;
  return String(jsSource).replace(APP_IMPORT_ALBUM_ART_RE, `$1$2?v=${token}$3`);
}

function resolvePublicPath(pathname, publicDir) {
  let rel = pathname === "/" ? "/index.html" : pathname;
  rel = path.normalize(rel).replace(/^(\.\.[/\\])+/, "");
  const fullPath = path.join(publicDir, rel);
  if (!fullPath.startsWith(publicDir)) return null;
  return { rel, fullPath };
}

function serveStatic(res, pathname, publicDir) {
  // pathname comes from URL.pathname, so ?v= query strings are already stripped.
  const resolved = resolvePublicPath(pathname, publicDir);
  if (!resolved) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  const { rel, fullPath } = resolved;
  const isIndex = rel === "/index.html" || rel.endsWith(`${path.sep}index.html`);
  const isAppJs = rel === "/app.js" || rel.endsWith(`${path.sep}app.js`);

  fs.readFile(fullPath, (err, content) => {
    if (err) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    const ext = path.extname(fullPath);
    let body = content;
    let cacheControl = "no-cache";

    if (isIndex || isAppJs) {
      const version = computeAssetVersion(publicDir);
      const text = content.toString("utf8");
      body = Buffer.from(
        isIndex ? applyAssetCacheBust(text, version) : applyAppJsCacheBust(text, version),
        "utf8"
      );
      if (isIndex) cacheControl = "no-store";
    }

    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      // index.html: never cache so clients always get fresh ?v= asset URLs.
      // other static files: revalidate so a pull is picked up after HTML refresh.
      "Cache-Control": cacheControl,
    });
    res.end(body);
  });
}

function pgrepCheck(pattern) {
  return new Promise((resolve) => {
    execFile("/usr/bin/pgrep", ["-f", pattern], { timeout: 2000 }, (err, stdout) => {
      if (err || !stdout.trim()) {
        resolve({ running: false, pids: [] });
        return;
      }
      const pids = stdout
        .trim()
        .split(/\s+/)
        .map((s) => Number(s))
        .filter((n) => Number.isFinite(n) && n !== process.pid);
      resolve({ running: pids.length > 0, pids });
    });
  });
}

/**
 * Create the SyncRoom HTTP server (API routes, SSE, artwork proxy, static files).
 */
export function createHttpServer({
  publicDir,
  state,
  sseClients,
  log,
  buildUnifiedState,
  owntone,
  soloist,
  karaoke = null,
  config: {
    OWNTONE_BASE,
    OWNTONE_LAUNCHD_LABEL,
    PRESET_CONFIG,
    SOLOIST_WS_HOST,
    SOLOIST_WS_PORT,
    AIRPLAY_PROBE_HOST,
    AIRPLAY_PROBE_PORT,
    AIRPLAY_PROBE_LABEL,
  },
}) {
  async function getHealthReport() {
    const [owntoneProc, pulseProc, soloistProc, bhCapProc, bhBridgeProc, airplayProbe] =
      await Promise.all([
        pgrepCheck("/audio/owntone/sbin/owntone"),
        pgrepCheck("pulseaudio"),
        pgrepCheck("/audio/soloist/bin/soloist --device-name"),
        pgrepCheck("blackhole-capture"),
        pgrepCheck("blackhole-to-pipe.py"),
        probeAirPlayReceiver(AIRPLAY_PROBE_HOST, AIRPLAY_PROBE_PORT),
      ]);

    return {
      timestamp: Date.now(),
      daemons: {
        owntone: {
          ...owntoneProc,
          api_ok: state.owntone.connected,
          ws_ok: state.owntone.wsConnected,
        },
        pulseaudio: pulseProc,
        soloist: {
          ...soloistProc,
          ws_ok: state.spotify.connected,
          ws_target: SOLOIST_WS_HOST + ":" + SOLOIST_WS_PORT,
        },
        blackhole_capture: bhCapProc,
        blackhole_bridge: bhBridgeProc,
      },
      airplay_probe: {
        label: AIRPLAY_PROBE_LABEL,
        host: AIRPLAY_PROBE_HOST,
        port: AIRPLAY_PROBE_PORT,
        ...airplayProbe,
      },
      pipeline: state.pipeline,
      sync_health: owntone.syncHealthPayload(),
    };
  }

  async function applyPreset(name) {
    if (!PRESET_CONFIG[name]) return { ok: false, status: 404, error: "Unknown preset: " + name };
    await owntone.refreshOwnTone(false);
    const preset = resolvePresets(state.owntone.outputs, PRESET_CONFIG)[name];
    if (!preset.outputs.length) {
      return { ok: false, status: 409, error: "None of the outputs in preset " + name + " are known to OwnTone" };
    }
    const res = await owntone.owntoneFetch("/api/outputs/set", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ outputs: preset.outputs }),
    });
    if (!res.ok) {
      const targetSet = new Set(preset.outputs);
      await Promise.all(
        state.owntone.outputs.map((o) =>
          owntone.owntoneFetch("/api/outputs/" + encodeURIComponent(o.id), {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ selected: targetSet.has(String(o.id)) }),
          })
        )
      );
    }
    await owntone.refreshOwnTone(false);
    return { ok: true, status: 200, preset: name, state: buildUnifiedState() };
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://" + (req.headers.host || "localhost"));
    const pathname = url.pathname;
    const method = req.method;

    try {
      if (method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write("retry: 2000\n");
        res.write("event: state\ndata: " + JSON.stringify(buildUnifiedState()) + "\n\n");
        sseClients.add(res);
        const keepAlive = setInterval(() => {
          try { res.write(": ping\n\n"); } catch {}
        }, 20000);
        req.on("close", () => {
          clearInterval(keepAlive);
          sseClients.delete(res);
        });
        return;
      }

      if (method === "GET" && pathname === "/api/state") {
        if (!state.owntone.lastUpdated) await owntone.refreshOwnTone(true);
        return sendJSON(res, 200, buildUnifiedState());
      }

      if (method === "GET" && pathname === "/api/health") {
        const report = await getHealthReport();
        return sendJSON(res, 200, report);
      }

      if (method === "POST" && pathname === "/api/resync") {
        const result = await owntone.resyncOwnTone();
        return sendJSON(res, result.status || (result.ok ? 200 : 500), result);
      }

      if (method === "GET" && pathname === "/api/karaoke") {
        const snap = karaoke ? karaoke.snapshot() : {
          enabled: false,
          vocal_level: 100,
          mode: "umx",
          status: "unavailable",
          available: false,
          error: "Karaoke controller not configured",
          hint: "Karaoke controller not configured",
          modes: [],
        };
        return sendJSON(res, 200, snap);
      }

      if (method === "POST" && pathname === "/api/karaoke") {
        if (!karaoke) {
          return sendJSON(res, 503, {
            ok: false,
            error: "Karaoke controller not configured",
          });
        }
        const body = await readBody(req);
        const patch = {};
        if (typeof body.enabled === "boolean") patch.enabled = body.enabled;
        if (body.vocal_level !== undefined) patch.vocal_level = body.vocal_level;
        if (body.mode !== undefined) patch.mode = body.mode;
        if (
          patch.enabled === undefined &&
          patch.vocal_level === undefined &&
          patch.mode === undefined
        ) {
          return sendJSON(res, 400, {
            ok: false,
            error: "Provide enabled, vocal_level, and/or mode",
          });
        }
        const result = karaoke.apply(patch);
        return sendJSON(res, result.status || (result.ok ? 200 : 500), {
          ...result,
          state: buildUnifiedState(),
        });
      }

      if (method === "POST" && pathname === "/api/actions/restart-owntone") {
        const uid = process.getuid();
        const target = "gui/" + uid + "/" + OWNTONE_LAUNCHD_LABEL;
        return execFile(
          "/bin/launchctl",
          ["kickstart", "-k", target],
          { timeout: 10000 },
          (err, stdout, stderr) => {
            if (err) {
              log("[Action] restart-owntone failed:", err.message, stderr);
              return sendJSON(res, 500, {
                ok: false,
                error: err.message,
                stderr: stderr.trim(),
              });
            }
            log("[Action] restart-owntone succeeded:", target);
            setTimeout(() => owntone.refreshOwnTone(true), 1500);
            return sendJSON(res, 200, { ok: true, target, stdout: stdout.trim() });
          }
        );
      }

      const presetMatch = pathname.match(/^\/api\/presets\/([a-z0-9-]+)$/);
      if (method === "POST" && presetMatch) {
        const result = await applyPreset(presetMatch[1]);
        return sendJSON(res, result.status, result);
      }

      const offsetMatch = pathname.match(/^\/api\/outputs\/([^/]+)\/offset$/);
      if (method === "PUT" && offsetMatch) {
        const body = await readBody(req);
        const offset_ms = Math.round(Number(body.offset_ms));
        if (!Number.isFinite(offset_ms) || offset_ms < -2000 || offset_ms > 2000) {
          return sendJSON(res, 400, { ok: false, error: "offset_ms must be between -2000 and 2000" });
        }
        const r = await owntone.owntoneFetch("/api/outputs/" + encodeURIComponent(offsetMatch[1]), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ offset_ms }),
        });
        await owntone.refreshOwnTone(false);
        return sendJSON(res, r.ok ? 200 : r.status, {
          ok: r.ok,
          id: offsetMatch[1],
          offset_ms,
          state: buildUnifiedState(),
        });
      }

      if (method === "GET" && pathname === "/api/outputs") {
        const r = await owntone.owntoneFetch("/api/outputs");
        return sendJSON(res, r.status, r.json || { outputs: [] });
      }
      const outputMatch = pathname.match(/^\/api\/outputs\/([^/]+)$/);
      if (method === "PUT" && outputMatch) {
        const body = await readBody(req);
        const allowed = {};
        if (typeof body.selected === "boolean") allowed.selected = body.selected;
        if (typeof body.volume === "number") {
          allowed.volume = Math.max(0, Math.min(100, Math.round(body.volume)));
        }
        if (typeof body.offset_ms === "number") {
          allowed.offset_ms = Math.max(-2000, Math.min(2000, Math.round(body.offset_ms)));
        }
        const r = await owntone.owntoneFetch("/api/outputs/" + encodeURIComponent(outputMatch[1]), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(allowed),
        });
        await owntone.refreshOwnTone(false);
        return sendJSON(res, r.ok ? 200 : r.status, { ok: r.ok, state: buildUnifiedState() });
      }

      if (method === "GET" && pathname === "/api/player") {
        const r = await owntone.owntoneFetch("/api/player");
        return sendJSON(res, r.status, r.json || {});
      }
      if (method === "GET" && pathname === "/api/queue") {
        const r = await owntone.owntoneFetch("/api/queue");
        return sendJSON(res, r.status, r.json || {});
      }
      if (method === "PUT" && pathname === "/api/player/volume") {
        const body = await readBody(req);
        const vol = Math.max(0, Math.min(100, Math.round(Number(body.volume ?? url.searchParams.get("volume")))));
        const r = await owntone.owntoneFetch("/api/player/volume?volume=" + vol, { method: "PUT" });
        await owntone.refreshOwnTone(false);
        return sendJSON(res, r.ok ? 200 : r.status, { ok: r.ok, volume: vol, state: buildUnifiedState() });
      }
      if (method === "PUT" && /^\/api\/player\/(play|pause|stop|next|previous)$/.test(pathname)) {
        const r = await owntone.owntoneFetch(pathname, { method: "PUT" });
        await owntone.refreshOwnTone(false);
        return sendJSON(res, r.ok ? 200 : r.status, { ok: r.ok, state: buildUnifiedState() });
      }

      const transportMatch = pathname.match(/^\/api\/transport\/(play|pause|toggle|next|prev|seek|volume)$/);
      if (method === "POST" && transportMatch) {
        const action = transportMatch[1];
        const body = await readBody(req);
        const unified = buildUnifiedState();
        const useSpotify = state.spotify.connected && unified.nowPlaying.source !== "owntone";

        if (useSpotify) {
          if (action === "toggle") {
            soloist.sendSoloistCommand(state.spotify.playing ? "pause" : "play");
          } else if (action === "seek") {
            soloist.sendSoloistCommand("seek", { position_ms: Math.max(0, Math.round(Number(body.position_ms || 0))) });
          } else if (action === "volume") {
            soloist.sendSoloistCommand("set_volume", { volume: Math.max(0, Math.min(100, Math.round(Number(body.volume || 0)))) });
          } else if (action === "next") {
            soloist.sendSoloistCommand("skip_next");
          } else if (action === "prev") {
            soloist.sendSoloistCommand("skip_prev");
          } else {
            soloist.sendSoloistCommand(action);
          }
          return sendJSON(res, 200, { ok: true, routedTo: "soloist", action });
        } else {
          let ep = null;
          if (action === "play") ep = "/api/player/play";
          else if (action === "pause") ep = "/api/player/pause";
          else if (action === "toggle") {
            ep = state.owntone.player?.state === "play" ? "/api/player/pause" : "/api/player/play";
          } else if (action === "next") ep = "/api/player/next";
          else if (action === "prev") ep = "/api/player/previous";
          else if (action === "seek") {
            ep = "/api/player/seek?position_ms=" + Math.max(0, Math.round(Number(body.position_ms || 0)));
          } else if (action === "volume") {
            ep = "/api/player/volume?volume=" + Math.max(0, Math.min(100, Math.round(Number(body.volume || 0))));
          }
          if (ep) {
            const r = await owntone.owntoneFetch(ep, { method: "PUT" });
            await owntone.refreshOwnTone(false);
            return sendJSON(res, r.ok ? 200 : r.status, {
              ok: r.ok,
              routedTo: "owntone",
              action,
              state: buildUnifiedState(),
            });
          }
        }
      }

      if (method === "GET" && pathname === "/api/artwork") {
        const externalUrl = url.searchParams.get("url");
        if (externalUrl) {
          const result = await fetchAllowedArtwork(externalUrl);
          if (!result.ok) {
            res.writeHead(result.status);
            res.end(result.error || "Artwork proxy failed");
            return;
          }
          res.writeHead(200, {
            "Content-Type": result.contentType,
            "Cache-Control": "public, max-age=86400, immutable",
          });
          res.end(result.body);
          return;
        }

        const artPath = url.searchParams.get("path") || "";
        const clean = artPath.replace(/^\.\//, "/");
        if (!clean.startsWith("/artwork/")) {
          res.writeHead(400);
          res.end("Invalid artwork path");
          return;
        }
        const upstream = await fetch(OWNTONE_BASE + clean);
        if (!upstream.ok) {
          res.writeHead(upstream.status);
          res.end();
          return;
        }
        const buf = Buffer.from(await upstream.arrayBuffer());
        res.writeHead(200, {
          "Content-Type": upstream.headers.get("content-type") || "image/jpeg",
          "Cache-Control": "public, max-age=300",
        });
        res.end(buf);
        return;
      }

      if (method === "GET" || method === "HEAD") {
        return serveStatic(res, pathname, publicDir);
      }

      sendJSON(res, 404, { error: "Not Found" });
    } catch (err) {
      log("[HTTP Error]", method, pathname, err.message);
      sendJSON(res, 500, { error: err.message });
    }
  });
}
