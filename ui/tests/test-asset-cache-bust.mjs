#!/usr/bin/env node
/**
 * Asset cache-bust checks: index.html gets ?v= on styles/app/album-art,
 * and versioned static URLs still resolve via URL.pathname.
 * Run: node ui/tests/test-asset-cache-bust.mjs
 */
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyAssetCacheBust,
  applyAppJsCacheBust,
  computeAssetVersion,
  createHttpServer,
} from "../lib/http-api.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "..", "public");

let failed = 0;

function assert(cond, msg) {
  if (!cond) {
    failed += 1;
    console.error("FAIL:", msg);
  } else {
    console.log("ok:", msg);
  }
}

function section(title) {
  console.log("\n== " + title + " ==");
}

function request(server, method, urlPath) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: urlPath,
        method,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

section("helpers");
const version = computeAssetVersion(PUBLIC_DIR);
assert(/^[0-9a-f]{8}$/.test(version), "computeAssetVersion returns 8 hex chars");

const busted = applyAssetCacheBust(
  '<link href="/styles.css" /><script src="/album-art.js"></script><script src="/app.js"></script>',
  version
);
assert(busted.includes(`/styles.css?v=${version}`), "applyAssetCacheBust rewrites styles.css");
assert(busted.includes(`/album-art.js?v=${version}`), "applyAssetCacheBust rewrites album-art.js");
assert(busted.includes(`/app.js?v=${version}`), "applyAssetCacheBust rewrites app.js");
assert(
  !applyAssetCacheBust('<link href="/styles.css" />', "").includes("?v="),
  "empty version leaves HTML unchanged"
);

const appJs = applyAppJsCacheBust('import { x } from "./album-art.js";\n', version);
assert(
  appJs.includes(`from "./album-art.js?v=${version}"`),
  "applyAppJsCacheBust rewrites album-art import"
);

section("served index.html + versioned static");
const noop = () => {};
const server = createHttpServer({
  publicDir: PUBLIC_DIR,
  state: {
    owntone: { connected: false, wsConnected: false, lastUpdated: null, outputs: [], player: null },
    spotify: { connected: false },
    pipeline: {},
  },
  sseClients: new Set(),
  log: noop,
  buildUnifiedState: () => ({}),
  owntone: {
    refreshOwnTone: async () => {},
    owntoneFetch: async () => ({ ok: true, status: 200, json: {} }),
    resyncOwnTone: async () => ({ ok: true, status: 200 }),
    syncHealthPayload: () => ({}),
  },
  soloist: { sendSoloistCommand: noop },
  config: {
    OWNTONE_BASE: "http://127.0.0.1:3689",
    OWNTONE_LAUNCHD_LABEL: "com.test.owntone",
    PRESET_CONFIG: {},
    SOLOIST_WS_HOST: "127.0.0.1",
    SOLOIST_WS_PORT: 24879,
    AIRPLAY_PROBE_HOST: "127.0.0.1",
    AIRPLAY_PROBE_PORT: 7000,
    AIRPLAY_PROBE_LABEL: "test",
  },
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

try {
  const indexRes = await request(server, "GET", "/");
  assert(indexRes.status === 200, "GET / returns 200");
  assert(
    (indexRes.headers["cache-control"] || "").includes("no-store"),
    "index.html Cache-Control is no-store"
  );
  assert(
    indexRes.body.includes(`/styles.css?v=${version}`),
    "served index.html versions /styles.css"
  );
  assert(
    indexRes.body.includes(`/album-art.js?v=${version}`),
    "served index.html versions /album-art.js"
  );
  assert(
    indexRes.body.includes(`/app.js?v=${version}`),
    "served index.html versions /app.js"
  );

  const cssRes = await request(server, "GET", `/styles.css?v=${version}`);
  assert(cssRes.status === 200, "GET /styles.css?v=... returns 200");
  assert(
    (cssRes.headers["content-type"] || "").includes("text/css"),
    "versioned styles.css serves as text/css"
  );
  assert(cssRes.body.includes(".app-shell"), "versioned styles.css body is real CSS");

  const appRes = await request(server, "GET", `/app.js?v=${version}`);
  assert(appRes.status === 200, "GET /app.js?v=... returns 200");
  assert(
    appRes.body.includes(`from "./album-art.js?v=${version}"`),
    "served app.js versions album-art import"
  );
} finally {
  await new Promise((resolve) => server.close(resolve));
}

console.log("\n" + (failed === 0 ? "All asset cache-bust checks passed" : failed + " failed"));
if (failed > 0) process.exit(1);
