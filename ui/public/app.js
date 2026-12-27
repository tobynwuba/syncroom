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
let presetsEditMode = false;
let editingPresetId = null;
let deleteConfirmPresetId = null;
let pairingOutputId = null;
const pendingOutputIds = new Set();
const speakerErrors = new Map();

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function syncRangeFill(input) {
  if (!input) return;
  const min = Number(input.min || 0);
  const max = Number(input.max || 100);
  const val = Number(input.value || 0);
  const pct = max > min ? Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100)) : 0;
  input.style.setProperty("--range-pct", pct.toFixed(1) + "%");
}

function showToast(msg, durationMs = 2800) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), durationMs);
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
  if (!res.ok) {
    const err = new Error(data?.error || "Request failed (" + res.status + ")");
    err.status = res.status;
    err.code = data?.code || null;
    err.data = data;
    throw err;
  }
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
    syncRangeFill(vocals);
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
    syncRangeFill(slider);
    $("time-elapsed").textContent = fmtTime(pos);
    $("time-duration").textContent = fmtTime(dur);
  } else {
    slider.value = "0";
    syncRangeFill(slider);
    $("time-elapsed").textContent = np.state === "play" ? "LIVE" : "0:00";
    $("time-duration").textContent = "--:--";
  }
}

function renderPresets(st) {
  const activeCount = (st.outputs || []).filter((o) => o.selected).length;
  $("active-count").textContent = activeCount + " of " + (st.outputs || []).length + " active";

  const editBtn = $("edit-presets-btn");
  if (editBtn) {
    editBtn.textContent = presetsEditMode ? "Done" : "Edit";
    editBtn.classList.toggle("hidden", !(st.presets && st.presets.length));
  }

  const container = $("presets-grid");
  container.innerHTML = "";
  const presets = st.presets || [];
  if (presets.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.style.gridColumn = "1 / -1";
    empty.textContent = "No presets yet. Click + New to save a speaker group.";
    container.appendChild(empty);
    return;
  }

  for (const p of presets) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className =
      "preset-pill" +
      (st.activePreset === p.id ? " active" : "") +
      (presetsEditMode ? " editing" : "");
    btn.innerHTML =
      "<span>" +
      escapeHtml(p.label) +
      "</span>" +
      (presetsEditMode
        ? '<span class="preset-edit-tag">Edit</span>'
        : '<span class="preset-dot"></span>');
    btn.addEventListener("click", async () => {
      if (presetsEditMode) {
        openPresetModal(p);
        return;
      }
      try {
        const res = await api("/api/presets/" + encodeURIComponent(p.id), { method: "POST" });
        if (res.state) renderState(res.state);
        showToast("Preset: " + p.label);
      } catch (err) {
        showToast(err.message, 4600);
      }
    });
    container.appendChild(btn);
  }
}

function renderMasterVolume(st) {
  if (draggingKey === "master-vol") return;
  const vol = st.player?.volume ?? 0;
  const slider = $("master-vol-slider");
  slider.value = String(vol);
  syncRangeFill(slider);
  $("master-vol-val").textContent = vol + "%";
}

