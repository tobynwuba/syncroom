#!/usr/bin/env node
/**
 * Focused checks for Soloist track-change artwork clearing.
 * Run: node ui/test-artwork.mjs
 */
import { handleSoloistMessage, state, buildUnifiedState } from "./server.mjs";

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

resetSpotify();

// Track A arrives with artwork.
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
assert(buildUnifiedState().nowPlaying.artwork_url === "https://i.scdn.co/image/cover-a", "unified state shows track A cover");

// Track B starts WITHOUT artwork — previous cover must clear immediately.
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

// Decorations arrive for track B — artwork updates.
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
  buildUnifiedState().nowPlaying.artwork_url === "https://i.scdn.co/image/cover-b",
  "unified state shows track B cover after decorations"
);

// Same track again without art must NOT clear the cover we just set.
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

// Title-only identity when uri/id are missing.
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

if (failed) {
  console.error("\n" + failed + " assertion(s) failed");
  process.exit(1);
}
console.log("\nAll artwork track-change checks passed");
process.exit(0);
