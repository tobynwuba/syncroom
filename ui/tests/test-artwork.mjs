#!/usr/bin/env node
/**
 * Artwork checks: Soloist track-change clearing, Safari applyAlbumArt races,
 * and /api/artwork URL allowlist validation.
 * Run: node ui/tests/test-artwork.mjs
 */
import {
  handleSoloistMessage,
  state,
  buildUnifiedState,
  isAllowedArtworkUrl,
  proxyExternalArtworkUrl,
} from "../server.mjs";

let failed = 0;

function assert(cond, msg) {
  if (!cond) {
    failed += 1;
    console.error("FAIL:", msg);
  } else {
    console.log("ok:", msg);
  }
}

function resetSpotify() {
  const sp = state.spotify;
  sp.connected = true;
  sp.active = true;
  sp.activeKnown = true;
  sp.playing = true;
  sp.paused = false;
  sp.title = null;
  sp.artist = null;
  sp.album = null;
  sp.artwork_url = null;
  sp.duration_ms = 0;
  sp.position_ms = 0;
  sp.position_updated_at = null;
  sp.uri = null;
  sp.track_key = null;
  sp.lastEventAt = null;
}

function soloistTrackMsg({ uri, title, artist, album, artwork, covers }) {
  const track = {
    uri,
    title,
    name: title,
    artist,
    album,
  };
  if (artwork) track.artwork_url = artwork;
  if (covers) {
    track.decorations = {
      identity: { name: title },
      visual_identity: { cover: covers },
    };
  }
  return JSON.stringify({
    type: "playback",
    data: {
      active: true,
      status: "playing",
      item: track,
    },
  });
}

function proxied(url) {
  return "/api/artwork?url=" + encodeURIComponent(url);
}

// ---------------------------------------------------------------------------
// Soloist track-change artwork clearing
// ---------------------------------------------------------------------------
resetSpotify();

handleSoloistMessage(
  soloistTrackMsg({
    uri: "spotify:track:aaa",
    title: "Track A",
    artist: "Artist A",
    album: "Album A",
    artwork: "https://i.scdn.co/image/cover-a",
  })
);
assert(state.spotify.artwork_url === "https://i.scdn.co/image/cover-a", "track A sets artwork_url");
assert(state.spotify.track_key === "spotify:track:aaa", "track A sets track_key from uri");
assert(
  buildUnifiedState().nowPlaying.artwork_url === proxied("https://i.scdn.co/image/cover-a"),
  "unified state proxies track A cover through /api/artwork?url="
);

handleSoloistMessage(
  soloistTrackMsg({
    uri: "spotify:track:bbb",
    title: "Track B",
    artist: "Artist B",
    album: "Album B",
  })
);
assert(state.spotify.title === "Track B", "track B title applied");
assert(state.spotify.artwork_url === null, "track B without art clears previous artwork_url");
assert(state.spotify.track_key === "spotify:track:bbb", "track B updates track_key");
assert(buildUnifiedState().nowPlaying.artwork_url === null, "unified state clears cover on track B");

handleSoloistMessage(
  soloistTrackMsg({
    uri: "spotify:track:bbb",
    title: "Track B",
    artist: "Artist B",
    album: "Album B",
    covers: [
      { size: "small", url: "https://i.scdn.co/image/cover-b-small" },
      { size: "large", url: "https://i.scdn.co/image/cover-b" },
    ],
  })
);
assert(
  state.spotify.artwork_url === "https://i.scdn.co/image/cover-b",
  "decorations.covers update artwork_url (prefer large)"
);
assert(
  buildUnifiedState().nowPlaying.artwork_url === proxied("https://i.scdn.co/image/cover-b"),
  "unified state shows proxied track B cover after decorations"
);

handleSoloistMessage(
  soloistTrackMsg({
    uri: "spotify:track:bbb",
    title: "Track B",
    artist: "Artist B",
    album: "Album B",
  })
);
assert(
  state.spotify.artwork_url === "https://i.scdn.co/image/cover-b",
  "same-track event without art keeps existing artwork_url"
);