function renderSpeakers(st) {
  const list = $("speakers-list");
  const outputs = st.outputs || [];

  // Do not wipe DOM while dragging a slider, toggling a speaker, or entering a PIN.
  if (draggingKey && draggingKey.startsWith("spk-")) return;
  if (pendingOutputIds.size > 0) return;
  if (pairingOutputId && list.querySelector(".pair-pin-input")) return;

  list.innerHTML = "";
  if (outputs.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = "No speakers discovered yet. Check OwnTone and Local Network access.";
    list.appendChild(empty);
    return;
  }

  for (const o of outputs) {
    const idStr = String(o.id);
    const card = document.createElement("div");
    card.className = "speaker-card" + (o.selected ? " selected" : "");

    const proto = o.type + (o.format ? " · " + String(o.format).toUpperCase() : "");
    const needsPair = Boolean(o.needs_auth_key || o.requires_auth);
    const isPairing = pairingOutputId === idStr;
    const errMsg = speakerErrors.get(idStr) || null;
    const isBusy = pendingOutputIds.has(idStr);

    card.innerHTML = `
      <div class="speaker-top">
        <div>
          <div class="speaker-name">${escapeHtml(o.name)}</div>
          <div class="speaker-badges">
            <span class="badge">${escapeHtml(proto)}</span>
            <span class="badge offset mono">${escapeHtml(fmtOffset(o.offset_ms))}</span>
            ${needsPair ? '<span class="badge warn">Needs Pairing</span>' : ""}
          </div>
        </div>
        <div class="speaker-actions">
          ${needsPair ? '<button type="button" class="pair-trigger-btn">Pair</button>' : ""}
          <button
            type="button"
            role="switch"
            aria-checked="${o.selected ? "true" : "false"}"
            aria-label="Toggle ${escapeHtml(o.name)}"
            class="speaker-switch"
            ${isBusy ? "disabled" : ""}
          >
            <span class="speaker-switch-rail" aria-hidden="true">
              <span class="speaker-switch-thumb"></span>
            </span>
            <span class="speaker-switch-label">${o.selected ? "On" : "Off"}</span>
          </button>
        </div>
      </div>
      <div class="speaker-vol-row">
        <input class="range spk-range" type="range" min="0" max="100" value="${o.volume ?? 0}" aria-label="${escapeHtml(o.name)} volume" />
        <span class="mono speaker-vol-val">${o.volume ?? 0}%</span>
      </div>
      ${isPairing ? `
        <div class="speaker-pair-row">
          <div class="speaker-pair-copy">Enter the pairing PIN shown on ${escapeHtml(o.name)}:</div>
          <div class="speaker-pair-controls">
            <input type="text" inputmode="numeric" maxlength="8" autocomplete="one-time-code" class="pair-pin-input" placeholder="PIN (e.g. 1234)" aria-label="AirPlay pairing PIN" />
            <button type="button" class="primary-btn pair-submit-btn">Pair &amp; On</button>
            <button type="button" class="pill-btn pair-cancel-btn">Cancel</button>
          </div>
        </div>
      ` : ""}
      ${errMsg ? `
        <div class="speaker-error-banner" role="alert">
          <span>${escapeHtml(errMsg)}</span>
          <button type="button" class="speaker-error-dismiss" aria-label="Dismiss error">&times;</button>
        </div>
      ` : ""}
    `;

    const switchBtn = card.querySelector(".speaker-switch");
    switchBtn.addEventListener("click", async () => {
      const targetSelected = !o.selected;
      pendingOutputIds.add(idStr);
      speakerErrors.delete(idStr);
      switchBtn.disabled = true;
      switchBtn.setAttribute("aria-checked", targetSelected ? "true" : "false");
      switchBtn.querySelector(".speaker-switch-label").textContent = targetSelected ? "On" : "Off";
      try {
        const res = await api("/api/outputs/" + encodeURIComponent(idStr), {
          method: "PUT",
          body: JSON.stringify({ selected: targetSelected }),
        });
        pendingOutputIds.delete(idStr);
        if (pairingOutputId === idStr && targetSelected) pairingOutputId = null;
        if (res.state) renderState(res.state);
      } catch (err) {
        pendingOutputIds.delete(idStr);
        speakerErrors.set(idStr, err.message);
        if (err.code === "needs_pairing") {
          pairingOutputId = idStr;
        }
        if (err.data?.state) {
          renderState(err.data.state);
        } else if (currentState) {
          renderSpeakers(currentState);
        }
        showToast(err.message, 5000);
      }
    });

    const pairTrigger = card.querySelector(".pair-trigger-btn");
    if (pairTrigger) {
      pairTrigger.addEventListener("click", () => {
        pairingOutputId = pairingOutputId === idStr ? null : idStr;
        renderSpeakers(currentState || st);
        const pinInput = list.querySelector(".pair-pin-input");
        if (pinInput) pinInput.focus();
      });
    }

    const pairCancel = card.querySelector(".pair-cancel-btn");
    if (pairCancel) {
      pairCancel.addEventListener("click", () => {
        pairingOutputId = null;
        renderSpeakers(currentState || st);
      });
    }

    const pairSubmit = card.querySelector(".pair-submit-btn");
    const pinInput = card.querySelector(".pair-pin-input");
    if (pairSubmit && pinInput) {
      const submitPin = async () => {
        const pin = pinInput.value.trim();
        if (!pin) {
          showToast("Enter the PIN shown on " + o.name, 3200);
          pinInput.focus();
          return;
        }
        pairSubmit.disabled = true;
        pairSubmit.textContent = "Pairing...";
        speakerErrors.delete(idStr);
        try {
          const res = await api("/api/outputs/" + encodeURIComponent(idStr), {
            method: "PUT",
            body: JSON.stringify({ pin, select: true }),
          });
          pairingOutputId = null;
          if (res.state) renderState(res.state);
          showToast("Paired " + o.name);
        } catch (err) {
          pairSubmit.disabled = false;
          pairSubmit.textContent = "Pair & On";
          speakerErrors.set(idStr, err.message);
          if (err.data?.state) currentState = err.data.state;
          showToast(err.message, 5000);
        }
      };
      pairSubmit.addEventListener("click", submitPin);
      pinInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          submitPin();
        }
      });
    }

    const dismissErr = card.querySelector(".speaker-error-dismiss");
    if (dismissErr) {
      dismissErr.addEventListener("click", () => {
        speakerErrors.delete(idStr);
        renderSpeakers(currentState || st);
      });
    }

    const slider = card.querySelector(".spk-range");
    syncRangeFill(slider);
    const valEl = card.querySelector(".speaker-vol-val");
    const pushVol = debounce(async (v) => {
      try {
        await api("/api/outputs/" + encodeURIComponent(idStr), {
          method: "PUT",
          body: JSON.stringify({ volume: v }),
        });
      } catch (err) {
        showToast(err.message, 4200);
      }
    }, 60);

    slider.addEventListener("pointerdown", () => { draggingKey = "spk-" + idStr; });
    slider.addEventListener("pointerup", () => { draggingKey = null; });
    slider.addEventListener("pointercancel", () => { draggingKey = null; });
    slider.addEventListener("input", () => {
      syncRangeFill(slider);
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
    syncRangeFill(slider);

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
      syncRangeFill(slider);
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
  syncRangeFill(e.target);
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
  const devInput = $("device-name-input");
  if (devInput && document.activeElement !== devInput) {
    devInput.value = currentState?.spotify?.device_name || "";
  }
  const devStatus = $("device-name-status");
  if (devStatus) { devStatus.textContent = ""; devStatus.classList.add("hidden"); }
  if (currentState) renderOffsets(currentState);
  loadHealth();
};
const closeDrawer = () => $("diag-drawer").classList.add("hidden");
$("drawer-btn").addEventListener("click", openDrawer);
$("open-sync-inline").addEventListener("click", openDrawer);
$("close-diag-drawer").addEventListener("click", closeDrawer);
$("diag-drawer").addEventListener("click", (e) => {
  if (e.target === $("diag-drawer")) closeDrawer();
    closePresetModal();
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
// Preset Editor Modal (Create / Edit / Delete)
// ---------------------------------------------------------------------------
function renderPresetSpeakerChecklist(selectedNames) {
  const list = $("preset-speakers-list");
  list.innerHTML = "";
  const outputs = currentState?.outputs || [];
  const selectedSet = new Set(
    (selectedNames || []).includes("*")
      ? outputs.map((o) => String(o.name).toLowerCase())
      : (selectedNames || []).map((n) => String(n).toLowerCase())
  );

  const seen = new Set();
  const entries = [];
  for (const o of outputs) {
    seen.add(String(o.name).toLowerCase());
    entries.push({ name: o.name, meta: o.type || "Speaker", checked: selectedSet.has(String(o.name).toLowerCase()) });
  }
  for (const raw of selectedNames || []) {
    if (raw === "*") continue;
    const key = String(raw).toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      entries.push({ name: raw, meta: "Offline", checked: true });
    }
  }

  if (entries.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = "No speakers discovered yet.";
    list.appendChild(empty);
    return;
  }

  for (const entry of entries) {
    const row = document.createElement("label");
    row.className = "preset-speaker-option";
    row.innerHTML = `
      <span class="preset-speaker-left">
        <input type="checkbox" value="${escapeHtml(entry.name)}" ${entry.checked ? "checked" : ""} />
        <span>${escapeHtml(entry.name)}</span>
      </span>
      <span class="badge">${escapeHtml(entry.meta)}</span>
    `;
    list.appendChild(row);
  }
}

function openPresetModal(preset = null) {
  editingPresetId = preset ? preset.id : null;
  deleteConfirmPresetId = null;
  $("preset-modal-title").textContent = preset ? "Edit Preset" : "New Preset";
  $("preset-name-input").value = preset ? preset.label : "";
  $("preset-save-btn").textContent = preset ? "Save Changes" : "Save Preset";
  const delBtn = $("preset-delete-btn");
  delBtn.textContent = "Delete";
  delBtn.classList.toggle("hidden", !preset);
  $("preset-form-error").classList.add("hidden");
  $("preset-form-error").textContent = "";

  const initialNames = preset
    ? (preset.output_names || [])
    : (currentState?.outputs || []).filter((o) => o.selected).map((o) => o.name);
  renderPresetSpeakerChecklist(initialNames);
  $("preset-modal").classList.remove("hidden");
  $("preset-name-input").focus();
}

function closePresetModal() {
  $("preset-modal").classList.add("hidden");
  editingPresetId = null;
  deleteConfirmPresetId = null;
}

$("new-preset-btn")?.addEventListener("click", () => openPresetModal(null));
$("edit-presets-btn")?.addEventListener("click", () => {
  presetsEditMode = !presetsEditMode;
  if (currentState) renderPresets(currentState);
});
$("close-preset-modal")?.addEventListener("click", closePresetModal);
$("preset-cancel-btn")?.addEventListener("click", closePresetModal);
$("preset-modal")?.addEventListener("click", (e) => {
  if (e.target === $("preset-modal")) closePresetModal();
});

$("preset-use-active-btn")?.addEventListener("click", () => {
  const activeNames = (currentState?.outputs || []).filter((o) => o.selected).map((o) => o.name);
  renderPresetSpeakerChecklist(activeNames);
});

$("preset-select-all-btn")?.addEventListener("click", () => {
  for (const cb of $("preset-speakers-list").querySelectorAll('input[type="checkbox"]')) {
    cb.checked = true;
  }
});

$("preset-delete-btn")?.addEventListener("click", async () => {
  if (!editingPresetId) return;
  const delBtn = $("preset-delete-btn");
  if (deleteConfirmPresetId !== editingPresetId) {
    deleteConfirmPresetId = editingPresetId;
    delBtn.textContent = "Click again to delete";
    return;
  }
  delBtn.disabled = true;
  try {
    const res = await api("/api/presets/" + encodeURIComponent(editingPresetId), { method: "DELETE" });
    closePresetModal();
    if (res.state) renderState(res.state);
    showToast("Preset deleted");
  } catch (err) {
    $("preset-form-error").textContent = err.message;
    $("preset-form-error").classList.remove("hidden");
  } finally {
    delBtn.disabled = false;
  }
});

$("preset-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = $("preset-form-error");
  errEl.classList.add("hidden");
  const label = $("preset-name-input").value.trim();
  const outputs = Array.from(
    $("preset-speakers-list").querySelectorAll('input[type="checkbox"]:checked')
  ).map((cb) => cb.value);

  if (!label) {
    errEl.textContent = "Enter a preset name.";
    errEl.classList.remove("hidden");
    return;
  }
  if (outputs.length === 0) {
    errEl.textContent = "Select at least one speaker.";
    errEl.classList.remove("hidden");
    return;
  }

  const saveBtn = $("preset-save-btn");
  saveBtn.disabled = true;
  try {
    const endpoint = editingPresetId
      ? "/api/presets/" + encodeURIComponent(editingPresetId)
      : "/api/presets";
    const method = editingPresetId ? "PUT" : "POST";
    const res = await api(endpoint, {
      method,
      body: JSON.stringify({ label, outputs }),
    });
    closePresetModal();
    if (res.state) renderState(res.state);
    showToast(editingPresetId ? "Updated preset: " + label : "Created preset: " + label);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove("hidden");
  } finally {
    saveBtn.disabled = false;
  }
});


$("device-name-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("device-name-input");
  const btn = $("save-device-name-btn");
  const statusEl = $("device-name-status");
  const name = (input?.value || "").trim();
  if (!name) {
    if (statusEl) { statusEl.textContent = "Enter a device name."; statusEl.classList.remove("hidden"); }
    return;
  }
  btn.disabled = true;
  btn.textContent = "Saving...";
  if (statusEl) { statusEl.textContent = ""; statusEl.classList.add("hidden"); }
  try {
    const res = await api("/api/settings/device-name", {
      method: "PUT",
      body: JSON.stringify({ device_name: name }),
    });
    if (res.state) renderState(res.state);
    const msg = res.warning || (res.soloist_restarted
      ? "Updated Spotify name to " + res.device_name + " and restarted Soloist."
      : "Saved Spotify name: " + res.device_name);
    if (statusEl) { statusEl.textContent = msg; statusEl.classList.remove("hidden"); }
    showToast(msg, 4200);
  } catch (err) {
    if (statusEl) { statusEl.textContent = err.message; statusEl.classList.remove("hidden"); }
    showToast(err.message, 4600);
  } finally {
    btn.disabled = false;
    btn.textContent = "Save";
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

