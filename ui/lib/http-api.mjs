import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { fetchAllowedArtwork } from "./artwork-proxy.mjs";
import { probeAirPlayReceiver } from "./airplay-probe.mjs";
import { filterVisibleOutputs, resolvePresets } from "./unified-state.mjs";
import { slugifyPresetId, validatePresetInput, validateDeviceName } from "./config.mjs";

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
  rel = path.normalize(rel).replace(/^(\.\.\/\\)+/, "").replace(/^(\.\.\/+)+/, "");
  const fullPath = path.join(publicDir, rel);
  if (!fullPath.startsWith(publicDir)) return null;
  return { rel, fullPath };
}

function serveStatic(res, pathname, publicDir) {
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
 * Read the last few KB of a log file (best-effort) so we can explain why
 * OwnTone rejected a speaker action instead of returning a bare HTTP 400.
 */
export function readRecentLogTail(logPath, maxBytes = 4096) {
  if (!logPath) return "";
  try {
    const stat = fs.statSync(logPath);
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(logPath, "r");
    try {
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

/**
 * Turn an OwnTone output error (typically HTTP 400 with empty body) into a
 * clear, actionable message + error code for the UI.
 */
export function diagnoseOutputFailure({ output = null, logTail = "", action = "select", status = 400 } = {}) {
  const name = output?.name || "This speaker";
  const lines = String(logTail || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-25);
  const recent = lines.join("\n");

  if (action === "pin") {
    return {
      code: "pin_failed",
      error: "AirPlay pairing failed for " + name + ". Check the PIN shown on that device and try again.",
    };
  }

  if (output?.needs_auth_key || output?.requires_auth) {
    return {
      code: "needs_pairing",
      error: name + " requires AirPlay pairing. Enter the PIN shown on that device to pair.",
    };
  }

  if (output?.has_password) {
    return {
      code: "password_required",
      error: name + " requires an AirPlay password. Add its password in owntone.conf.",
    };
  }

  if (/requires?\s+(?:pin|auth|verification)|pair[-_ ]?(?:setup|verify)|verification failed|401|403\s+forbidden/i.test(recent)) {
    return {
      code: "needs_pairing",
      error: name + " requires AirPlay verification or pairing. Enter the PIN shown on that device, or allow Everyone in its AirPlay Receiver settings.",
    };
  }

  if (/Operation not permitted|EPERM|No route to host|EHOSTUNREACH|Network is unreachable/i.test(recent)) {
    return {
      code: "local_network",
      error:
        "OwnTone could not reach " +
        name +
        " on the local network. Allow owntone in System Settings > Privacy & Security > Local Network, then try again.",
    };
  }

  if (/busy|prevent-playback/i.test(recent)) {
    return {
      code: "busy",
      error: name + " is currently busy or in use by another source.",
    };
  }

  if (/Connection refused|timed out|ETIMEDOUT|ECONNREFUSED|Could not connect/i.test(recent)) {
    return {
      code: "unreachable",
      error: "Could not connect to " + name + ". Check that it is powered on and on the same network.",
    };
  }

  if (action === "select") {
    return {
      code: "enable_failed",
      error: "OwnTone could not activate " + name + " (HTTP " + status + "). It may require AirPlay pairing or Local Network permission.",
    };
  }

  return {
    code: "output_error",
    error: "OwnTone rejected the change for " + name + " (HTTP " + status + ").",
  };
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
  getPresetConfig = null,
  savePresets = null,
  saveDeviceName = null,
  broadcastState = null,
  config: {
    OWNTONE_BASE,
    OWNTONE_LAUNCHD_LABEL,
    SOLOIST_LAUNCHD_LABEL = "",
    OWNTONE_LOG_PATH = "",
    PRESET_CONFIG,
    HIDE_SELF_AIRPLAY = true,
    LOCAL_MAC_NAMES = [],
    SOLOIST_WS_HOST,
    SOLOIST_WS_PORT,
    AIRPLAY_PROBE_HOST,
    AIRPLAY_PROBE_PORT,
    AIRPLAY_PROBE_LABEL,
  },
}) {
  function currentPresets() {
    return typeof getPresetConfig === "function" ? getPresetConfig() : PRESET_CONFIG;
  }

  function visibleOutputs() {
    return filterVisibleOutputs(state.owntone.outputs, {
      hideSelfAirPlay: HIDE_SELF_AIRPLAY,
      localMacNames: LOCAL_MAC_NAMES,
    });
  }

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
    const presets = currentPresets();
    if (!presets[name]) return { ok: false, status: 404, error: "Unknown preset: " + name };
    await owntone.refreshOwnTone(false);
    const outputs = visibleOutputs();
    const preset = resolvePresets(outputs, presets)[name];
    if (!preset || !preset.outputs.length) {
      return {
        ok: false,
        status: 409,
        error: "None of the speakers in preset \"" + presets[name].label + "\" are currently available in OwnTone.",
      };
    }
    const res = await owntone.owntoneFetch("/api/outputs/set", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ outputs: preset.outputs }),
    });
    const targetSet = new Set(preset.outputs.map(String));
    const label = presets[name].label;
    if (!res.ok) {
      // Fall back to switching each output individually, then check the result
      // instead of assuming it worked.
      const results = await Promise.all(
        outputs.map(async (o) => {
          const want = targetSet.has(String(o.id));
          if (Boolean(o.selected) === want) return { output: o, ok: true, skipped: true };
          try {
            const one = await owntone.owntoneFetch("/api/outputs/" + encodeURIComponent(o.id), {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ selected: want }),
            });
            return { output: o, ok: Boolean(one.ok), status: one.status, want };
          } catch (err) {
            return { output: o, ok: false, status: 0, want, error: err.message };
          }
        })
      );
      await owntone.refreshOwnTone(false);
      const after = new Map(visibleOutputs().map((o) => [String(o.id), o]));
      const failed = [];
      for (const r of results) {
        const id = String(r.output.id);
        const want = targetSet.has(id);
        const now = after.get(id);
        const selectedNow = now ? Boolean(now.selected) : Boolean(r.output.selected);
        if (!r.ok || selectedNow !== want) {
          failed.push({ id, name: r.output.name, output: now || r.output, status: r.status || res.status, want });
        }
      }
      // Target speakers that are no longer reported cannot have been enabled.
      for (const id of targetSet) {
        if (!after.has(id) && !failed.some((f) => f.id === id)) {
          failed.push({ id, name: id, output: null, status: res.status, want: true });
        }
      }
      if (failed.length) {
        const logTail = readRecentLogTail(OWNTONE_LOG_PATH);
        const first = failed.find((f) => f.want) || failed[0];
        const diag = diagnoseOutputFailure({
          output: first.output || { name: first.name },
          logTail,
          action: first.want ? "select" : "update",
          status: first.status,
        });
        const names = failed.map((f) => f.name).join(", ");
        log("[Preset] Failed", name, "outputs:", names);
        return {
          ok: false,
          status: 502,
          preset: name,
          code: diag.code,
          error: "Could not apply preset \"" + label + "\" for: " + names + ". " + diag.error,
          failed_outputs: failed.map((f) => ({ id: f.id, name: f.name })),
          state: buildUnifiedState(),
        };
      }
      return { ok: true, status: 200, preset: name, state: buildUnifiedState() };
    }
    await owntone.refreshOwnTone(false);
    const afterSet = visibleOutputs();
    const missing = afterSet.filter((o) => targetSet.has(String(o.id)) && !o.selected);
    if (missing.length) {
      const names = missing.map((o) => o.name).join(", ");
      const diag = diagnoseOutputFailure({
        output: missing[0],
        logTail: readRecentLogTail(OWNTONE_LOG_PATH),
        action: "select",
        status: res.status,
      });
      return {
        ok: false,
        status: 502,
        preset: name,
        code: diag.code,
        error: "Could not apply preset \"" + label + "\" for: " + names + ". " + diag.error,
        failed_outputs: missing.map((o) => ({ id: String(o.id), name: o.name })),
        state: buildUnifiedState(),
      };
    }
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


      if (method === "PUT" && pathname === "/api/settings/device-name") {
        if (typeof saveDeviceName !== "function") {
          return sendJSON(res, 501, { ok: false, error: "Changing the Spotify device name is not enabled" });
        }
        const body = await readBody(req);
        const checked = validateDeviceName(body.device_name);
        if (!checked.ok) {
          return sendJSON(res, 400, { ok: false, error: checked.error });
        }
        const saved = saveDeviceName(checked.deviceName);
        if (typeof broadcastState === "function") broadcastState();

        // Restart Soloist LaunchAgent if present so Spotify Connect advertises
        // the new name immediately while keeping existing pairing data.
        const restartTarget = SOLOIST_LAUNCHD_LABEL
          ? "gui/" + process.getuid() + "/" + SOLOIST_LAUNCHD_LABEL
          : null;
        if (!restartTarget || process.platform !== "darwin") {
          return sendJSON(res, 200, {
            ok: true,
            device_name: checked.deviceName,
            script_updated: Boolean(saved?.scriptUpdated),
            soloist_restarted: false,
            state: buildUnifiedState(),
          });
        }
        return execFile(
          "/bin/launchctl",
          ["kickstart", "-k", restartTarget],
          { timeout: 10000 },
          (err, stdout, stderr) => {
            if (err) {
              log("[Settings] Saved device name, but Soloist restart failed:", err.message, stderr);
              return sendJSON(res, 200, {
                ok: true,
                device_name: checked.deviceName,
                script_updated: Boolean(saved?.scriptUpdated),
                soloist_restarted: false,
                warning: "Saved name, but Soloist was not running to restart automatically.",
                state: buildUnifiedState(),
              });
            }
            log("[Settings] Updated Spotify Connect device name to:", checked.deviceName);
            return sendJSON(res, 200, {
              ok: true,
              device_name: checked.deviceName,
              script_updated: Boolean(saved?.scriptUpdated),
              soloist_restarted: true,
              state: buildUnifiedState(),
            });
          }
        );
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

      // Preset CRUD: create, update, delete, apply
      if (method === "POST" && pathname === "/api/presets") {
        if (typeof savePresets !== "function") {
          return sendJSON(res, 501, { ok: false, error: "Saving presets is not enabled" });
        }
        const body = await readBody(req);
        const checked = validatePresetInput(body);
        if (!checked.ok) return sendJSON(res, 400, { ok: false, error: checked.error });
        const presets = { ...currentPresets() };
        const id = slugifyPresetId(checked.preset.label, presets);
        presets[id] = checked.preset;
        savePresets(presets);
        if (typeof broadcastState === "function") broadcastState();
        return sendJSON(res, 201, { ok: true, id, preset: checked.preset, state: buildUnifiedState() });
      }

      const presetMatch = pathname.match(/^\/api\/presets\/([a-z0-9-]+)$/);
      if (presetMatch) {
        const presetId = presetMatch[1];
        if (method === "POST") {
          const result = await applyPreset(presetId);
          return sendJSON(res, result.status, result);
        }
        if (method === "PUT") {
          if (typeof savePresets !== "function") {
            return sendJSON(res, 501, { ok: false, error: "Saving presets is not enabled" });
          }
          const presets = { ...currentPresets() };
          if (!presets[presetId]) {
            return sendJSON(res, 404, { ok: false, error: "Unknown preset: " + presetId });
          }
          const body = await readBody(req);
          const checked = validatePresetInput(body);
          if (!checked.ok) return sendJSON(res, 400, { ok: false, error: checked.error });
          presets[presetId] = checked.preset;
          savePresets(presets);
          if (typeof broadcastState === "function") broadcastState();
          return sendJSON(res, 200, { ok: true, id: presetId, preset: checked.preset, state: buildUnifiedState() });
        }
        if (method === "DELETE") {
          if (typeof savePresets !== "function") {
            return sendJSON(res, 501, { ok: false, error: "Saving presets is not enabled" });
          }
          const presets = { ...currentPresets() };
          if (!presets[presetId]) {
            return sendJSON(res, 404, { ok: false, error: "Unknown preset: " + presetId });
          }
          delete presets[presetId];
          savePresets(presets);
          if (typeof broadcastState === "function") broadcastState();
          return sendJSON(res, 200, { ok: true, id: presetId, state: buildUnifiedState() });
        }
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
          error: r.ok ? undefined : "Could not update offset (HTTP " + r.status + ")",
          state: buildUnifiedState(),
        });
      }

      if (method === "GET" && pathname === "/api/outputs") {
        const r = await owntone.owntoneFetch("/api/outputs");
        return sendJSON(res, r.status, r.json || { outputs: [] });
      }
      const outputMatch = pathname.match(/^\/api\/outputs\/([^/]+)$/);
      if (method === "PUT" && outputMatch) {
        const outputId = decodeURIComponent(outputMatch[1]);
        const body = await readBody(req);
        const allowed = {};
        if (typeof body.selected === "boolean") allowed.selected = body.selected;
        if (typeof body.volume === "number") {
          allowed.volume = Math.max(0, Math.min(100, Math.round(body.volume)));
        }
        if (typeof body.offset_ms === "number") {
          allowed.offset_ms = Math.max(-2000, Math.min(2000, Math.round(body.offset_ms)));
        }
        if (typeof body.pin === "string") {
          const pin = body.pin.trim();
          if (!pin) {
            return sendJSON(res, 400, { ok: false, code: "pin_empty", error: "Enter the pairing PIN shown on the speaker." });
          }
          allowed.pin = pin;
        }
        if (Object.keys(allowed).length === 0) {
          return sendJSON(res, 400, { ok: false, error: "Provide selected, volume, offset_ms, or pin" });
        }

        const action = allowed.pin ? "pin" : allowed.selected === true ? "select" : "update";
        const r = await owntone.owntoneFetch("/api/outputs/" + encodeURIComponent(outputId), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(allowed),
        });

        // If PIN pairing succeeded and caller also asked to select the speaker, enable it now.
        if (r.ok && allowed.pin && body.select === true) {
          const sel = await owntone.owntoneFetch("/api/outputs/" + encodeURIComponent(outputId), {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ selected: true }),
          });
          await owntone.refreshOwnTone(false);
          const updatedOutput = state.owntone.outputs.find((o) => String(o.id) === String(outputId)) || null;
          if (!sel.ok) {
            const diag = diagnoseOutputFailure({
              output: updatedOutput,
              logTail: readRecentLogTail(OWNTONE_LOG_PATH),
              action: "select",
              status: sel.status,
            });
            return sendJSON(res, sel.status, {
              ok: false,
              paired: true,
              code: diag.code,
              error: diag.error,
              output: updatedOutput,
              state: buildUnifiedState(),
            });
          }
          return sendJSON(res, 200, { ok: true, paired: true, state: buildUnifiedState() });
        }

        await owntone.refreshOwnTone(false);
        if (!r.ok) {
          const updatedOutput = state.owntone.outputs.find((o) => String(o.id) === String(outputId)) || null;
          const diag = diagnoseOutputFailure({
            output: updatedOutput,
            logTail: readRecentLogTail(OWNTONE_LOG_PATH),
            action,
            status: r.status,
          });
          log("[Output] Failed", action, updatedOutput?.name || outputId, "status=" + r.status, "code=" + diag.code);
          return sendJSON(res, r.status, {
            ok: false,
            code: diag.code,
            error: diag.error,
            output: updatedOutput,
            state: buildUnifiedState(),
          });
        }
        return sendJSON(res, 200, { ok: true, state: buildUnifiedState() });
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
