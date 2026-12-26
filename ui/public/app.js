import {
  applyAlbumArt,
  onAlbumArtLoad,
  onAlbumArtError,
} from "./album-art.js";

const $ = (id) => document.getElementById(id);

let currentState = null;
let draggingKey = null;
let toastTimer = null;
let eventSource = null;
let wakeRefreshTimer = null;

function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
}

function fmtTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "0:00";
  const totalSec = Math.floor(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return m + ":" + String(s).padStart(2, "0");
}

function fmtOffset(ms) {
  const n = Number(ms) || 0;
  return (n > 0 ? "+" : "") + n + " ms";
}

function debounce(fn, delay) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), delay);
  };
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok) throw new Error(data?.error || "Request failed (" + res.status + ")");
  return data;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function renderState(st) {
  currentState = st;
  renderTopbar(st);
  renderSlipBanner(st);
  renderHero(st);
  renderKaraoke(st);
  renderPresets(st);
  renderMasterVolume(st);
  renderSpeakers(st);
  renderRoomsButton(st);
  renderSignalPath(st);
  if (!$("diag-drawer").classList.contains("hidden")) {
    renderOffsets(st);
  }
}

function karaokeStatusLabel(k) {
  if (!k) return "Off";
  if (!k.available || k.status === "unavailable") return "Unavailable";
  if (!k.enabled || k.status === "off") return "Off";
  if (k.status === "loading") return "Loading model…";
  if (k.status === "error") return "Error";
  if (k.status === "active") {
    return "Active · " + (k.latency_label || ("~" + ((k.latency_ms || 0) / 1000).toFixed(1) + "s latency"));
  }
  return String(k.status || "Off");
}

function renderKaraoke(st) {
  const k = st.karaoke || {};
  const chip = $("karaoke-toggle-btn");
  const chipStatus = $("karaoke-chip-status");
  const enabled = $("karaoke-enabled");
  const vocals = $("karaoke-vocals");
  const vocalsVal = $("karaoke-vocals-val");
  const statusText = $("karaoke-status-text");
  const hint = $("karaoke-hint");
  if (!chip || !enabled) return;

  const label = karaokeStatusLabel(k);
  if (chipStatus) chipStatus.textContent = label;
  if (statusText) statusText.textContent = label;
  chip.classList.toggle("active", Boolean(k.enabled && k.status === "active"));

  if (draggingKey !== "karaoke-vocals") {
    enabled.checked = Boolean(k.enabled);
    const level = Number.isFinite(Number(k.vocal_level)) ? Number(k.vocal_level) : 100;
    vocals.value = String(level);
    vocalsVal.textContent = level + "%";
  }

  const unavailable = !k.available || k.status === "unavailable";
  enabled.disabled = unavailable && !k.enabled;
  vocals.disabled = unavailable || !k.enabled;
  for (const btn of document.querySelectorAll(".karaoke-mode-btn")) {
    const mode = btn.dataset.mode;
    btn.classList.toggle("active", mode === (k.mode || "umx"));
    const modeMeta = (k.modes || []).find((m) => m.id === mode);
    btn.disabled = unavailable || (modeMeta && modeMeta.model_ok === false);
  }

  if (hint) {
    const showHint = unavailable || k.status === "error";
    hint.classList.toggle("hidden", !showHint);
    hint.textContent = showHint ? (k.error || k.hint || "Karaoke runtime not configured") : "";
  }
}

function renderSlipBanner(st) {
  const banner = $("slip-banner");
  const health = st.sync_health || {};
  if (health.slip_detected) {
    banner.classList.remove("hidden");
    const reason = health.last_underrun_reason || "PulseAudio underrun";
    const short =
      /underrun/i.test(reason) ? "PulseAudio underrun" : reason.slice(0, 72);
    $("slip-banner-detail").textContent = short;
  } else {
    banner.classList.add("hidden");
  }
}

