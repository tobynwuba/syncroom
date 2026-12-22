#!/bin/zsh
# Refresh the Spotify Soloist binary. Soloist builds expire 90 days after they
# are built and then exit with code 10. The API key lives in the data dir and
# does not need to be re-entered.
#
# Usage: update-soloist.sh [--force]
#   Without --force, does nothing if the installed build is younger than 75 days.
# Downloads to a temp dir, checks the new binary runs and is Spotify-signed,
# swaps it in atomically, keeps the previous binary as soloist.prev, and
# restarts com.YOUR_USER.soloist if it is loaded.
set -eu
S="${SOLOIST_HOME:-$HOME/audio/soloist}"
BIN="$S/bin/soloist"
URL="https://soloist-builds.spotifycdn.com/soloist_release_osx_arm64.tar.gz"
LABEL="${SOLOIST_LABEL:-com.$USER.soloist}"
MAX_AGE_DAYS=${SOLOIST_MAX_AGE_DAYS:-75}
LOG="$S/log/update-soloist.log"
mkdir -p "$S/log"
log() { echo "$(date '+%F %T') $*" | tee -a "$LOG"; }

build_date() { "$1" --version 2>/dev/null | sed -nE 's/.*\(([0-9]{8})\).*/\1/p'; }

FORCE=0
[[ "${1:-}" == "--force" ]] && FORCE=1

if (( ! FORCE )) && [[ -x "$BIN" ]]; then
  bd=$(build_date "$BIN")
  if [[ -n "$bd" ]]; then
    age=$(( ( $(date +%s) - $(date -j -f %Y%m%d "$bd" +%s) ) / 86400 ))
    if (( age < MAX_AGE_DAYS )); then
      log "installed build $bd is $age days old (< $MAX_AGE_DAYS); nothing to do"
      exit 0
    fi
    log "installed build $bd is $age days old; updating"
  fi
fi

TMP=$(mktemp -d "$S/.update.XXXXXX")
trap 'rm -rf "$TMP"' EXIT
curl -fsSL --retry 3 -o "$TMP/soloist.tar.gz" "$URL"
tar -xzf "$TMP/soloist.tar.gz" -C "$TMP"
[[ -f "$TMP/soloist" ]] || { log "tarball has no soloist binary"; exit 1; }
chmod 755 "$TMP/soloist"
xattr -d com.apple.quarantine "$TMP/soloist" 2>/dev/null || true
newv=$("$TMP/soloist" --version) || { log "new binary does not run"; exit 1; }
codesign --verify --strict "$TMP/soloist" 2>/dev/null || { log "new binary fails codesign verification"; exit 1; }
team=$(codesign -dv "$TMP/soloist" 2>&1 | sed -n 's/^TeamIdentifier=//p')
[[ "$team" == "2FNC3A47ZF" ]] || { log "unexpected signing team '$team'"; exit 1; }

newbd=$(build_date "$TMP/soloist")
oldbd=none
[[ -x "$BIN" ]] && oldbd=$(build_date "$BIN")
if [[ "$newbd" == "$oldbd" ]] && (( ! FORCE )); then
  log "CDN still serves build $newbd; keeping installed binary"
  exit 0
fi
[[ -x "$BIN" ]] && cp -p "$BIN" "$S/bin/soloist.prev"
mv -f "$TMP/soloist" "$BIN"
[[ -f "$TMP/CHANGELOG.md" ]] && cp "$TMP/CHANGELOG.md" "$S/CHANGELOG.md"
log "installed $newv (was build $oldbd)"

if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
  launchctl kickstart -k "gui/$(id -u)/$LABEL"
  log "restarted $LABEL"
else
  log "$LABEL is not loaded; not restarting"
fi