resetSpotify();
handleSoloistMessage(
  soloistTrackMsg({
    title: "Only Title A",
    artwork: "https://i.scdn.co/image/title-a",
  })
);
assert(state.spotify.track_key === "Only Title A", "falls back to title for track_key");
handleSoloistMessage(soloistTrackMsg({ title: "Only Title B" }));
assert(state.spotify.artwork_url === null, "title-only track change clears stale artwork");

assert(
  proxyExternalArtworkUrl("https://i.scdn.co/image/x") === proxied("https://i.scdn.co/image/x"),
  "proxyExternalArtworkUrl wraps Spotify CDN URLs"
);
assert(
  proxyExternalArtworkUrl("/api/artwork?path=%2Fartwork%2F1") === "/api/artwork?path=%2Fartwork%2F1",
  "proxyExternalArtworkUrl leaves relative OwnTone proxy paths alone"
);
assert(proxyExternalArtworkUrl(null) === null, "proxyExternalArtworkUrl(null) is null");

// ---------------------------------------------------------------------------
// /api/artwork URL allowlist
// ---------------------------------------------------------------------------
assert(isAllowedArtworkUrl("https://i.scdn.co/image/ab67616d0000b273"), "allow i.scdn.co");
assert(
  isAllowedArtworkUrl("https://mosaic.scdn.co/640/ab67616d0000b273"),
  "allow mosaic.scdn.co"
);
assert(
  isAllowedArtworkUrl("https://image-cdn-ak.spotifycdn.com/image/ab67616d0000b273"),
  "allow image-cdn-ak.spotifycdn.com"
);
assert(
  isAllowedArtworkUrl("https://image-cdn-fa.spotifycdn.com/image/ab67616d0000b273"),
  "allow image-cdn-fa.spotifycdn.com"
);
assert(isAllowedArtworkUrl("http://i.scdn.co/image/x") === false, "reject http://");
assert(isAllowedArtworkUrl("https://localhost/image/x") === false, "reject localhost");
assert(isAllowedArtworkUrl("https://127.0.0.1/image/x") === false, "reject 127.0.0.1");
assert(isAllowedArtworkUrl("https://169.254.169.254/latest/meta-data") === false, "reject link-local metadata IP");
assert(isAllowedArtworkUrl("https://evil.example.com/image/x") === false, "reject arbitrary domains");
assert(isAllowedArtworkUrl("ftp://i.scdn.co/image/x") === false, "reject non-https schemes");
assert(isAllowedArtworkUrl("https://scdn.co/image/x") === false, "reject bare scdn.co (not a subdomain allow)");
assert(isAllowedArtworkUrl("not a url") === false, "reject malformed URLs");
assert(isAllowedArtworkUrl("") === false, "reject empty string");

// ---------------------------------------------------------------------------
// Safari applyAlbumArt race / memory-cache hit (mock DOM)
// ---------------------------------------------------------------------------
function createClassList(initial) {
  const set = new Set(initial || []);
  return {
    contains: (c) => set.has(c),
    add: (c) => {
      set.add(c);
    },
    remove: (c) => {
      set.delete(c);
    },
    _set: set,
  };
}

function installMockDom() {
  const artImg = {
    _srcAttr: null,
    complete: false,
    naturalWidth: 0,
    classList: createClassList(["hidden"]),
    getAttribute(name) {
      return name === "src" ? this._srcAttr : null;
    },
    removeAttribute(name) {
      if (name === "src") this._srcAttr = null;
    },
    set src(value) {
      this._srcAttr = value;
      // Tests control complete/naturalWidth after assignment.
    },
    get src() {
      if (this._srcAttr == null) return "";
      return new URL(this._srcAttr, "http://localhost:8080/").href;
    },
  };

  const artPlaceholder = {
    classList: createClassList([]),
  };
  const ambientBg = {
    style: { backgroundImage: "" },
  };

  const elements = {
    "album-art": artImg,
    "art-placeholder": artPlaceholder,
    "ambient-bg": ambientBg,
  };

  globalThis.location = { origin: "http://localhost:8080" };
  globalThis.document = {
    getElementById(id) {
      return elements[id] || null;
    },
  };

  return { artImg, artPlaceholder, ambientBg };
}

const mock = installMockDom();
const {
  applyAlbumArt,
  onAlbumArtLoad,
  showAlbumArt,
  clearAlbumArt,
  toArtworkSrc,
  getExpectedArtUrl,
} = await import("../public/album-art.js");