async function runResync(btn) {
  if (!btn) return;
  const prev = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Resyncing...";
  try {
    const res = await api("/api/resync", { method: "POST" });
    if (res.state) renderState(res.state);
    showToast(res.ok ? "Speakers re-locked" : "Resync incomplete");
    if (!$("diag-drawer").classList.contains("hidden")) loadHealth();
  } catch (err) {
    showToast("Resync failed: " + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = prev;
  }
}

function renderTopbar(st) {
  const statusEl = $("connection-status");
  const wsDot = $("ws-status-dot");
  let wsClass = "connecting";
  if (!st.owntone?.connected) {
    statusEl.textContent = "OwnTone disconnected";
    wsClass = "offline";
  } else if (st.spotify?.connected) {
    statusEl.textContent = "OwnTone + Spotify WS Live";
    wsClass = "live";
  } else {
    statusEl.textContent = "OwnTone Live · Spotify WS Standby";
    wsClass = "standby";
  }
  if (wsDot) wsDot.className = "ws-status-dot " + wsClass;

  const disconnected = !st.owntone?.connected;
  let q = st.signalPath?.quality || "idle";
  if (disconnected) q = "error";

  $("signal-dot").className = "signal-dot " + q;
  $("hero-signal-dot").className = "signal-dot " + q;
  $("modal-signal-dot").className = "signal-dot lg " + q;
  const transportDot = $("transport-signal-dot");
  if (transportDot) transportDot.className = "signal-dot " + q;

  const rate = ((st.signalPath?.sample_rate_hz || 44100) / 1000).toFixed(1) + " kHz";
  const qualityLabel =
    disconnected
      ? "Disconnected"
      : q === "bit-clean"
        ? "44.1 kHz · Clean"
        : q === "resampled"
          ? rate + " · Resampled"
          : rate;
  $("hero-signal-text").textContent = q === "bit-clean" ? "44.1 kHz · Clean" : disconnected ? "Offline" : rate;
  $("signal-label").textContent = q === "bit-clean" ? "Bit-Clean" : q === "resampled" ? "Resampled" : disconnected ? "Offline" : "Signal Path";

  const qualityBtn = $("btn-quality");
  if (qualityBtn) {
    const title = qualityLabel + " — View Signal Path";
    qualityBtn.title = title;
    qualityBtn.setAttribute("aria-label", title);
  }
}

function renderRoomsButton(st) {
  const btn = $("btn-rooms");
  const badge = $("rooms-btn-badge");
  if (!btn) return;
  const active = (st.outputs || []).filter((o) => o.selected).length;
  btn.classList.toggle("active", active > 0);
  if (badge) {
    if (active > 0) {
      badge.textContent = String(active);
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }
  }
}

function renderHero(st) {
  const np = st.nowPlaying || {};
  $("track-title").textContent = np.title || "Nothing Playing";
  $("track-artist").textContent = np.artist || "";
  $("track-album").textContent = np.album || "";

  const srcMap = {
    spotify: "SPOTIFY CONNECT · " + (np.device_name || "SYNCROOM"),
    "spotify-pipe": "SPOTIFY CONNECT · FIFO STREAM",
    owntone: "OWNTONE LIBRARY",
    idle: "STANDBY",
  };
  $("source-badge").textContent = srcMap[np.source] || "MULTI-ROOM";

  applyAlbumArt(np.artwork_url || null);

  const playing = np.state === "play";
  $("icon-play").classList.toggle("hidden", playing);
  $("icon-pause").classList.toggle("hidden", !playing);

  $("btn-prev").disabled = !np.can_skip;
  $("btn-next").disabled = !np.can_skip;
  $("progress-slider").disabled = !np.can_seek;
  updateProgressUI();
}

function updateProgressUI() {
  if (!currentState || draggingKey === "progress") return;
  const np = currentState.nowPlaying || {};
  const dur = np.duration_ms || 0;
  let pos = np.position_ms || 0;
  if (np.state === "play" && dur > 0 && np.position_updated_at) {
    pos = Math.min(dur, pos + (Date.now() - np.position_updated_at));
  }
  const slider = $("progress-slider");
  if (dur > 0) {
    slider.value = String(Math.round((pos / dur) * 1000));
    $("time-elapsed").textContent = fmtTime(pos);
    $("time-duration").textContent = fmtTime(dur);
  } else {
    slider.value = "0";
    $("time-elapsed").textContent = np.state === "play" ? "LIVE" : "0:00";
    $("time-duration").textContent = "--:--";
  }
}

function renderPresets(st) {
  const activeCount = (st.outputs || []).filter((o) => o.selected).length;
  $("active-count").textContent = activeCount + " of " + (st.outputs || []).length + " active";

  const container = $("presets-grid");
  container.innerHTML = "";
  for (const p of st.presets || []) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "preset-pill" + (st.activePreset === p.id ? " active" : "");
    btn.innerHTML = "<span>" + p.label + '</span><span class="preset-dot"></span>';
    btn.addEventListener("click", async () => {
      try {
        const res = await api("/api/presets/" + encodeURIComponent(p.id), { method: "POST" });
        if (res.state) renderState(res.state);
        showToast("Preset: " + p.label);
      } catch (err) {
        showToast(err.message);
      }
    });
    container.appendChild(btn);
  }
}

