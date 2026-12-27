import { proxyExternalArtworkUrl } from "./artwork-proxy.mjs";
import { normalizeOutputName } from "./config.mjs";

/**
 * True when an OwnTone output is this Mac's own AirPlay / AirPlay 2 receiver.
 * Handles straight vs curly apostrophes and mDNS duplicate suffixes like "(2)".
 */
export function isSelfAirPlayOutput(output, localMacNames = []) {
  if (!output || !localMacNames || localMacNames.length === 0) return false;
  const type = String(output.type || "");
  if (type !== "AirPlay" && type !== "AirPlay 2") return false;
  const norm = normalizeOutputName(output.name);
  if (!norm) return false;
  const stripped = norm.replace(/\s*\(\d+\)$/, "");
  for (const raw of localMacNames) {
    const candidate = normalizeOutputName(raw);
    if (!candidate) continue;
    if (norm === candidate || stripped === candidate) return true;
  }
  return false;
}

/**
 * Filter out this Mac's own AirPlay receiver unless it is already selected.
 */
export function filterVisibleOutputs(outputs, { hideSelfAirPlay = true, localMacNames = [] } = {}) {
  const list = Array.isArray(outputs) ? outputs : [];
  if (!hideSelfAirPlay || !localMacNames || localMacNames.length === 0) return list;
  return list.filter((o) => o.selected || !isSelfAirPlayOutput(o, localMacNames));
}

/**
 * True when an AirPlay output is a Mac (another computer, or this one).
 * Macs advertise themselves as AirPlay receivers and usually need pairing.
 */
export function isComputerAirPlayOutput(output) {
  const type = String(output?.type || "");
  if (type !== "AirPlay" && type !== "AirPlay 2") return false;
  const norm = normalizeOutputName(output?.name).replace(/\s*\(\d+\)$/, "");
  return /\b(macbook|imac|mac mini|mac studio|mac pro)\b/.test(norm);
}

/** True when OwnTone says this receiver still needs AirPlay pairing. */
export function isUnpairedOutput(output) {
  return Boolean(output?.requires_auth || output?.needs_auth_key);
}

function isAirPlayType(output) {
  const type = String(output?.type || "");
  return type === "AirPlay" || type === "AirPlay 2";
}

/**
 * Outputs the default "All Speakers" wildcard selects:
 * one entry per physical speaker, preferring AirPlay when the same speaker
 * also appears over Chromecast, and skipping receivers that still need
 * pairing and other computers' AirPlay receivers. Those stay available for
 * custom presets, which list speakers by name.
 */
export function defaultAllSpeakersOutputs(outputs) {
  const list = Array.isArray(outputs) ? outputs : [];
  const candidates = list.filter((o) => !isUnpairedOutput(o) && !isComputerAirPlayOutput(o));
  const chosen = new Map();
  for (const o of candidates) {
    const key = normalizeOutputName(o.name);
    const prev = chosen.get(key);
    if (!prev || (!isAirPlayType(prev) && isAirPlayType(o))) chosen.set(key, o);
  }
  const keep = new Set([...chosen.values()].map((o) => String(o.id)));
  return list.filter((o) => keep.has(String(o.id)));
}

/** Resolve preset output names to the ids OwnTone currently reports. */
export function resolvePresets(outputs, presetConfig) {
  const list = Array.isArray(outputs) ? outputs : [];
  const byName = new Map();
  for (const o of list) {
    const key = String(o.name).toLowerCase();
    const prev = byName.get(key);
    // Same name over two protocols: prefer the AirPlay entry.
    if (!prev || (!isAirPlayType(prev) && isAirPlayType(o))) byName.set(key, o);
  }
  const resolved = {};
  for (const [id, p] of Object.entries(presetConfig || {})) {
    const rawOutputs = Array.isArray(p?.outputs) ? p.outputs : [];
    const isWildcard = rawOutputs.includes("*");
    const ids = isWildcard
      ? defaultAllSpeakersOutputs(list).map((o) => String(o.id))
      : rawOutputs
          .map((n) => byName.get(String(n).toLowerCase())?.id)
          .filter((v) => v !== undefined && v !== null)
          .map(String);
    resolved[id] = {
      label: p.label,
      outputs: ids,
      output_names: rawOutputs,
      wildcard: isWildcard,
    };
  }
  return resolved;
}

