#!/bin/bash
# Tests for the local output choice in coreaudio-id --local-output and
# start-pulseaudio.sh. Builds coreaudio-id into a temporary directory and does
# not touch any installed SyncRoom services.
#
# The headphone jack state on this Mac is whatever it is, so the jack branches
# use the SYNCROOM_TEST_HEADPHONE_JACK test hook (connected, disconnected,
# unknown). Device checks compare against the devices CoreAudio reports now.
set -u
cd "$(dirname "$0")"
if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "skip: macOS only"
  exit 0
fi
TMP=$(mktemp -d "${TMPDIR:-/tmp}/syncroom-local-output.XXXXXX")
trap 'rm -rf "$TMP"' EXIT
swiftc -O -o "$TMP/coreaudio-id" coreaudio-id.swift || { echo "FAIL: build coreaudio-id"; exit 1; }
BIN="$TMP/coreaudio-id"
fails=0
pass() { echo "ok: $1"; }
fail() { echo "FAIL: $1"; fails=$((fails + 1)); }
expect() { # name expected actual
  if [[ "$2" == "$3" ]]; then pass "$1"; else fail "$1 (expected '$2', got '$3')"; fi
}

LIST=$("$BIN")
has() { echo "$LIST" | awk -F '\t' -v u="$1" '$2 == u && $5 != "out=0" { f = 1 } END { exit !f }'; }
HP=BuiltInHeadphoneOutputDevice
SPK=BuiltInSpeakerDevice

expect "list output still works" "yes" "$([[ -n "$LIST" ]] && echo yes || echo no)"
if has "$HP"; then expect "lookup by UID still works" "yes" "$("$BIN" "$HP" >/dev/null && echo yes || echo no)"; fi
"$BIN" NoSuchDeviceUID >/dev/null; expect "unknown UID exits 1" "1" "$?"

if has "$HP" && has "$SPK"; then
  expect "jack plugged in: headphone/aux jack" "$HP" "$(SYNCROOM_TEST_HEADPHONE_JACK=connected "$BIN" --local-output)"
  expect "jack empty: built-in speakers" "$SPK" "$(SYNCROOM_TEST_HEADPHONE_JACK=disconnected "$BIN" --local-output)"
  UNKNOWN=$(SYNCROOM_TEST_HEADPHONE_JACK=unknown "$BIN" --local-output)
  case "$UNKNOWN" in "$HP"|"$SPK") pass "jack unknown: a built-in output ($UNKNOWN)";; *) fail "jack unknown: $UNKNOWN";; esac
  REAL=$("$BIN" --local-output)
  case "$REAL" in "$HP"|"$SPK") pass "real jack state: a built-in output ($REAL)";; *) fail "real jack state: $REAL";; esac
  echo "info: real jack state on this Mac: $("$BIN" --local-output --explain | grep headphone_jack)"
else
  echo "skip: this Mac does not list both $HP and $SPK"
fi

expect "override to speakers" "$SPK" "$(SYNCROOM_LOCAL_OUTPUT_UID="$SPK" "$BIN" --local-output)"
BH=$(echo "$LIST" | awk -F '\t' 'tolower($2) ~ /blackhole/ && $5 != "out=0" { print $2; exit }')
if [[ -n "$BH" ]]; then
  OUT=$(SYNCROOM_LOCAL_OUTPUT_UID="$BH" "$BIN" --local-output)
  if [[ "$OUT" != "$BH" && -n "$OUT" ]]; then pass "BlackHole override refused ($OUT used)"; else fail "BlackHole override used"; fi
fi
AUTO=$("$BIN" --local-output)
expect "unknown override ignored" "$AUTO" "$(SYNCROOM_LOCAL_OUTPUT_UID=NoSuchDeviceUID "$BIN" --local-output 2>/dev/null)"

# start-pulseaudio.sh: run it with PulseAudio replaced by an echo, so nothing starts.
mkdir -p "$TMP/bin"
cp "$BIN" "$TMP/bin/coreaudio-id"
SCRIPT="$TMP/start-pulseaudio.sh"
sed -e "s#BIN=/Users/YOUR_USER/audio/owntone/bin#BIN=$TMP/bin#" \
    -e "s#^exec /opt/homebrew/bin/pulseaudio#echo PULSE_ARGS#" \
    ../templates/scripts/start-pulseaudio.sh.example > "$SCRIPT"
zsh -n "$SCRIPT" && pass "start-pulseaudio.sh syntax" || fail "start-pulseaudio.sh syntax"
chosen() { zsh "$SCRIPT" 2>/dev/null | awk '/starting PulseAudio/ { for (i = 1; i <= NF; i++) if ($i == "output") print $(i + 1) }'; }
if has "$HP" && has "$SPK"; then
  expect "script, jack plugged in" "$HP" "$(SYNCROOM_TEST_HEADPHONE_JACK=connected chosen)"
  expect "script, jack empty" "$SPK" "$(SYNCROOM_TEST_HEADPHONE_JACK=disconnected chosen)"
fi
ARGS=$(zsh "$SCRIPT" 2>/dev/null | grep PULSE_ARGS)
ID=$("$BIN" "$AUTO")
expect "script passes resolved object id" "yes" "$(echo "$ARGS" | grep -q "object_id=$ID " && echo yes || echo no)"

if [[ $fails -eq 0 ]]; then echo "all local output tests passed"; else echo "$fails local output test(s) failed"; exit 1; fi