function renderMasterVolume(st) {
  if (draggingKey === "master-vol") return;
  const vol = st.player?.volume ?? 0;
  $("master-vol-slider").value = String(vol);
  $("master-vol-val").textContent = vol + "%";
}

function renderSpeakers(st) {
  const list = $("speakers-list");
  const outputs = st.outputs || [];

  // Re-render only if structure changed or no speaker slider is being dragged
  if (draggingKey && draggingKey.startsWith("spk-")) return;

  list.innerHTML = "";
  for (const o of outputs) {
    const card = document.createElement("div");
    card.className = "speaker-card" + (o.selected ? " selected" : "");

    const proto = o.type + (o.format ? " · " + String(o.format).toUpperCase() : "");
    card.innerHTML = `
      <div class="speaker-top">
        <div>
          <div class="speaker-name">${o.name}</div>
          <div class="speaker-badges">
            <span class="badge">${proto}</span>
            <span class="badge offset mono">${fmtOffset(o.offset_ms)}</span>
          </div>
        </div>
        <label class="switch" aria-label="Toggle ${o.name}">
          <input type="checkbox" ${o.selected ? "checked" : ""} />
          <span class="switch-track"></span>
        </label>
      </div>
      <div class="speaker-vol-row">
        <input class="range spk-range" type="range" min="0" max="100" value="${o.volume ?? 0}" aria-label="${o.name} volume" />
        <span class="mono speaker-vol-val">${o.volume ?? 0}%</span>
      </div>
    `;

    const toggle = card.querySelector('input[type="checkbox"]');
    toggle.addEventListener("change", async () => {
      try {
        const res = await api("/api/outputs/" + encodeURIComponent(o.id), {
          method: "PUT",
          body: JSON.stringify({ selected: toggle.checked }),
        });
        if (res.state) renderState(res.state);
      } catch (err) {
        toggle.checked = !toggle.checked;
        showToast(err.message);
      }
    });

    const slider = card.querySelector(".spk-range");
    const valEl = card.querySelector(".speaker-vol-val");
    const pushVol = debounce(async (v) => {
      try {
        await api("/api/outputs/" + encodeURIComponent(o.id), {
          method: "PUT",
          body: JSON.stringify({ volume: v }),
        });
      } catch (err) {
        showToast(err.message);
      }
    }, 60);

    slider.addEventListener("pointerdown", () => { draggingKey = "spk-" + o.id; });
    slider.addEventListener("pointerup", () => { draggingKey = null; });
    slider.addEventListener("pointercancel", () => { draggingKey = null; });
    slider.addEventListener("input", () => {
      valEl.textContent = slider.value + "%";
      pushVol(Number(slider.value));
    });

    list.appendChild(card);
  }
}

function renderSignalPath(st) {
  const sp = st.signalPath || {};
  $("modal-signal-subtitle").textContent = sp.label || "";
  const chain = $("signal-chain");
  chain.innerHTML = "";
  for (const node of sp.nodes || []) {
    const el = document.createElement("div");
    el.className = "signal-node";
    el.innerHTML = `
      <div class="signal-rail">
        <span class="node-dot ${node.status || "ok"}"></span>
        <span class="node-line"></span>
      </div>
      <div>
        <div class="node-stage">${node.stage}</div>
        <div class="node-title">${node.title}</div>
        <div class="node-detail mono">${node.detail}</div>
      </div>
    `;
    chain.appendChild(el);
  }
}