const coverA = "https://i.scdn.co/image/cover-a";
const displayA = toArtworkSrc(coverA);
assert(
  displayA === proxied(coverA),
  "toArtworkSrc rewrites Spotify CDN URL to same-origin proxy"
);

// --- Duplicate apply while still loading must NOT reassign src ---
mock.artImg.complete = false;
mock.artImg.naturalWidth = 0;
applyAlbumArt(coverA);
const srcAfterFirst = mock.artImg.getAttribute("src");
assert(srcAfterFirst === displayA, "first applyAlbumArt sets proxied src");
assert(mock.artImg.classList.contains("hidden"), "new art stays hidden while loading");
assert(!mock.artPlaceholder.classList.contains("hidden"), "placeholder visible while loading");

let srcAssignCount = 0;
const originalSrcDescriptor = Object.getOwnPropertyDescriptor(mock.artImg, "src");
Object.defineProperty(mock.artImg, "src", {
  configurable: true,
  get() {
    return originalSrcDescriptor.get.call(this);
  },
  set(value) {
    srcAssignCount += 1;
    originalSrcDescriptor.set.call(this, value);
  },
});

applyAlbumArt(coverA); // /api/state + SSE + pageshow race
applyAlbumArt(displayA); // already-proxied form from unified state
assert(srcAssignCount === 0, "duplicate applyAlbumArt while loading does not reassign src");
assert(mock.artImg.getAttribute("src") === srcAfterFirst, "src unchanged across duplicate applies");
assert(mock.artImg.classList.contains("hidden"), "still hidden before load event");

// When load finally fires once, artwork unhides.
mock.artImg.complete = true;
mock.artImg.naturalWidth = 640;
onAlbumArtLoad();
assert(!mock.artImg.classList.contains("hidden"), "load event unhides album art");
assert(mock.artPlaceholder.classList.contains("hidden"), "load event hides placeholder");
assert(
  mock.ambientBg.style.backgroundImage.includes("api/artwork"),
  "load event sets ambient background from artwork url"
);

// --- Synchronous cache hit on repeat apply ---
applyAlbumArt(coverA);
assert(srcAssignCount === 0, "repeat apply with complete image does not reassign src");
assert(!mock.artImg.classList.contains("hidden"), "cache-hit repeat keeps art visible");

// --- Synchronous cache hit on initial apply (WebKit memory cache) ---
clearAlbumArt();
mock.artImg.complete = false;
mock.artImg.naturalWidth = 0;
srcAssignCount = 0;

const coverB = "https://image-cdn-ak.spotifycdn.com/image/cover-b";
const displayB = toArtworkSrc(coverB);

Object.defineProperty(mock.artImg, "src", {
  configurable: true,
  get() {
    return originalSrcDescriptor.get.call(this);
  },
  set(value) {
    srcAssignCount += 1;
    originalSrcDescriptor.set.call(this, value);
    // Simulate Safari serving from memory cache synchronously.
    this.complete = true;
    this.naturalWidth = 300;
  },
});

applyAlbumArt(coverB);
assert(srcAssignCount === 1, "initial apply assigns src once");
assert(mock.artImg.getAttribute("src") === displayB, "initial apply uses proxied spotifycdn URL");
assert(!mock.artImg.classList.contains("hidden"), "sync cache hit unhides immediately without waiting for load");
assert(mock.artPlaceholder.classList.contains("hidden"), "sync cache hit hides placeholder");
assert(getExpectedArtUrl() === new URL(displayB, "http://localhost:8080/").href, "expectedArtUrl tracks absolute proxied URL");

// Repeat apply after sync cache hit still must not touch src.
srcAssignCount = 0;
applyAlbumArt(coverB);
assert(srcAssignCount === 0, "repeat apply after sync cache hit does not reassign src");
showAlbumArt(displayB); // smoke: helper is exported and callable
assert(!mock.artImg.classList.contains("hidden"), "showAlbumArt leaves art visible");

if (failed) {
  console.error("\n" + failed + " assertion(s) failed");
  process.exit(1);
}
console.log("\nAll artwork checks passed");
process.exit(0);
