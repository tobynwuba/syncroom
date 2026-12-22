import { SimpleWS } from "./simple-ws.mjs";

const seenSoloistTypes = new Set();

export function extractArtwork(obj) {
  if (!obj || typeof obj !== "object") return null;
  const direct =
    obj.artwork_url ||
    obj.image_url ||
    obj.cover_url ||
    obj.album_art_url ||
    obj.image ||
    obj.artwork;
  if (typeof direct === "string" && direct.length > 0) return direct;
  const images = obj.images || obj.album?.images;
  if (Array.isArray(images) && images.length > 0) {
    const first = images[0];
    return typeof first === "string" ? first : first?.url || null;
  }
  return null;
}

export function extractArtists(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (typeof obj.artist === "string" && obj.artist) return obj.artist;
  if (typeof obj.artist_name === "string" && obj.artist_name) return obj.artist_name;
  if (Array.isArray(obj.artists) && obj.artists.length > 0) {
    return obj.artists
      .map((a) => (typeof a === "string" ? a : a?.name || ""))
      .filter(Boolean)
      .join(", ");
  }
  return null;
}

export function pickSoloistCover(covers) {
  if (!Array.isArray(covers) || covers.length === 0) return null;
  const preferred = ["large", "xlarge", "default", "small"];
  for (const sz of preferred) {
    const found = covers.find((c) => c?.size === sz && c?.url);
    if (found) return found.url;
  }
  return covers[0]?.url || null;
}

/**
 * Normalize a Soloist WebSocket message into state.spotify Now Playing fields.
 * Idle auto-pause is triggered via onAfterUpdate (typically tickIdleController).
 */
export function handleSoloistMessage(raw, { state, log, broadcastState, onAfterUpdate } = {}) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  const typeKey = msg.type || msg.event || Object.keys(msg).sort().join(",");
  if (!seenSoloistTypes.has(typeKey)) {
    seenSoloistTypes.add(typeKey);
    log("[SoloistWS] Observed message shape:", typeKey);
  }

  const sp = state.spotify;
  sp.lastEventAt = Date.now();

  const data = msg.data && typeof msg.data === "object" ? msg.data : msg;
  const track = data.item || data.track || data.current_track || data.metadata || data;
  const dec = track?.decorations || null;

  if (typeof data.active === "boolean") {
    sp.active = data.active;
    sp.activeKnown = true;
  }
  if (typeof data.is_active === "boolean") {
    sp.active = data.is_active;
    sp.activeKnown = true;
  }
  if (typeof data.device_name === "string" && data.device_name) {
    sp.device_name = data.device_name;
  }
  if (typeof data.volume === "number") sp.volume = data.volume;
  if (data.audio_quality) sp.audio_quality = data.audio_quality;

  const statusStr = typeof data.status === "string" ? data.status : typeof data.state === "string" ? data.state : null;
  if (statusStr) {
    const s = statusStr.toLowerCase();
    if (s === "playing" || s === "play") {
      sp.playing = true;
      sp.paused = false;
    } else if (s === "paused" || s === "pause") {
      sp.playing = false;
      sp.paused = true;
    } else if (s === "stopped" || s === "inactive" || s === "idle") {
      sp.playing = false;
      sp.paused = false;
    }
  } else if (typeof data.is_playing === "boolean") {
    sp.playing = data.is_playing;
    sp.paused = !data.is_playing;
  }

  // Soloist v2 decorations schema + generic fallbacks
  const title = dec?.identity?.name || track?.title || track?.name || track?.track_name;
  if (typeof title === "string" && title.length > 0) {
    sp.title = title;
  }

  const creators = Array.isArray(dec?.creators)
    ? dec.creators.map((c) => c?.entity?.decorations?.identity?.name || c?.name || "").filter(Boolean).join(", ")
    : null;
  const artist = creators || extractArtists(track) || extractArtists(data);
  if (artist) sp.artist = artist;

  const album =
    dec?.parent?.entity?.decorations?.identity?.name ||
    (typeof track?.album === "string"
      ? track.album
      : track?.album?.name || track?.album_name || track?.album_title);
  if (typeof album === "string" && album.length > 0) sp.album = album;

  const art =
    pickSoloistCover(dec?.visual_identity?.cover) ||
    extractArtwork(track) ||
    extractArtwork(data);

  // Prefer stable ids; fall back to title so a bare metadata event still
  // counts as a track change and does not keep the previous cover.
  const trackKey =
    (typeof track?.uri === "string" && track.uri) ||
    (track?.id != null && String(track.id)) ||
    (track?.track_id != null && String(track.track_id)) ||
    (typeof title === "string" && title) ||
    null;

  if (trackKey && trackKey !== sp.track_key) {
    sp.track_key = trackKey;
    if (!art) {
      // New track without artwork yet — never show the previous cover.
      sp.artwork_url = null;
    }
  }
  if (art) sp.artwork_url = art;

  const dur = dec?.playback?.duration_ms ?? track?.duration_ms ?? data.duration_ms ?? track?.length_ms;
  if (typeof dur === "number") sp.duration_ms = dur;

  const pos = data.position?.position_ms ?? data.position_ms ?? track?.position_ms ?? data.progress_ms;
  if (typeof pos === "number") {
    sp.position_ms = pos;
    sp.position_updated_at = data.position?.timestamp_ms || Date.now();
  }

  if (typeof track?.uri === "string") sp.uri = track.uri;
  if (typeof data.options?.shuffle === "boolean") sp.shuffle = data.options.shuffle;
  if (typeof data.options?.repeat === "string") sp.repeat = data.options.repeat;

  broadcastState();
  if (onAfterUpdate) onAfterUpdate();
}

/**
 * Soloist WebSocket client with Now Playing metadata normalization.
 */
export function createSoloistClient({
  host,
  port,
  state,
  log,
  broadcastState,
  onAfterUpdate,
}) {
  function onMessage(raw) {
    handleSoloistMessage(raw, { state, log, broadcastState, onAfterUpdate });
  }

  const soloistWS = new SimpleWS({
    name: "SoloistWS",
    host,
    port,
    path: "/",
    log,
    onOpen: () => {
      state.spotify.connected = true;
      broadcastState();
    },
    onMessage,
    onClose: () => {
      state.spotify.connected = false;
      state.spotify.playing = false;
      broadcastState();
    },
  });

  function sendSoloistCommand(command, extra = {}) {
    if (!soloistWS.connected) return false;
    return soloistWS.sendJSON({ type: "command", command, ...extra });
  }

  return {
    soloistWS,
    handleSoloistMessage: onMessage,
    sendSoloistCommand,
  };
}