function renderOffsets(st) {
  if (draggingKey && draggingKey.startsWith("off-")) return;
  const list = $("offsets-list");
  list.innerHTML = "";
  for (const o of st.outputs || []) {
    const item = document.createElement("div");
    item.className = "offset-item";
    item.innerHTML = `
      <div class="offset-head">
        <span>${o.name}</span>
        <span class="mono offset-val">${fmtOffset(o.offset_ms)}</span>
      </div>
      <input class="range off-range" type="range" min="-300" max="100" step="1" value="${o.offset_ms ?? 0}" />
      <div class="offset-steps mono">
        <button type="button" class="step-btn" data-d="-5">-5</button>
        <button type="button" class="step-btn" data-d="-1">-1</button>
        <button type="button" class="step-btn" data-d="1">+1</button>
        <button type="button" class="step-btn" data-d="5">+5</button>
      </div>
    `;

    const valEl = item.querySelector(".offset-val");
    const slider = item.querySelector(".off-range");

    const saveOffset = async (val) => {
      valEl.textContent = fmtOffset(val);
      slider.value = String(val);
      try {
        await api("/api/outputs/" + encodeURIComponent(o.id) + "/offset", {
          method: "PUT",
          body: JSON.stringify({ offset_ms: val }),
        });
      } catch (err) {
        showToast(err.message);
      }
    };
    const saveOffsetDebounced = debounce(saveOffset, 80);

    slider.addEventListener("pointerdown", () => { draggingKey = "off-" + o.id; });
    slider.addEventListener("pointerup", () => { draggingKey = null; });
    slider.addEventListener("pointercancel", () => { draggingKey = null; });
    slider.addEventListener("input", () => {
      valEl.textContent = fmtOffset(slider.value);
      saveOffsetDebounced(Number(slider.value));
    });

    for (const btn of item.querySelectorAll(".step-btn")) {
      btn.addEventListener("click", () => {
        const next = Math.max(-2000, Math.min(2000, Number(slider.value) + Number(btn.dataset.d)));
        saveOffset(next);
      });
    }
    list.appendChild(item);
  }
}

async function loadHealth() {
  const grid = $("health-grid");
  grid.innerHTML = '<div class="muted">Checking daemons...</div>';
  try {
    const h = await api("/api/health");
    const rows = [
      {
        name: "OwnTone",
        cls: h.daemons.owntone.running && h.daemons.owntone.api_ok ? "ok" : "bad",
        label: h.daemons.owntone.running
          ? "PID " + h.daemons.owntone.pids[0] + (h.daemons.owntone.ws_ok ? " · WS" : "")
          : "DOWN",
      },
      {
        name: "Soloist (Spotify)",
        cls: h.daemons.soloist.running ? (h.daemons.soloist.ws_ok ? "ok" : "warn") : "bad",
        label: h.daemons.soloist.running
          ? "PID " + h.daemons.soloist.pids[0] + (h.daemons.soloist.ws_ok ? " · WS Live" : " · WS Idle")
          : "DOWN",
      },
      {
        name: "BlackHole Capture",
        cls: h.daemons.blackhole_capture.running ? "ok" : "bad",
        label: h.daemons.blackhole_capture.running
          ? "PID " + h.daemons.blackhole_capture.pids[0] + " · " + ((h.pipeline?.blackhole_sample_rate_hz || 44100) / 1000).toFixed(1) + "k"
          : "DOWN",
      },
      {
        name: "PulseAudio",
        cls: h.daemons.pulseaudio.running ? "ok" : "bad",
        label: h.daemons.pulseaudio.running ? "PID " + h.daemons.pulseaudio.pids[0] : "DOWN",
      },
    ];
    const probe = h.airplay_probe;
    if (probe && probe.status !== "disabled") {
      rows.push({
        name: (probe.label || "AirPlay receiver") + " :" + probe.port,
        cls: probe.ok ? "ok" : "bad",
        label: probe.ok ? "OK · " + probe.latency_ms + " ms" : String(probe.status || "error").toUpperCase(),
      });
    }
    const sync = h.sync_health || {};
    rows.push({
      name: "Sync clock",
      cls: sync.slip_detected ? "warn" : "ok",
      label: sync.slip_detected
        ? "SLIP · resync"
        : "OK" + (sync.auto_pause_idle_sec > 0 ? " · idle " + sync.auto_pause_idle_sec + "s" : ""),
    });
    grid.innerHTML = rows
      .map(
        (r) =>
          '<div class="health-row"><span>' +
          r.name +
          '</span><span class="health-pill mono ' +
          r.cls +
          '">' +
          r.label +
          "</span></div>"
      )
      .join("");
  } catch (err) {
    grid.innerHTML = '<div class="muted">Health check failed: ' + err.message + "</div>";
  }
}

