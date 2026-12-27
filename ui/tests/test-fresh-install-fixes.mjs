import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  DEFAULT_PRESETS,
  loadConfig,
  savePresetsToConfig,
  saveDeviceNameToConfig,
  updateSoloistDeviceNameScript,
  validateDeviceName,
  validatePresetInput,
  slugifyPresetId,
} from "../lib/config.mjs";
import {
  isSelfAirPlayOutput,
  filterVisibleOutputs,
  resolvePresets,
  detectActivePreset,
  buildUnifiedState,
  defaultAllSpeakersOutputs,
  isComputerAirPlayOutput,
} from "../lib/unified-state.mjs";
import { createHttpServer, diagnoseOutputFailure } from "../lib/http-api.mjs";

let passed = 0;
function ok(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log("ok:", name);
}

ok("default preset is All Speakers wildcard", DEFAULT_PRESETS["all-speakers"]?.label === "All Speakers" && DEFAULT_PRESETS["all-speakers"]?.outputs?.[0] === "*");
ok("no Whole Flat default preset", !("whole-flat" in DEFAULT_PRESETS));
ok("no Bedroom default preset", !("bedroom" in DEFAULT_PRESETS));

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "syncroom-test-"));
try {
  const missingCfg = path.join(tmpDir, "missing.json");
  process.env.CONFIG_PATH = missingCfg;
  const loaded = loadConfig(tmpDir);
  ok("loadConfig falls back to All Speakers when file missing", Object.keys(loaded.PRESET_CONFIG).join(",") === "all-speakers");
  ok("loadConfig defaults hide_self_airplay to true", loaded.HIDE_SELF_AIRPLAY === true);

  const sampleOutputs = [
    { id: "1", name: "Toby\u2019s MacBook Pro", type: "AirPlay 2", selected: false, volume: 0, offset_ms: 0 },
    { id: "2", name: "Toby's MacBook Pro (2)", type: "AirPlay 2", selected: false, volume: 0, offset_ms: 0 },
    { id: "3", name: "This Mac (Local)", type: "Pulseaudio", selected: true, volume: 50, offset_ms: -6 },
    { id: "4", name: "LSX II-0442b6", type: "AirPlay 2", selected: true, volume: 44, offset_ms: 0 },
    { id: "5", name: "Kitchen Speaker", type: "Chromecast", selected: false, volume: 30, offset_ms: -150 },
  ];
  ok("detects curly-apostrophe self AirPlay", isSelfAirPlayOutput(sampleOutputs[0], ["Toby's MacBook Pro"]));
  ok("detects mDNS (2) self AirPlay", isSelfAirPlayOutput(sampleOutputs[1], ["Toby's MacBook Pro"]));
  ok("does not flag Pulseaudio local output as self AirPlay", !isSelfAirPlayOutput(sampleOutputs[2], ["This Mac (Local)"]));
  ok("does not flag external AirPlay speaker", !isSelfAirPlayOutput(sampleOutputs[3], ["Toby's MacBook Pro"]));

  const visible = filterVisibleOutputs(sampleOutputs, { hideSelfAirPlay: true, localMacNames: ["Toby's MacBook Pro"] });
  ok("filterVisibleOutputs hides both self AirPlay duplicates", visible.length === 3 && visible.every((o) => o.id !== "1" && o.id !== "2"));

  const resolved = resolvePresets(visible, DEFAULT_PRESETS);
  ok("wildcard preset resolves to all visible outputs", resolved["all-speakers"].outputs.join(",") === "3,4,5");
  const allSelected = visible.map((o) => ({ ...o, selected: true }));
  ok("detectActivePreset matches wildcard when all visible outputs selected", detectActivePreset(allSelected, DEFAULT_PRESETS) === "all-speakers");

  // Fresh-install network: KEF over AirPlay 2 and Chromecast, a Cast group-free
  // Chromecast speaker, local aux, another MacBook, and an unpaired Apple TV.
  const freshOutputs = [
    { id: "kef-cast", name: "LSX II-0442b6", type: "Chromecast", selected: false },
    { id: "kef-ap", name: "LSX II-0442b6", type: "AirPlay 2", selected: false },
    { id: "aux", name: "This Mac (Local)", type: "Pulseaudio", selected: false },
    { id: "bedroom", name: "Bedroom speaker", type: "Chromecast", selected: false },
    { id: "blessing", name: "Blessing\u2019s MacBook Air", type: "AirPlay 2", selected: false },
    { id: "mbp", name: "Toby\u2019s MacBook Pro (2)", type: "AirPlay 2", selected: false, requires_auth: true },
    { id: "atv", name: "Apple TV", type: "AirPlay 2", selected: false, needs_auth_key: true },
    { id: "kef-ap-unpaired-dup", name: "Study KEF", type: "Chromecast", selected: false },
    { id: "study-ap", name: "Study KEF", type: "AirPlay 2", selected: false, needs_auth_key: true },
  ];
  const defaults = defaultAllSpeakersOutputs(freshOutputs).map((o) => o.id);
  ok("default All Speakers picks AirPlay for a speaker on two protocols", defaults.includes("kef-ap") && !defaults.includes("kef-cast"));
  ok("default All Speakers keeps local aux and Chromecast-only speakers", defaults.includes("aux") && defaults.includes("bedroom"));
  ok("default All Speakers excludes other computers' AirPlay receivers", !defaults.includes("blessing") && !defaults.includes("mbp"));
  ok("default All Speakers excludes unpaired receivers", !defaults.includes("atv"));
  ok("default All Speakers falls back to Chromecast when the AirPlay duplicate is unpaired", defaults.includes("kef-ap-unpaired-dup") && !defaults.includes("study-ap"));
  ok("computer detection ignores non-AirPlay outputs", !isComputerAirPlayOutput({ name: "MacBook speaker", type: "Chromecast" }));
  const freshResolved = resolvePresets(freshOutputs, {
    ...DEFAULT_PRESETS,
    custom: { label: "Custom", outputs: ["Blessing\u2019s MacBook Air", "Apple TV", "LSX II-0442b6"] },
  });
  ok("wildcard preset resolves to default speaker set", freshResolved["all-speakers"].outputs.join(",") === defaults.join(","));
  ok("custom preset can still include computers, unpaired receivers and picks AirPlay duplicate", freshResolved.custom.outputs.join(",") === "blessing,atv,kef-ap");

  ok("rejects empty preset name", !validatePresetInput({ label: "  ", outputs: ["A"] }).ok);
  ok("rejects empty preset outputs", !validatePresetInput({ label: "Desk", outputs: [] }).ok);
  ok("slugify generates unique ids", slugifyPresetId("Living Room", { "living-room": {} }) === "living-room-2");

  const cfgFile = path.join(tmpDir, "syncroom-config.json");
  fs.writeFileSync(cfgFile, JSON.stringify({ port: 8080, custom_key: "keep-me" }, null, 2) + "\n");
  savePresetsToConfig(cfgFile, { desk: { label: "Desk", outputs: ["This Mac (Local)"] } });
  const afterPresetSave = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  ok("savePresetsToConfig preserves other keys", afterPresetSave.custom_key === "keep-me" && afterPresetSave.presets.desk.label === "Desk");

  ok("validateDeviceName strips quotes/newlines", validateDeviceName("Studio \"Mac\"\n").deviceName === "Studio Mac");
  ok("validateDeviceName rejects empty", !validateDeviceName("   ").ok);
  saveDeviceNameToConfig(cfgFile, "SyncRoom (Studio)");
  ok("saveDeviceNameToConfig updates connect_device_name", JSON.parse(fs.readFileSync(cfgFile, "utf8")).connect_device_name === "SyncRoom (Studio)");

  const fakeSoloist = path.join(tmpDir, "start-soloist.sh");
  fs.writeFileSync(fakeSoloist, "#!/bin/zsh\nexec soloist --device-name \"SyncRoom\" --ws 127.0.0.1:8081\n", { mode: 0o755 });
  const scriptRes = updateSoloistDeviceNameScript(fakeSoloist, "SyncRoom (Studio)");
  ok("updateSoloistDeviceNameScript updates --device-name", scriptRes.updated && fs.readFileSync(fakeSoloist, "utf8").includes('--device-name "SyncRoom (Studio)"'));
  ok("updateSoloistDeviceNameScript preserves executable mode", (fs.statSync(fakeSoloist).mode & 0o111) !== 0);

  const dPair = diagnoseOutputFailure({ output: { name: "Apple TV", needs_auth_key: true }, action: "select", status: 400 });
  ok("diagnoseOutputFailure detects needs_pairing", dPair.code === "needs_pairing" && dPair.error.includes("PIN"));
  const dNet = diagnoseOutputFailure({ output: { name: "KEF" }, logTail: "raop: connect failed: Operation not permitted", action: "select", status: 400 });
  ok("diagnoseOutputFailure detects local_network", dNet.code === "local_network" && dNet.error.includes("Local Network"));
  const dBusy = diagnoseOutputFailure({ output: { name: "KEF" }, logTail: "player: busy or prevent-playback", action: "select", status: 400 });
  ok("diagnoseOutputFailure detects busy", dBusy.code === "busy");

  let presetsStore = { "all-speakers": { label: "All Speakers", outputs: ["*"] } };
  let deviceName = "SyncRoom (Test)";
  const mockOutputs = [
    { id: "10", name: "Apple TV", type: "AirPlay 2", selected: false, needs_auth_key: true, requires_auth: true, volume: 0, offset_ms: 0 },
    { id: "20", name: "This Mac (Local)", type: "Pulseaudio", selected: true, volume: 50, offset_ms: -6 },
  ];
  const state = {
    owntone: { connected: true, wsConnected: true, config: { version: "29.4" }, outputs: mockOutputs, player: { state: "stop", volume: 50 }, queue: [], lastUpdated: Date.now(), error: null },
    spotify: { connected: false, active: false, playing: false, device_name: deviceName },
    pipeline: { blackhole_sample_rate_hz: 44100, native_441: true },
    syncHealth: { slip_detected: false, last_underrun_at: null, last_underrun_reason: null },
  };
  let lastPinSent = null;
  const mockOwntone = {
    async owntoneFetch(ep, opts = {}) {
      const body = opts.body ? JSON.parse(opts.body) : {};
      if (ep === "/api/outputs/10" && body.selected === true && mockOutputs[0].needs_auth_key) {
        return { ok: false, status: 400, json: null, text: "" };
      }
      if (ep === "/api/outputs/10" && body.pin) {
        lastPinSent = body.pin;
        mockOutputs[0].needs_auth_key = false;
        mockOutputs[0].requires_auth = false;
        return { ok: true, status: 204, json: null, text: "" };
      }
      if (ep === "/api/outputs/10" && body.selected === true && !mockOutputs[0].needs_auth_key) {
        mockOutputs[0].selected = true;
        return { ok: true, status: 204, json: null, text: "" };
      }
      return { ok: true, status: 200, json: {}, text: "{}" };
    },
    async refreshOwnTone() {},
    currentQueueItem() { return null; },
    isPipeItem() { return false; },
    syncHealthPayload() { return { slip_detected: false }; },
  };
  const buildState = () => buildUnifiedState({
    state,
    connectDeviceName: deviceName,
    presetConfig: presetsStore,
    currentQueueItem: () => null,
    isPipeItem: () => false,
    syncHealthPayload: () => ({ slip_detected: false }),
  });
  const srv = createHttpServer({
    publicDir: path.resolve("ui/public"),
    state,
    sseClients: new Set(),
    log: () => {},
    buildUnifiedState: buildState,
    owntone: mockOwntone,
    soloist: { sendSoloistCommand: () => {} },
    getPresetConfig: () => presetsStore,
    savePresets: (next) => { presetsStore = { ...next }; savePresetsToConfig(cfgFile, presetsStore); },
    saveDeviceName: (next) => { deviceName = next; state.spotify.device_name = next; saveDeviceNameToConfig(cfgFile, next); return { scriptUpdated: true }; },
    config: {
      OWNTONE_BASE: "http://127.0.0.1:3689",
      OWNTONE_LAUNCHD_LABEL: "com.test.owntone",
      SOLOIST_LAUNCHD_LABEL: "",
      PRESET_CONFIG: presetsStore,
      SOLOIST_WS_HOST: "127.0.0.1",
      SOLOIST_WS_PORT: 8081,
      AIRPLAY_PROBE_HOST: "",
      AIRPLAY_PROBE_PORT: 7000,
      AIRPLAY_PROBE_LABEL: "AirPlay",
    },
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const base = "http://127.0.0.1:" + port;
  try {
    let r = await fetch(base + "/api/presets", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ label: "Desk Only", outputs: ["This Mac (Local)"] }) });
    let j = await r.json();
    ok("POST /api/presets creates preset", r.status === 201 && j.id === "desk-only" && j.state.presets.some((p) => p.id === "desk-only"));

    r = await fetch(base + "/api/presets/desk-only", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ label: "Work Desk", outputs: ["This Mac (Local)"] }) });
    j = await r.json();
    ok("PUT /api/presets/:id updates preset", r.status === 200 && j.preset.label === "Work Desk");

    r = await fetch(base + "/api/presets/desk-only", { method: "DELETE" });
    j = await r.json();
    ok("DELETE /api/presets/:id deletes preset", r.status === 200 && !j.state.presets.some((p) => p.id === "desk-only"));

    r = await fetch(base + "/api/outputs/10", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ selected: true }) });
    j = await r.json();
    ok("PUT /api/outputs/:id returns needs_pairing on 400", r.status === 400 && j.code === "needs_pairing" && j.error.includes("PIN"));

    r = await fetch(base + "/api/outputs/10", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin: "4821", select: true }) });
    j = await r.json();
    ok("PUT /api/outputs/:id pairs with PIN and selects speaker", r.status === 200 && lastPinSent === "4821" && mockOutputs[0].selected === true);

    r = await fetch(base + "/api/settings/device-name", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ device_name: "SyncRoom (Living Room)" }) });
    j = await r.json();
    ok("PUT /api/settings/device-name updates device name", r.status === 200 && j.device_name === "SyncRoom (Living Room)" && j.state.spotify.device_name === "SyncRoom (Living Room)");

    // Preset apply: bulk set fails and the per-output fallback also fails.
    presetsStore["apple-tv"] = { label: "Apple TV", outputs: ["Apple TV"] };
    mockOutputs[0].selected = false;
    mockOutputs[0].needs_auth_key = true;
    mockOutputs[0].requires_auth = true;
    const realFetch = mockOwntone.owntoneFetch;
    mockOwntone.owntoneFetch = async (ep, opts = {}) => {
      if (ep === "/api/outputs/set") return { ok: false, status: 400, json: null, text: "" };
      return realFetch(ep, opts);
    };
    r = await fetch(base + "/api/presets/apple-tv", { method: "POST" });
    j = await r.json();
    ok("applyPreset reports failure when the fallback cannot enable a speaker", r.status === 502 && j.ok === false && j.error.includes("Apple TV") && mockOutputs[0].selected === false);

    // Fallback succeeds: report ok.
    mockOwntone.owntoneFetch = async (ep, opts = {}) => {
      if (ep === "/api/outputs/set") return { ok: false, status: 500, json: null, text: "" };
      const body = opts.body ? JSON.parse(opts.body) : {};
      const target = mockOutputs.find((o) => ep === "/api/outputs/" + o.id);
      if (target && typeof body.selected === "boolean") {
        target.selected = body.selected;
        return { ok: true, status: 204, json: null, text: "" };
      }
      return realFetch(ep, opts);
    };
    r = await fetch(base + "/api/presets/desk-only-missing", { method: "POST" });
    ok("applyPreset unknown preset is 404", r.status === 404);
    presetsStore["local"] = { label: "Local", outputs: ["This Mac (Local)"] };
    mockOutputs[1].selected = false;
    r = await fetch(base + "/api/presets/local", { method: "POST" });
    j = await r.json();
    ok("applyPreset succeeds when the fallback applies the preset", r.status === 200 && j.ok === true && mockOutputs[1].selected === true);
    mockOwntone.owntoneFetch = realFetch;
  } finally {
    srv.close();
  }

  const shTest = execFileSync("bash", ["-c", [
    "set -euo pipefail",
    `python3 -c 'import pathlib; t=pathlib.Path("install.sh").read_text(); s=t.index("resolve_device_name() {"); e=t.index("sync_device_name_in_config() {"); print(t[s:e])' > "${tmpDir}/fn.sh"`,
    `source "${tmpDir}/fn.sh"`,
    `SOLOIST_PREFIX="${tmpDir}/soloist"`,
    `CONFIG_PATH="${tmpDir}/cfg.json"`,
    `mkdir -p "$SOLOIST_PREFIX/bin"`,
    `CONNECT_DEVICE_NAME=""; resolve_device_name; echo "FRESH=$CONNECT_DEVICE_NAME"`,
    `printf "%s\n" 'exec soloist --device-name "SyncRoom" --ws 127.0.0.1:8081' > "$SOLOIST_PREFIX/bin/start-soloist.sh"`,
    `CONNECT_DEVICE_NAME=""; resolve_device_name; echo "MIGRATED=$CONNECT_DEVICE_NAME"`,
    `printf "%s\n" 'exec soloist --device-name "Custom Rig" --ws 127.0.0.1:8081' > "$SOLOIST_PREFIX/bin/start-soloist.sh"`,
    `CONNECT_DEVICE_NAME=""; resolve_device_name; echo "CUSTOM=$CONNECT_DEVICE_NAME"`,
  ].join("\n")], { encoding: "utf8" });
  ok("install.sh resolve_device_name generates distinct fresh name", /FRESH=SyncRoom \(.+\)/.test(shTest));
  ok("install.sh resolve_device_name migrates old default SyncRoom", /MIGRATED=SyncRoom \(.+\)/.test(shTest));
  ok("install.sh resolve_device_name preserves custom name", /CUSTOM=Custom Rig/.test(shTest));
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log("\nAll " + passed + " fresh-install-fixes checks passed");