export function detectActivePreset(outputs, presetConfig) {
  const selectedIds = outputs
    .filter((o) => o.selected)
    .map((o) => String(o.id))
    .sort();
  for (const [key, preset] of Object.entries(resolvePresets(outputs, presetConfig))) {
    const target = [...preset.outputs].sort();
    if (
      target.length === selectedIds.length &&
      target.every((id, idx) => id === selectedIds[idx])
    ) {
      return key;
    }
  }
  return "custom";
}

/**
 * Build the SSE /api/state payload from OwnTone + Soloist application state.
 */
export function buildUnifiedState({
  state,
  connectDeviceName,
  presetConfig,
  currentQueueItem,
  isPipeItem,
  syncHealthPayload,
  karaokeSnapshot = null,
  hideSelfAirPlay = true,
  localMacNames = [],
}) {
  const ot = state.owntone;
  const sp = state.spotify;
  const visibleOutputs = filterVisibleOutputs(ot.outputs, { hideSelfAirPlay, localMacNames });
  const item = currentQueueItem();
  const isPipe = isPipeItem(item);

  let nowPlaying;
  if (sp.connected && (sp.active || sp.title)) {
    nowPlaying = {
      source: "spotify",
      title: sp.title || "Spotify Connect",
      artist: sp.artist || sp.device_name || connectDeviceName,
      album: sp.album || "",
      artwork_url: proxyExternalArtworkUrl(sp.artwork_url),
      duration_ms: sp.duration_ms || 0,
      position_ms: sp.position_ms || 0,
      position_updated_at: sp.position_updated_at || Date.now(),
      state: sp.playing ? "play" : sp.paused ? "pause" : ot.player?.state || "stop",
      audio_quality: sp.audio_quality || null,
      device_name: sp.device_name || connectDeviceName,
      can_seek: Boolean(sp.duration_ms > 0),
      can_skip: true,
    };
  } else if (item && !isPipe) {
    nowPlaying = {
      source: "owntone",
      title: item.title || "Unknown Track",
      artist:
        item.artist && item.artist !== "Unknown artist"
          ? item.artist
          : "Local Library",
      album:
        item.album && item.album !== "Unknown album"
          ? item.album
          : "",
      artwork_url: item.artwork_url
        ? "/api/artwork?path=" + encodeURIComponent(item.artwork_url)
        : null,
      duration_ms: ot.player?.item_length_ms || item.length_ms || 0,
      position_ms: ot.player?.item_progress_ms || 0,
      position_updated_at: ot.lastUpdated || Date.now(),
      state: ot.player?.state || "stop",
      audio_quality: item.samplerate
        ? {
            tier: item.type || "local",
            sample_rate_hz: item.samplerate,
          }
        : null,
      device_name: "OwnTone Library",
      can_seek: Boolean((ot.player?.item_length_ms || item.length_ms || 0) > 0),
      can_skip: ot.queue.length > 1,
    };
  } else {
    nowPlaying = {
      source: isPipe ? "spotify-pipe" : "idle",
      title: isPipe ? "Spotify Connect Stream" : "Nothing Playing",
      artist: isPipe
        ? sp.connected
          ? "Ready on " + connectDeviceName
          : connectDeviceName + " (Spotify)"
        : "Pick " + connectDeviceName + " in Spotify",
      album: isPipe ? "Live FIFO -> OwnTone 29.4" : "",
      artwork_url: null,
      duration_ms: 0,
      position_ms: 0,
      position_updated_at: ot.lastUpdated || Date.now(),
      state: ot.player?.state || "stop",
      audio_quality: null,
      device_name: connectDeviceName,
      can_seek: false,
      can_skip: sp.connected,
    };
  }

  const selectedOutputs = visibleOutputs.filter((o) => o.selected);
  const sampleRateHz = state.pipeline.blackhole_sample_rate_hz || 44100;
  const sampleRateLabel = (sampleRateHz / 1000).toFixed(1) + " kHz";
  const isBitClean = sampleRateHz === 44100;
  const isPlaying = nowPlaying.state === "play";

  const signalPath = {
    quality: !isPlaying ? "idle" : isBitClean ? "bit-clean" : "resampled",
    label: !isPlaying
      ? "Standby · " + sampleRateLabel
      : isBitClean
      ? "Lossless Path · 44.1 kHz"
      : "Resampled · " + sampleRateLabel,
    sample_rate_hz: sampleRateHz,
    nodes: [
      {
        stage: "Source",
        title:
          nowPlaying.source === "owntone"
            ? "OwnTone Local Library"
            : "Spotify Connect (" + connectDeviceName + ")",
        detail:
          nowPlaying.audio_quality?.tier
            ? String(nowPlaying.audio_quality.tier)
            : nowPlaying.source === "owntone"
            ? item?.type?.toUpperCase() || "PCM"
            : "44.1 kHz 16-bit PCM",
        status: isPlaying ? "ok" : "idle",
      },
      ...(nowPlaying.source !== "owntone"
        ? [
            {
              stage: "Receiver",
              title: "Spotify Soloist",
              detail: sp.connected ? "WS Telemetry Live" : "Audio Active · WS Standby",
              status: isPlaying ? "ok" : "idle",
            },
            {
              stage: "Virtual Bus",
              title: "BlackHole 2ch",
              detail: isBitClean
                ? "44.1 kHz Native (Zero SRC)"
                : sampleRateLabel + " (SRC Active)",
              status: isBitClean ? "ok" : "warn",
            },
          ]
        : []),
      ...(() => {
        const k = karaokeSnapshot;
        if (!k || !k.enabled) return [];
        const detail =
          k.status === "active"
            ? "Live · vocals " +
              k.vocal_level +
              "% · " +
              (k.latency_label || ("+" + (k.latency_ms || 0) + " ms"))
            : k.status === "loading"
              ? "Loading model…"
              : k.status === "unavailable"
                ? k.hint || "Unavailable"
                : k.error || String(k.status || "on");
        return [
          {
            stage: "Karaoke",
            title: "Vocal removal (" + (k.mode === "mdx_kara" ? "Studio" : "Fast") + ")",
            detail,
            status:
              k.status === "active"
                ? "ok"
                : k.status === "loading"
                  ? "warn"
                  : k.status === "off"
                    ? "idle"
                    : "error",
          },
        ];
      })(),
      {
        stage: "Sync Engine",
        title: "OwnTone " + (ot.config?.version || "29.4"),
        detail: isPipe ? "FIFO Pipe · Multi-Protocol Clock" : "Direct Output",
        status: ot.connected ? "ok" : "error",
      },
      ...selectedOutputs.map((o) => ({
        stage: "Speaker",
        title: o.name,
        detail:
          o.type +
          " · " +
          String(o.format || "pcm").toUpperCase() +
          " · " +
          (o.offset_ms > 0 ? "+" : "") +
          o.offset_ms +
          " ms",
        status: isPlaying ? "ok" : "idle",
        output_id: o.id,
      })),
    ],
  };

  return {
    timestamp: Date.now(),
    activePreset: detectActivePreset(visibleOutputs, presetConfig),
    presets: Object.entries(resolvePresets(visibleOutputs, presetConfig)).map(([id, p]) => ({
      id,
      label: p.label,
      outputs: p.outputs,
      output_names: p.output_names,
      wildcard: p.wildcard,
    })),
    outputs: visibleOutputs,
    player: ot.player,
    nowPlaying,
    spotify: {
      connected: sp.connected,
      active: sp.active,
      playing: sp.playing,
      device_name: sp.device_name,
      volume: sp.volume,
      audio_quality: sp.audio_quality,
    },
    owntone: {
      connected: ot.connected,
      wsConnected: ot.wsConnected,
      version: ot.config?.version || "29.4",
    },
    signalPath,
    sync_health: syncHealthPayload(),
    karaoke: karaokeSnapshot || {
      enabled: false,
      vocal_level: 100,
      mode: "umx",
      status: "off",
      available: false,
      latency_ms: null,
      latency_label: null,
      provider: null,
      worker_pid: null,
      error: null,
      hint: null,
      modes: [],
    },
  };
}