// ---------------------------------------------------------------------------
// Wire UI Events
// ---------------------------------------------------------------------------
const pushMasterVol = debounce(async (v) => {
  try {
    await api("/api/player/volume", { method: "PUT", body: JSON.stringify({ volume: v }) });
  } catch (err) {
    showToast(err.message);
  }
}, 60);

$("master-vol-slider").addEventListener("pointerdown", () => { draggingKey = "master-vol"; });
$("master-vol-slider").addEventListener("pointerup", () => { draggingKey = null; });
$("master-vol-slider").addEventListener("pointercancel", () => { draggingKey = null; });
$("master-vol-slider").addEventListener("input", (e) => {
  const v = Number(e.target.value);
  $("master-vol-val").textContent = v + "%";
  pushMasterVol(v);
});

$("progress-slider").addEventListener("pointerdown", () => { draggingKey = "progress"; });
$("progress-slider").addEventListener("pointerup", () => { draggingKey = null; });
$("progress-slider").addEventListener("change", async (e) => {
  draggingKey = null;
  const dur = currentState?.nowPlaying?.duration_ms || 0;
  if (!dur) return;
  const pos = Math.round((Number(e.target.value) / 1000) * dur);
  try {
    await api("/api/transport/seek", { method: "POST", body: JSON.stringify({ position_ms: pos }) });
  } catch (err) {
    showToast(err.message);
  }
});

$("btn-play").addEventListener("click", async () => {
  try {
    const res = await api("/api/transport/toggle", { method: "POST" });
    if (res.state) renderState(res.state);
  } catch (err) {
    showToast(err.message);
  }
});

// Karaoke panel
const karaokePanel = $("karaoke-panel");
const karaokeChip = $("karaoke-toggle-btn");

function setKaraokePanelOpen(open) {
  if (!karaokePanel || !karaokeChip) return;
  karaokePanel.classList.toggle("hidden", !open);
  karaokeChip.setAttribute("aria-expanded", open ? "true" : "false");
}

karaokeChip?.addEventListener("click", () => {
  const open = karaokePanel?.classList.contains("hidden");
  setKaraokePanelOpen(Boolean(open));
});

async function pushKaraoke(patch) {
  try {
    const res = await api("/api/karaoke", {
      method: "POST",
      body: JSON.stringify(patch),
    });
    if (res.state) renderState(res.state);
    else if (res.karaoke && currentState) {
      renderState({ ...currentState, karaoke: res.karaoke });
    }
    return res;
  } catch (err) {
    showToast(err.message);
    if (currentState) renderKaraoke(currentState);
    throw err;
  }
}

$("karaoke-enabled")?.addEventListener("change", async (e) => {
  const on = e.target.checked;
  try {
    await pushKaraoke({ enabled: on });
    if (on) setKaraokePanelOpen(true);
  } catch {
    e.target.checked = !on;
  }
});

const pushKaraokeVocals = debounce(async (v) => {
  try {
    await pushKaraoke({ vocal_level: v });
  } catch {}
}, 80);

$("karaoke-vocals")?.addEventListener("pointerdown", () => {
  draggingKey = "karaoke-vocals";
});
$("karaoke-vocals")?.addEventListener("pointerup", () => {
  draggingKey = null;
});
$("karaoke-vocals")?.addEventListener("pointercancel", () => {
  draggingKey = null;
});
$("karaoke-vocals")?.addEventListener("input", (e) => {
  const v = Number(e.target.value);
  $("karaoke-vocals-val").textContent = v + "%";
  pushKaraokeVocals(v);
});

