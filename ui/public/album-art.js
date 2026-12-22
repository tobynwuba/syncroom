/**
 * Album artwork display helpers.
 * Extracted so Node unit tests can exercise Safari race / cache-hit behavior
 * without booting the full SyncRoom UI.
 */

/** Expected album-art URL currently loading or displayed; ignores stale load/error events. */
let expectedArtUrl = null;

const $ = (id) => document.getElementById(id);

/**
 * Rewrite external Spotify CDN URLs through the same-origin artwork proxy.
 * Relative /api/artwork URLs (OwnTone path proxy or already-proxied Spotify) pass through.
 */
export function toArtworkSrc(url) {
  if (!url) return null;
  if (url.startsWith("/api/artwork")) return url;
  try {
    const absolute = new URL(url, location.origin);
    if (absolute.origin === location.origin) {
      return absolute.pathname + absolute.search;
    }
    return "/api/artwork?url=" + encodeURIComponent(absolute.href);
  } catch {
    return url;
  }
}

export function getExpectedArtUrl() {
  return expectedArtUrl;
}

export function showAlbumArt(url) {
  const artImg = $("album-art");
  const artPlaceholder = $("art-placeholder");
  const ambientBg = $("ambient-bg");
  artImg.classList.remove("hidden");
  artPlaceholder.classList.add("hidden");
  ambientBg.style.backgroundImage = "url(" + JSON.stringify(url) + ")";
}

export function clearAlbumArt() {
  const artImg = $("album-art");
  const artPlaceholder = $("art-placeholder");
  const ambientBg = $("ambient-bg");
  expectedArtUrl = null;
  artImg.removeAttribute("src");
  artImg.classList.add("hidden");
  artPlaceholder.classList.remove("hidden");
  ambientBg.style.backgroundImage = "";
}

/**
 * Apply a new (or repeated) artwork URL.
 * Critical for mobile Safari: never reassign img.src to the same URL while
 * loading or when the image is already complete from memory cache — WebKit
 * may skip firing a new `load` event, leaving #album-art permanently hidden.
 */
export function applyAlbumArt(url) {
  const artImg = $("album-art");

  if (!url) {
    clearAlbumArt();
    return;
  }

  const displayUrl = toArtworkSrc(url);
  const absolute = new URL(displayUrl, location.origin).href;
  expectedArtUrl = absolute;

  const currentAttr = artImg.getAttribute("src");
  const sameUrl =
    currentAttr === displayUrl ||
    currentAttr === url ||
    (currentAttr != null && new URL(currentAttr, location.origin).href === absolute);

  if (sameUrl) {
    // Memory-cache hit: already decoded — show immediately, do not touch src.
    if (artImg.complete && artImg.naturalWidth > 0) {
      showAlbumArt(displayUrl);
      return;
    }
    // Still in-flight — leave src alone so the eventual load event can unhide.
    if (!artImg.complete) {
      return;
    }
    // complete with naturalWidth 0 = broken decode; do not reassign same src
    // (Safari would again skip load). Stay on placeholder.
    return;
  }

  // Genuinely new cover: hide until load (or sync cache hit below).
  artImg.classList.add("hidden");
  $("art-placeholder").classList.remove("hidden");
  $("ambient-bg").style.backgroundImage = "";
  artImg.src = displayUrl;

  // Synchronous memory-cache hit: WebKit may not fire `load` again.
  if (artImg.complete && artImg.naturalWidth > 0) {
    showAlbumArt(displayUrl);
  }
}

export function onAlbumArtLoad() {
  const artImg = $("album-art");
  if (!expectedArtUrl) return;
  // Ignore stale onload from a previous track's image.
  if (artImg.src !== expectedArtUrl) return;
  const url = artImg.getAttribute("src");
  showAlbumArt(url);
}

export function onAlbumArtError() {
  const artImg = $("album-art");
  if (!expectedArtUrl) return;
  if (artImg.src !== expectedArtUrl) return;
  clearAlbumArt();
}
