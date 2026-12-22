const ARTWORK_FETCH_TIMEOUT_MS = 8000;
const ARTWORK_MAX_BYTES = 5 * 1024 * 1024;
const ARTWORK_MAX_REDIRECTS = 3;

export function isPrivateOrLocalHostname(hostname) {
  const h = String(hostname || "")
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h === "localhost.localdomain") return true;
  if (h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  if (h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd")) return true;

  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const parts = ipv4.slice(1).map(Number);
    if (parts.some((n) => n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

export function isAllowedArtworkHostname(hostname) {
  const host = String(hostname || "").toLowerCase();
  if (!host || isPrivateOrLocalHostname(host)) return false;
  if (host === "i.scdn.co" || host === "mosaic.scdn.co") return true;
  if (host.endsWith(".scdn.co") && host.length > ".scdn.co".length) return true;
  if (host.endsWith(".spotifycdn.com") && host.length > ".spotifycdn.com".length) return true;
  if (host === "spotifycdn.com") return true;
  return false;
}

/** Strict allowlist for /api/artwork?url= — https only, Spotify CDN hosts, no private IPs. */
export function isAllowedArtworkUrl(raw) {
  if (!raw || typeof raw !== "string") return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  if (!isAllowedArtworkHostname(parsed.hostname)) return false;
  return true;
}

export function proxyExternalArtworkUrl(url) {
  if (!url) return null;
  if (typeof url !== "string") return null;
  if (url.startsWith("/")) return url;
  return "/api/artwork?url=" + encodeURIComponent(url);
}

export async function fetchAllowedArtwork(targetUrl) {
  let current = targetUrl;
  for (let hop = 0; hop <= ARTWORK_MAX_REDIRECTS; hop++) {
    if (!isAllowedArtworkUrl(current)) {
      return { ok: false, status: 400, error: "Disallowed artwork URL" };
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), ARTWORK_FETCH_TIMEOUT_MS);
    try {
      const upstream = await fetch(current, {
        method: "GET",
        redirect: "manual",
        signal: ac.signal,
        headers: { Accept: "image/*,*/*;q=0.8" },
      });

      if ([301, 302, 303, 307, 308].includes(upstream.status)) {
        const loc = upstream.headers.get("location");
        if (!loc) return { ok: false, status: 502, error: "Artwork redirect missing Location" };
        current = new URL(loc, current).href;
        continue;
      }

      if (!upstream.ok) {
        return { ok: false, status: 502, error: "Artwork upstream HTTP " + upstream.status };
      }

      const contentType = (upstream.headers.get("content-type") || "")
        .split(";")[0]
        .trim()
        .toLowerCase();
      if (!contentType.startsWith("image/")) {
        return { ok: false, status: 502, error: "Artwork upstream is not an image" };
      }

      if (!upstream.body) {
        const buf = Buffer.from(await upstream.arrayBuffer());
        if (buf.length > ARTWORK_MAX_BYTES) {
          return { ok: false, status: 502, error: "Artwork too large" };
        }
        return { ok: true, status: 200, contentType, body: buf };
      }

      const reader = upstream.body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > ARTWORK_MAX_BYTES) {
          try {
            await reader.cancel();
          } catch {}
          return { ok: false, status: 502, error: "Artwork too large" };
        }
        chunks.push(Buffer.from(value));
      }
      return { ok: true, status: 200, contentType, body: Buffer.concat(chunks) };
    } catch (err) {
      return { ok: false, status: 502, error: err.name === "AbortError" ? "Artwork fetch timeout" : err.message };
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, status: 502, error: "Too many artwork redirects" };
}