for (const btn of document.querySelectorAll(".karaoke-mode-btn")) {
  btn.addEventListener("click", async () => {
    const mode = btn.dataset.mode;
    if (!mode) return;
    try {
      await pushKaraoke({ mode });
    } catch {}
  });
}

$("btn-prev").addEventListener("click", async () => {
  try {
    await api("/api/transport/prev", { method: "POST" });
  } catch (err) {
    showToast(err.message);
  }
});

$("btn-next").addEventListener("click", async () => {
  try {
    await api("/api/transport/next", { method: "POST" });
  } catch (err) {
    showToast(err.message);
  }
});

// Signal Path modal
const openSignalModal = () => $("signal-modal").classList.remove("hidden");
const closeSignalModal = () => $("signal-modal").classList.add("hidden");
$("signal-path-btn").addEventListener("click", openSignalModal);
$("hero-signal-chip").addEventListener("click", openSignalModal);
$("btn-quality")?.addEventListener("click", openSignalModal);
$("close-signal-modal").addEventListener("click", closeSignalModal);
$("signal-modal").addEventListener("click", (e) => {
  if (e.target === $("signal-modal")) closeSignalModal();
});

// Rooms & Speakers bottom sheet (mobile)
const roomsSheet = $("rooms-sheet");
const roomsSheetPanel = roomsSheet?.querySelector(".rooms-sheet-panel");
const roomsBtn = $("btn-rooms");
let roomsSheetDrag = null;

function isMobileViewport() {
  return window.matchMedia("(max-width: 879px)").matches;
}

function openRoomsSheet() {
  if (!roomsSheet || !isMobileViewport()) return;
  roomsSheet.classList.add("open");
  roomsSheet.setAttribute("aria-hidden", "false");
  document.body.classList.add("rooms-sheet-open");
  if (roomsBtn) roomsBtn.setAttribute("aria-expanded", "true");
  if (roomsSheetPanel) {
    roomsSheetPanel.style.transform = "";
    roomsSheetPanel.setAttribute("role", "dialog");
    roomsSheetPanel.setAttribute("aria-modal", "true");
  }
}

function closeRoomsSheet() {
  if (!roomsSheet) return;
  roomsSheet.classList.remove("open");
  roomsSheet.setAttribute("aria-hidden", "true");
  document.body.classList.remove("rooms-sheet-open");
  if (roomsBtn) roomsBtn.setAttribute("aria-expanded", "false");
  if (roomsSheetPanel) {
    roomsSheetPanel.classList.remove("dragging");
    roomsSheetPanel.style.transform = "";
    roomsSheetPanel.removeAttribute("role");
    roomsSheetPanel.removeAttribute("aria-modal");
  }
  roomsSheetDrag = null;
}

roomsBtn?.addEventListener("click", openRoomsSheet);
$("close-rooms-sheet")?.addEventListener("click", closeRoomsSheet);
$("rooms-sheet-backdrop")?.addEventListener("click", closeRoomsSheet);

function onRoomsSheetPointerDown(e) {
  if (!roomsSheet?.classList.contains("open") || !roomsSheetPanel) return;
  if (e.pointerType === "mouse" && e.button !== 0) return;
  roomsSheetDrag = {
    startY: e.clientY,
    lastY: e.clientY,
    moved: false,
  };
  roomsSheetPanel.classList.add("dragging");
  try {
    e.currentTarget.setPointerCapture(e.pointerId);
  } catch {}
}

function onRoomsSheetPointerMove(e) {
  if (!roomsSheetDrag || !roomsSheetPanel) return;
  const dy = Math.max(0, e.clientY - roomsSheetDrag.startY);
  roomsSheetDrag.lastY = e.clientY;
  if (dy > 4) roomsSheetDrag.moved = true;
  roomsSheetPanel.style.transform = "translateY(" + dy + "px)";
}

function onRoomsSheetPointerUp(e) {
  if (!roomsSheetDrag || !roomsSheetPanel) return;
  const dy = Math.max(0, e.clientY - roomsSheetDrag.startY);
  const shouldClose = dy > 110 || (roomsSheetDrag.moved && dy > 56);
  roomsSheetPanel.classList.remove("dragging");
  roomsSheetDrag = null;
  if (shouldClose) {
    closeRoomsSheet();
  } else {
    roomsSheetPanel.style.transform = "";
  }
}

const sheetHandle = $("rooms-sheet-handle");
const sheetHead = roomsSheet?.querySelector(".rooms-sheet-head");
for (const el of [sheetHandle, sheetHead].filter(Boolean)) {
  el.addEventListener("pointerdown", onRoomsSheetPointerDown);
  el.addEventListener("pointermove", onRoomsSheetPointerMove);
  el.addEventListener("pointerup", onRoomsSheetPointerUp);
  el.addEventListener("pointercancel", onRoomsSheetPointerUp);
}

window.addEventListener("resize", () => {
  if (!isMobileViewport()) closeRoomsSheet();
});

// Settings & System drawer
const openDrawer = () => {
  $("diag-drawer").classList.remove("hidden");
  if (currentState) renderOffsets(currentState);
  loadHealth();
};
const closeDrawer = () => $("diag-drawer").classList.add("hidden");
$("drawer-btn").addEventListener("click", openDrawer);
$("open-sync-inline").addEventListener("click", openDrawer);
$("close-diag-drawer").addEventListener("click", closeDrawer);
$("diag-drawer").addEventListener("click", (e) => {
  if (e.target === $("diag-drawer")) closeDrawer();
});
$("refresh-health-btn").addEventListener("click", loadHealth);

$("resync-btn").addEventListener("click", () => runResync($("resync-btn")));
$("slip-resync-btn").addEventListener("click", () => runResync($("slip-resync-btn")));
$("drawer-resync-btn").addEventListener("click", () => runResync($("drawer-resync-btn")));

$("restart-owntone-btn").addEventListener("click", async () => {
  if (!confirm("Restart OwnTone daemon on the Mac mini?")) return;
  const btn = $("restart-owntone-btn");
  btn.disabled = true;
  btn.textContent = "Restarting OwnTone...";
  try {
    await api("/api/actions/restart-owntone", { method: "POST" });
    showToast("OwnTone restarted");
    setTimeout(loadHealth, 2000);
  } catch (err) {
    showToast("Restart failed: " + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Restart OwnTone Daemon";
  }
});

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    closeRoomsSheet();
    closeSignalModal();
    closeDrawer();
    setKaraokePanelOpen(false);
  } else if (e.code === "Space" && e.target === document.body) {
    e.preventDefault();
    $("btn-play").click();
  }
});

// ---------------------------------------------------------------------------
// SSE Live Sync + iOS / PWA wake-up refresh
// ---------------------------------------------------------------------------
function connectSSE() {
  if (eventSource) {
    try {
      eventSource.close();
    } catch {}
  }
  eventSource = new EventSource("/api/events");
  eventSource.addEventListener("state", (ev) => {
    try {
      renderState(JSON.parse(ev.data));
    } catch {}
  });
  eventSource.onerror = () => {
    $("connection-status").textContent = "Reconnecting...";
    const wsDot = $("ws-status-dot");
    if (wsDot) wsDot.className = "ws-status-dot connecting";
  };
}

function sseNeedsReconnect() {
  if (!eventSource) return true;
  // 0 = CONNECTING, 1 = OPEN, 2 = CLOSED — iOS often leaves CLOSED after backgrounding.
  return eventSource.readyState === EventSource.CLOSED;
}

async function refreshStateFromServer() {
  try {
    const st = await api("/api/state", { cache: "no-store" });
    renderState(st);
  } catch {}
}

function wakeRefresh() {
  refreshStateFromServer();
  if (sseNeedsReconnect()) connectSSE();
}

/** Light debounce so visibilitychange + pageshow + focus do not triple-fire. */
function scheduleWakeRefresh() {
  clearTimeout(wakeRefreshTimer);
  wakeRefreshTimer = setTimeout(wakeRefresh, 120);
}

$("album-art").addEventListener("load", onAlbumArtLoad);
$("album-art").addEventListener("error", onAlbumArtError);

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") scheduleWakeRefresh();
});
window.addEventListener("pageshow", scheduleWakeRefresh);
window.addEventListener("focus", scheduleWakeRefresh);

api("/api/state", { cache: "no-store" }).then(renderState).catch(() => {});
connectSSE();
setInterval(updateProgressUI, 500);

