#!/usr/bin/env bash
# SyncRoom one-command installer for macOS (Apple Silicon and Intel).
#
# Installs OwnTone 29.4 (with the SyncRoom pulse patch), BlackHole helpers,
# LaunchAgents, SyncRoom UI, and (on Apple Silicon) Spotify Soloist.
#
# Usage:
#   ./install.sh
#   ./install.sh --prefix "$HOME/audio"
#   ./install.sh --skip-owntone-build --skip-soloist
#   ./install.sh --help
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PREFIX="${HOME}/audio"
SKIP_OWNTONE_BUILD=0
SKIP_SOLOIST=0
# Set by "syncroom setup" (Homebrew). Defaults keep the original behaviour.
OWNTONE_BIN=""
HELPERS_DIR=""
SKIP_BREW=0
KEEP_CONFIG=0
NO_START=0
DEFER_CONFIG=0
DEFER_SOLOIST_PAIR=0
QUIET_SUMMARY=0
CONNECT_DEVICE_NAME=""
NONINTERACTIVE=0
AGENTS_DIR="${HOME}/Library/LaunchAgents"
TOTAL_STEPS=9

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

die() {
  echo "error: $*" >&2
  exit 1
}

info() {
  echo "$*"
}

step() {
  local n="$1"
  shift
  echo
  echo "[${n}/${TOTAL_STEPS}] $*"
  echo "----------------------------------------"
}

usage() {
  cat <<'EOF'
SyncRoom installer for macOS

Usage:
  ./install.sh [options]

Options:
  --prefix <dir>         Install root (default: $HOME/audio)
  --skip-owntone-build   Reuse an existing OwnTone install under <prefix>/owntone
  --skip-soloist         Skip Soloist download, API key, and Spotify Connect pairing
  --owntone-bin <path>   Install a prebuilt OwnTone binary (for example from the
                         syncroom-owntone Homebrew formula) instead of building it
  --helpers-dir <dir>    Copy prebuilt macOS helpers from <dir> instead of
                         compiling them, keeping their code signatures
  --skip-brew            Do not install Homebrew formulae or the BlackHole cask
  --keep-config          Never overwrite an existing syncroom-config.json, and
                         skip Soloist API key and pairing if Soloist is installed
  --no-start             Write LaunchAgents but do not load or restart them
  --non-interactive      Never prompt; skip the Microphone permission step
  --defer-config         Do not write syncroom-config.json while OwnTone is not
                         reachable (used by "syncroom setup", which discovers
                         speakers after it starts the services)
  --agents-dir <dir>     Where to write LaunchAgent plists
                         (default: ~/Library/LaunchAgents)
  -h, --help             Show this help

Layout under --prefix:
  owntone/               OwnTone prefix, helpers, pipe, conf
  soloist/               Soloist binary, data, cache, logs
  ui/                    SyncRoom server and PWA
  karaoke-venv/          Optional Karaoke runtime (not installed by default)
  syncroom-config.json   UI config (auto-discovered speakers)

Interactive steps:
  1. Microphone permission for blackhole-capture (macOS TCC prompt)
  2. Soloist API key + Spotify Connect pairing (unless --skip-soloist)
EOF
}

ask_confirm() {
  local prompt="$1"
  local reply=""
  if [[ "$NONINTERACTIVE" -eq 1 ]]; then
    echo "$prompt [non-interactive: assuming no]"
    return 1
  fi
  if [[ ! -t 0 ]]; then
    echo "${prompt} [non-interactive: assuming no]"
    return 1
  fi
  read -r -p "${prompt} [y/N] " reply || true
  [[ "${reply}" == "y" || "${reply}" == "Y" || "${reply}" == "yes" ]]
}

pause_enter() {
  local message="$1"
  if [[ "$NONINTERACTIVE" -eq 1 ]]; then
    return 0
  fi
  if [[ ! -t 0 ]]; then
    info "(non-interactive stdin; skipping wait: ${message})"
    return 0
  fi
  read -r -p "${message}" _ || true
}

# Replace YOUR_USER /Users/YOUR_USER/audio and Homebrew paths in a template.
# Args: src dest
resolve_device_name() {
  local existing=""
  # Preserve any custom name across upgrades; migrate the old generic default
  # "SyncRoom" to the distinct per-Mac default while keeping pairing intact.
  if [[ -f "${SOLOIST_PREFIX}/bin/start-soloist.sh" ]]; then
    existing="$(python3 - "${SOLOIST_PREFIX}/bin/start-soloist.sh" <<'PY' 2>/dev/null || true
import re, sys
txt = open(sys.argv[1], encoding="utf-8", errors="ignore").read()
m = re.search(r'--device-name\s+"([^"]+)"', txt)
if m:
    name = m.group(1)
    out = []
    i = 0
    while i < len(name):
        if name[i] == chr(92) and i + 1 < len(name) and name[i + 1] in (chr(92), "$", chr(96)):
            out.append(name[i + 1])
            i += 2
        else:
            out.append(name[i])
            i += 1
    print("".join(out).strip())
PY
)"
  fi
  if [[ -z "${existing}" && -f "${CONFIG_PATH}" ]]; then
    existing="$(python3 - "${CONFIG_PATH}" <<'PY' 2>/dev/null || true
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    v = str(d.get("connect_device_name") or "").strip()
    if v:
        print(v)
except Exception:
    pass
PY
)"
  fi
  if [[ -n "${existing}" && "${existing}" != "SyncRoom" ]]; then
    CONNECT_DEVICE_NAME="${existing}"
    return 0
  fi
  local mac_name=""
  mac_name="$(scutil --get ComputerName 2>/dev/null || hostname -s 2>/dev/null || true)"
  mac_name="$(python3 - "${mac_name}" <<'PY' 2>/dev/null || true
import re, sys
s = sys.argv[1].replace("\u2019", "'").replace("\u2018", "'")
s = re.sub(r'[\r\n\t"\\]+', " ", s).strip()
s = re.sub(r"\s+", " ", s)
print(s[:40])
PY
)"
  if [[ -n "${mac_name}" ]]; then
    CONNECT_DEVICE_NAME="SyncRoom (${mac_name})"
  else
    CONNECT_DEVICE_NAME="SyncRoom"
  fi
}

sync_device_name_in_config() {
  [[ -f "${CONFIG_PATH}" ]] || return 0
  resolve_device_name
  python3 - "${CONFIG_PATH}" "${CONNECT_DEVICE_NAME}" <<'PY'
import json, os, sys
cfg_path, dev_name = sys.argv[1], sys.argv[2]
try:
    data = json.load(open(cfg_path, encoding="utf-8"))
except Exception:
    sys.exit(0)
if not isinstance(data, dict):
    sys.exit(0)
cur = str(data.get("connect_device_name") or "").strip()
if not cur or cur == "SyncRoom":
    if cur != dev_name:
        data["connect_device_name"] = dev_name
        tmp = f"{cfg_path}.tmp.{os.getpid()}"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
            f.write("\n")
        os.replace(tmp, cfg_path)
        print(f"  migrated connect_device_name in {cfg_path}: {dev_name}")
PY
}
render_template() {
  local src="$1"
  local dest="$2"
  local brew_bin
  brew_bin="$(brew --prefix)/bin"
  resolve_device_name
  python3 -c '
import sys
src, dest, user, prefix, brew_bin, node_bin, dev_name = sys.argv[1:8]
txt = open(src, encoding="utf-8").read()
txt = txt.replace("/Users/YOUR_USER/audio", prefix)
txt = txt.replace("YOUR_USER", user)
txt = txt.replace("/opt/homebrew/bin", brew_bin)
txt = txt.replace("/usr/local/bin/node", node_bin)
safe_name = dev_name.replace(chr(92), chr(92) * 2).replace("$", chr(92) + "$").replace(chr(96), chr(92) + chr(96))
txt = txt.replace("SYNCROOM_DEVICE_NAME", safe_name)
open(dest, "w", encoding="utf-8").write(txt)
' "${src}" "${dest}" "${USER}" "${PREFIX}" "${brew_bin}" "${NODE_BIN}" "${CONNECT_DEVICE_NAME}"
}

append_self_airplay_excludes() {
  local conf="$1"
  local comp_name local_host
  comp_name="$(scutil --get ComputerName 2>/dev/null || true)"
  local_host="$(scutil --get LocalHostName 2>/dev/null || true)"
  python3 - "${conf}" "${comp_name}" "${local_host}" <<'PY'
import sys
conf, comp_name, local_host = sys.argv[1:4]
txt = open(conf, encoding="utf-8").read()
marker = "# SYNCROOM_SELF_AIRPLAY_EXCLUDES"
if marker not in txt:
    sys.exit(0)
quote = chr(34)
names = []
for raw in (comp_name, local_host):
    n = (raw or "").strip()
    for ch in (quote, chr(92), "\r", "\n", "\t"):
        n = n.replace(ch, "")
    n = " ".join(n.split())
    if n and n not in names:
        names.append(n)
blocks = []
for n in names:
    blocks.append("airplay " + quote + n + quote + " {\n\texclude = true\n}")
replacement = "\n\n".join(blocks) if blocks else "# (no local ComputerName detected)"
txt = txt.replace(marker, replacement)
open(conf, "w", encoding="utf-8").write(txt)
PY
}

launch_agent_label() {
  echo "com.${USER}.$1"
}

launch_agent_path() {
  echo "$AGENTS_DIR/com.${USER}.$1.plist"
}

bootstrap_agent() {
  local name="$1"
  local plist
  local label
  local domain
  plist="$(launch_agent_path "${name}")"
  label="$(launch_agent_label "${name}")"
  domain="gui/$(id -u)"

  [[ -f "${plist}" ]] || die "missing LaunchAgent plist: ${plist}"

  if [[ "$NO_START" -eq 1 ]]; then
    info "  not loading $label (--no-start)"
    return 0
  fi

  launchctl bootout "${domain}/${label}" >/dev/null 2>&1 || true
  launchctl bootstrap "${domain}" "${plist}"
  info "  loaded ${label}"
}

# ---------------------------------------------------------------------------
# Args
# ---------------------------------------------------------------------------

while [[ $# -gt 0 ]]; do
  case "$1" in
    --prefix)
      [[ $# -ge 2 ]] || die "--prefix requires a directory"
      PREFIX="$2"
      shift 2
      ;;
    --skip-owntone-build)
      SKIP_OWNTONE_BUILD=1
      shift
      ;;
    --skip-soloist)
      SKIP_SOLOIST=1
      shift
      ;;
    --owntone-bin)
      [[ $# -ge 2 ]] || die "--owntone-bin requires a path"
      OWNTONE_BIN="$2"
      shift 2
      ;;
    --helpers-dir)
      [[ $# -ge 2 ]] || die "--helpers-dir requires a directory"
      HELPERS_DIR="$2"
      shift 2
      ;;
    --skip-brew)
      SKIP_BREW=1
      shift
      ;;
    --keep-config)
      KEEP_CONFIG=1
      shift
      ;;
    --no-start)
      NO_START=1
      shift
      ;;
    --non-interactive)
      NONINTERACTIVE=1
      shift
      ;;
    --defer-config)
      DEFER_CONFIG=1
      shift
      ;;
    --agents-dir)
      [[ $# -ge 2 ]] || die "--agents-dir requires a directory"
      AGENTS_DIR="$2"
      shift 2
      ;;
    --defer-soloist-pair)
      DEFER_SOLOIST_PAIR=1
      shift
      ;;
    --quiet-summary)
      QUIET_SUMMARY=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1 (try --help)"
      ;;
  esac
done

# Expand a user-typed leading "~/..." without relying on shell tilde expansion.
if [[ "${PREFIX:0:1}" == "~" ]]; then
  if [[ "${#PREFIX}" -eq 1 ]]; then
    PREFIX="${HOME}"
  elif [[ "${PREFIX:1:1}" == "/" ]]; then
    PREFIX="${HOME}/${PREFIX:2}"
  fi
fi
if [[ "${PREFIX}" != /* ]]; then
  PREFIX="${PWD%/}/${PREFIX}"
fi
# Collapse . / .. without requiring the path to exist.
PREFIX="$(
  python3 -c 'import os,sys; print(os.path.abspath(sys.argv[1]))' "${PREFIX}" 2>/dev/null \
    || echo "${PREFIX}"
)"

OWNTONE_PREFIX="${PREFIX}/owntone"
SOLOIST_PREFIX="${PREFIX}/soloist"
UI_PREFIX="${PREFIX}/ui"
CONFIG_PATH="${PREFIX}/syncroom-config.json"
BUILD_DIR="${PREFIX}/.build"
PATCH_FILE="${REPO_ROOT}/patches/owntone-pulse-null-stream-flush.patch"
SERVO_PATCH_FILE="${REPO_ROOT}/patches/owntone-pulse-latency-servo.patch"
OWNTONE_VERSION="29.4"
OWNTONE_TARBALL_URL="https://github.com/owntone/owntone-server/releases/download/${OWNTONE_VERSION}/owntone-${OWNTONE_VERSION}.tar.xz"
LIBINOTIFY_REPO="https://github.com/libinotify-kqueue/libinotify-kqueue.git"
SOLOIST_CDN_BASE="https://soloist-builds.spotifycdn.com"
SOLOIST_PORTAL_URL="https://developer.spotify.com/dashboard"
SOLOIST_DOCS_URL="https://developer.spotify.com/documentation/soloist/tutorials/getting-started"
ARCH="$(uname -m 2>/dev/null || echo unknown)"
NODE_BIN="node"

info "SyncRoom installer"
info "  repo:   ${REPO_ROOT}"
info "  prefix: ${PREFIX}"
info "  arch:   ${ARCH}"

# ---------------------------------------------------------------------------
# [1/9] Prerequisites
# ---------------------------------------------------------------------------

step 1 "Checking macOS, Xcode Command Line Tools, and Homebrew"

[[ "$(uname -s)" == "Darwin" ]] || die "this installer only supports macOS (uname = $(uname -s))"

if ! xcode-select -p >/dev/null 2>&1; then
  die "Xcode Command Line Tools are not installed. Run: xcode-select --install"
fi
info "  Xcode CLT: $(xcode-select -p)"

if ! command -v brew >/dev/null 2>&1; then
  die "Homebrew is not installed. Install it from https://brew.sh/ then re-run."
fi
info "  Homebrew: $(brew --prefix) ($(brew --version | head -1))"

# Ensure brew binaries are on PATH for the rest of this script.
eval "$(brew shellenv)"

if command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
elif [[ -x "$(brew --prefix)/bin/node" ]]; then
  NODE_BIN="$(brew --prefix)/bin/node"
fi

mkdir -p \
  "${OWNTONE_PREFIX}/"{bin,etc,media,sbin,var/{cache/owntone,log,run}} \
  "${SOLOIST_PREFIX}/"{bin,data,cache,log} \
  "${UI_PREFIX}" \
  "${BUILD_DIR}" \
  "$AGENTS_DIR"

# ---------------------------------------------------------------------------
# [2/9] Homebrew dependencies
# ---------------------------------------------------------------------------

step 2 "Installing Homebrew packages"

if [[ "$SKIP_BREW" -eq 1 ]]; then
  info "  skipping Homebrew packages and the BlackHole cask (--skip-brew)"
else
# Runtime + OwnTone build dependencies. Package names match Homebrew formulae
# (confuse, not libconfuse; libmxml, not mxml). blackhole-2ch is a cask.
BREW_FORMULAE=(
  pulseaudio
  ffmpeg
  node
  autoconf
  automake
  libtool
  pkg-config
  gettext
  gperf
  bison
  flex
  libevent
  confuse
  libunistring
  libplist
  libsodium
  libgcrypt
  json-c
  sqlite
  libmxml
  protobuf-c
  libwebsockets
  curl
  gnutls
  openssl
  libantlr3c
)

info "  formulae: ${BREW_FORMULAE[*]}"
brew install "${BREW_FORMULAE[@]}"

info "  cask: blackhole-2ch (virtual loopback device)"
if brew list --cask blackhole-2ch >/dev/null 2>&1; then
  info "  blackhole-2ch already installed"
else
  brew install --cask blackhole-2ch
  info "  Note: BlackHole may ask for an admin password and can require a reboot"
  info "  before the CoreAudio device appears."
fi
fi

# Refresh node path after brew install.
if [[ -x "$(brew --prefix)/bin/node" ]]; then
  NODE_BIN="$(brew --prefix)/bin/node"
elif command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
else
  die "node was not found after brew install"
fi
info "  node: ${NODE_BIN}"

# ---------------------------------------------------------------------------
# [3/9] OwnTone 29.4 + patch
# ---------------------------------------------------------------------------

step 3 "Building OwnTone ${OWNTONE_VERSION} (with SyncRoom pulse patch)"

if [[ -n "$OWNTONE_BIN" ]]; then
  [[ -x "$OWNTONE_BIN" ]] || die "--owntone-bin not executable: $OWNTONE_BIN"
  mkdir -p "${OWNTONE_PREFIX}/sbin" "${OWNTONE_PREFIX}/lib"

  # A Homebrew-built OwnTone loads libinotify-kqueue from an absolute path
  # inside the Homebrew keg. Copy that library next to OwnTone and point the
  # copy at @loader_path/../lib, so it keeps working after brew upgrade or
  # removal of the keg. Changing the library path with install_name_tool keeps
  # the linker-signed signature (identifier owntone) valid.
  INOTIFY_DEP="$(otool -L "$OWNTONE_BIN" | awk '/libinotify[^ ]*\.dylib/ { print $1; exit }')"
  INOTIFY_SRC=""
  if [[ -n "$INOTIFY_DEP" ]]; then
    OWNTONE_BIN_DIR="$(cd "$(dirname "$OWNTONE_BIN")" && pwd)"
    case "$INOTIFY_DEP" in
      /*) [[ -f "$INOTIFY_DEP" ]] && INOTIFY_SRC="$INOTIFY_DEP" ;;
      @loader_path/*) [[ -f "${OWNTONE_BIN_DIR}/${INOTIFY_DEP#@loader_path/}" ]] && INOTIFY_SRC="${OWNTONE_BIN_DIR}/${INOTIFY_DEP#@loader_path/}" ;;
    esac
    if [[ -z "$INOTIFY_SRC" ]]; then
      for cand in \
        "${OWNTONE_BIN_DIR}/../libexec/inotify/lib/libinotify.0.dylib" \
        "${OWNTONE_BIN_DIR}/../lib/libinotify.0.dylib"; do
        if [[ -f "$cand" ]]; then INOTIFY_SRC="$cand"; break; fi
      done
    fi
    [[ -n "$INOTIFY_SRC" ]] || die "OwnTone needs libinotify, but it was not found next to $OWNTONE_BIN (looked for $INOTIFY_DEP)"
  fi

  # install_name_tool rewrites the ad-hoc signature and sets its identifier to
  # the file name, so stage the copy under the name "owntone" in a hidden dir.
  OWNTONE_STAGE="${OWNTONE_PREFIX}/sbin/.owntone-stage.$$"
  mkdir -p "$OWNTONE_STAGE"
  OWNTONE_TMP="${OWNTONE_STAGE}/owntone"
  cp -p "$OWNTONE_BIN" "$OWNTONE_TMP"
  chmod 755 "$OWNTONE_TMP"
  if [[ -n "$INOTIFY_DEP" && "$INOTIFY_DEP" != "@loader_path/../lib/libinotify.0.dylib" ]]; then
    install_name_tool -change "$INOTIFY_DEP" "@loader_path/../lib/libinotify.0.dylib" "$OWNTONE_TMP" \
      || die "could not update the libinotify path in the OwnTone copy"
  fi
  if [[ -n "$INOTIFY_SRC" ]]; then
    if [[ -f "${OWNTONE_PREFIX}/lib/libinotify.0.dylib" ]] && cmp -s "$INOTIFY_SRC" "${OWNTONE_PREFIX}/lib/libinotify.0.dylib"; then
      :
    else
      cp -p "$INOTIFY_SRC" "${OWNTONE_PREFIX}/lib/.libinotify.new.$$"
      chmod 644 "${OWNTONE_PREFIX}/lib/.libinotify.new.$$"
      mv -f "${OWNTONE_PREFIX}/lib/.libinotify.new.$$" "${OWNTONE_PREFIX}/lib/libinotify.0.dylib"
      info "  installed libinotify from $INOTIFY_SRC"
    fi
  fi
  if [[ -f "${OWNTONE_PREFIX}/sbin/owntone" ]] && cmp -s "$OWNTONE_TMP" "${OWNTONE_PREFIX}/sbin/owntone"; then
    rm -rf "$OWNTONE_STAGE"
    info "  OwnTone already up to date: ${OWNTONE_PREFIX}/sbin/owntone"
  else
    # Copy to a new file and rename it into place, so a running OwnTone keeps
    # its old inode and the linker-signed code signature (identifier owntone)
    # is preserved. Do not re-sign with codesign.
    mv -f "$OWNTONE_TMP" "${OWNTONE_PREFIX}/sbin/owntone"
    rm -rf "$OWNTONE_STAGE"
    info "  installed prebuilt OwnTone from $OWNTONE_BIN"
  fi
  if [[ -n "$INOTIFY_DEP" ]]; then
    codesign -v "${OWNTONE_PREFIX}/sbin/owntone" 2>/dev/null \
      || die "OwnTone signature is not valid after install: ${OWNTONE_PREFIX}/sbin/owntone"
  fi
elif [[ "${SKIP_OWNTONE_BUILD}" -eq 1 ]]; then
  [[ -x "${OWNTONE_PREFIX}/sbin/owntone" ]] \
    || die "--skip-owntone-build set but ${OWNTONE_PREFIX}/sbin/owntone is missing"
  info "  skipping OwnTone build (--skip-owntone-build)"
else
  [[ -f "${PATCH_FILE}" ]] || die "missing patch: ${PATCH_FILE}"

  # Homebrew bison/flex are keg-only; OwnTone's ylwrap may not honor PATH alone,
  # so expose them via a small tools dir at the front of PATH and via YACC/LEX.
  TOOLS_DIR="${BUILD_DIR}/tools"
  mkdir -p "${TOOLS_DIR}"
  ln -sfn "$(brew --prefix bison)/bin/bison" "${TOOLS_DIR}/bison"
  ln -sfn "$(brew --prefix flex)/bin/flex" "${TOOLS_DIR}/flex"
  PATH="${TOOLS_DIR}:$(brew --prefix)/bin:${PATH}"
  export PATH
  YACC="${TOOLS_DIR}/bison"
  LEX="${TOOLS_DIR}/flex"
  export YACC LEX
  ACLOCAL_PATH="$(brew --prefix)/share/gettext/m4${ACLOCAL_PATH:+:$ACLOCAL_PATH}"
  PKG_CONFIG_PATH="$(brew --prefix)/lib/pkgconfig:${OWNTONE_PREFIX}/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
  CFLAGS="-I$(brew --prefix)/include -I$(brew --prefix sqlite)/include -I${OWNTONE_PREFIX}/include ${CFLAGS:-}"
  LDFLAGS="-L$(brew --prefix)/lib -L$(brew --prefix sqlite)/lib -L${OWNTONE_PREFIX}/lib ${LDFLAGS:-}"
  CPPFLAGS="-I$(brew --prefix)/include -I${OWNTONE_PREFIX}/include ${CPPFLAGS:-}"
  export ACLOCAL_PATH PKG_CONFIG_PATH CFLAGS LDFLAGS CPPFLAGS

  # libinotify-kqueue (not in Homebrew) into the OwnTone prefix.
  if [[ ! -f "${OWNTONE_PREFIX}/lib/pkgconfig/libinotify.pc" ]] \
    && [[ ! -f "${OWNTONE_PREFIX}/include/sys/inotify.h" ]]; then
    info "  building libinotify-kqueue into ${OWNTONE_PREFIX}"
    rm -rf "${BUILD_DIR}/libinotify-kqueue"
    git clone --depth 1 "${LIBINOTIFY_REPO}" "${BUILD_DIR}/libinotify-kqueue"
    (
      cd "${BUILD_DIR}/libinotify-kqueue"
      autoreconf -fvi
      ./configure --prefix="${OWNTONE_PREFIX}"
      make -j"$(sysctl -n hw.ncpu 2>/dev/null || echo 2)"
      make install
    )
  else
    info "  libinotify already present under ${OWNTONE_PREFIX}"
  fi

  info "  downloading OwnTone ${OWNTONE_VERSION}"
  TARBALL="${BUILD_DIR}/owntone-${OWNTONE_VERSION}.tar.xz"
  if [[ ! -f "${TARBALL}" ]]; then
    curl -fsSL --retry 3 -o "${TARBALL}" "${OWNTONE_TARBALL_URL}"
  fi
  rm -rf "${BUILD_DIR}/owntone-${OWNTONE_VERSION}"
  tar -xJf "${TARBALL}" -C "${BUILD_DIR}"
  SRC="${BUILD_DIR}/owntone-${OWNTONE_VERSION}"
  [[ -d "${SRC}" ]] || die "unexpected tarball layout (missing ${SRC})"

  [[ -f "${SERVO_PATCH_FILE}" ]] || die "missing patch: ${SERVO_PATCH_FILE}"

  # The flush fix first, then the latency servo, which is diffed against the
  # flush-fixed source. Each step is idempotent.
  apply_pulse_patch() {
    local patch_file="$1"
    local label="$2"
    info "  applying ${patch_file}"
    (
      cd "${SRC}/src/outputs"
      if patch -p0 -N --dry-run <"${patch_file}" >/dev/null 2>&1; then
        patch -p0 -s <"${patch_file}"
      elif patch -p0 -R --dry-run <"${patch_file}" >/dev/null 2>&1; then
        info "  ${label} already applied"
      else
        die "could not apply OwnTone ${label}"
      fi
    )
  }
  apply_pulse_patch "${PATCH_FILE}" "pulse flush patch"
  apply_pulse_patch "${SERVO_PATCH_FILE}" "pulse latency servo patch"

  info "  configuring OwnTone --enable-chromecast --with-pulseaudio"
  (
    cd "${SRC}"
    autoreconf -fi
    ./configure \
      --prefix="${OWNTONE_PREFIX}" \
      --sysconfdir="${OWNTONE_PREFIX}/etc" \
      --localstatedir="${OWNTONE_PREFIX}/var" \
      --enable-chromecast \
      --with-pulseaudio
    make -j"$(sysctl -n hw.ncpu 2>/dev/null || echo 2)"
    make install
  )
  info "  OwnTone installed to ${OWNTONE_PREFIX}/sbin/owntone"
fi

# FIFO for the BlackHole bridge.
PIPE="${OWNTONE_PREFIX}/media/spotify.pipe"
if [[ -p "${PIPE}" ]]; then
  info "  pipe already exists: ${PIPE}"
elif [[ -e "${PIPE}" ]]; then
  die "${PIPE} exists but is not a FIFO"
else
  mkfifo "${PIPE}"
  info "  created FIFO ${PIPE}"
fi

# OwnTone config from template (paths + user filled in). Keep existing conf.
OWNTONE_CONF="${OWNTONE_PREFIX}/etc/owntone.conf"
if [[ -f "${OWNTONE_CONF}" ]]; then
  info "  keeping existing ${OWNTONE_CONF}"
  # A fresh install that stopped before writing the exclude block leaves the
  # marker behind; finish it on the next run without touching other settings.
  if grep -q '^# SYNCROOM_SELF_AIRPLAY_EXCLUDES$' "${OWNTONE_CONF}"; then
    append_self_airplay_excludes "${OWNTONE_CONF}"
  fi
else
  [[ -f "${REPO_ROOT}/templates/owntone.conf.example" ]] \
    || die "missing templates/owntone.conf.example"
  render_template "${REPO_ROOT}/templates/owntone.conf.example" "${OWNTONE_CONF}"
  append_self_airplay_excludes "${OWNTONE_CONF}"
  info "  wrote ${OWNTONE_CONF}"
fi

# ---------------------------------------------------------------------------
# BlackHole device availability
# ---------------------------------------------------------------------------
BLACKHOLE_DRIVER="${SYNCROOM_BLACKHOLE_DRIVER:-/Library/Audio/Plug-Ins/HAL/BlackHole2ch.driver}"
BLACKHOLE_STATE="unknown"   # available | driver-missing | device-missing

blackhole_device_present() {
  local rate_bin="${OWNTONE_PREFIX}/bin/blackhole-rate"
  if [[ -x "${rate_bin}" ]]; then
    "${rate_bin}" >/dev/null 2>&1
    return $?
  fi
  system_profiler SPAudioDataType 2>/dev/null | grep -q "BlackHole 2ch"
}

# Wait up to N seconds for the BlackHole device to appear.
wait_for_blackhole_device() {
  local secs="$1" i
  for ((i = 0; i < secs; i++)); do
    blackhole_device_present && return 0
    sleep 1
  done
  blackhole_device_present
}

# Make sure the BlackHole 2ch device is usable. A freshly installed driver is
# not always loaded until the macOS audio service restarts, so offer that
# restart (it needs an admin password) and otherwise ask for a reboot.
ensure_blackhole_device() {
  if wait_for_blackhole_device 3; then
    BLACKHOLE_STATE="available"
    info "  BlackHole 2ch device is available"
    return 0
  fi

  if [[ ! -d "${BLACKHOLE_DRIVER}" ]]; then
    BLACKHOLE_STATE="driver-missing"
    info "  BlackHole is not installed: ${BLACKHOLE_DRIVER} was not found."
    info "  Install it with: brew install --cask blackhole-2ch"
    info "  Then run setup again."
    return 0
  fi

  BLACKHOLE_STATE="device-missing"
  info "  The BlackHole driver is installed (${BLACKHOLE_DRIVER}),"
  info "  but macOS has not loaded the BlackHole 2ch device yet."
  if ask_confirm "  Restart the macOS audio service now to load it? This needs an admin password and briefly interrupts all audio."; then
    if sudo killall coreaudiod; then
      info "  restarted the macOS audio service; waiting for BlackHole 2ch"
      if wait_for_blackhole_device 20; then
        BLACKHOLE_STATE="available"
        info "  BlackHole 2ch device is available"
        return 0
      fi
    else
      info "  could not restart the macOS audio service"
    fi
  fi
  info "  BlackHole 2ch is still not available. Restart the Mac, then run setup again:"
  info "    syncroom setup"
  return 0
}

# Temporary launchd job used by request_microphone_access. Kept in globals so
# the interrupt trap can clean it up.
MIC_CHECK_LABEL=""
MIC_CHECK_PLIST=""
MIC_CHECK_DOMAIN=""

cleanup_mic_check() {
  if [[ -n "${MIC_CHECK_LABEL}" ]]; then
    launchctl bootout "${MIC_CHECK_DOMAIN}/${MIC_CHECK_LABEL}" >/dev/null 2>&1 || true
  fi
  if [[ -n "${MIC_CHECK_PLIST}" ]]; then
    rm -f "${MIC_CHECK_PLIST}"
  fi
  MIC_CHECK_LABEL=""
  MIC_CHECK_PLIST=""
}

mic_check_interrupted() {
  echo
  info "  setup interrupted; stopping the temporary Microphone check"
  cleanup_mic_check
  trap - EXIT INT TERM HUP
  exit 130
}

# Ask macOS for Microphone access by running blackhole-capture
# --microphone-status through launchd, the way the bridge runs it, so the
# permission belongs to blackhole-capture itself. The helper reports its own
# Microphone authorization (bhcap: microphone access authorized, denied,
# restricted or not-determined). Starting capture is not proof of access,
# because denied access can still deliver silence, and the helper's normal
# startup lines (device input format, set max frames, client format) are not
# errors. Wait until the helper reports a decision, reports an error and
# exits, or the wait times out.
request_microphone_access() {
  local capture="${OWNTONE_PREFIX}/bin/blackhole-capture"
  local label="com.${USER}.syncroom-mic-check"
  local domain="gui/$(id -u)"
  local plist log waited=0 timeout="${SYNCROOM_MIC_WAIT_SECS:-180}"
  local result="timeout" state="" supported=1 not_running=0
  local args_xml

  if [[ ! -x "${capture}" ]]; then
    info "  warning: ${capture} not found; skipping the Microphone permission step"
    return 0
  fi
  if [[ "${BLACKHOLE_STATE}" != "available" ]]; then
    info "  skipping the Microphone permission step because BlackHole 2ch is not available."
    info "  After fixing BlackHole, run setup again to grant it."
    return 0
  fi

  # Helpers built before --microphone-status existed treat it as a device name
  # and fail, so run those without it and fall back to capture output.
  if ! grep -a -q -- "--microphone-status" "${capture}" 2>/dev/null; then
    supported=0
  fi

  mkdir -p "${AGENTS_DIR}" "${OWNTONE_PREFIX}/var/log"
  plist="${AGENTS_DIR}/${label}.plist"
  log="${OWNTONE_PREFIX}/var/log/mic-check.log"
  rm -f "${log}"
  args_xml="		<string>${capture}</string>"
  if [[ "${supported}" -eq 1 ]]; then
    args_xml="${args_xml}
		<string>--microphone-status</string>"
  fi
  cat > "${plist}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${label}</string>
	<key>ProgramArguments</key>
	<array>
${args_xml}
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>StandardOutPath</key>
	<string>/dev/null</string>
	<key>StandardErrorPath</key>
	<string>${log}</string>
</dict>
</plist>
EOF

  MIC_CHECK_LABEL="${label}"
  MIC_CHECK_PLIST="${plist}"
  MIC_CHECK_DOMAIN="${domain}"
  trap mic_check_interrupted INT TERM HUP
  trap cleanup_mic_check EXIT

  launchctl bootout "${domain}/${label}" >/dev/null 2>&1 || true
  if ! launchctl bootstrap "${domain}" "${plist}"; then
    info "  could not start blackhole-capture through launchd"
    cleanup_mic_check
    trap - EXIT INT TERM HUP
    return 0
  fi
  info "  started blackhole-capture through launchd. If macOS asks for Microphone access, click Allow."

  while (( waited < timeout )); do
    if [[ -f "${log}" ]]; then
      if grep -q "^bhcap: microphone access authorized" "${log}"; then
        result="granted"
        break
      fi
      if grep -q "^bhcap: microphone access denied" "${log}"; then
        result="denied"
        break
      fi
      if grep -q "^bhcap: microphone access restricted" "${log}"; then
        result="restricted"
        break
      fi
    fi

    state="$(launchctl print "${domain}/${label}" 2>/dev/null || true)"
    if printf '%s\n' "${state}" | grep -q "state = running"; then
      not_running=0
    elif (( waited < 5 )); then
      # launchd may not report the job as running straight after bootstrap.
      not_running=0
    else
      # Not running: still starting, already finished, or never started.
      # Only decide once it has stayed that way for a few checks, and look at
      # the log again first, because the helper may have just written its result.
      not_running=$((not_running + 1))
      if (( not_running >= 3 )); then
        sleep 1
        if [[ -f "${log}" ]] && grep -q "^bhcap: microphone access authorized" "${log}"; then
          result="granted"
        elif [[ -f "${log}" ]] && grep -q "^bhcap: microphone access denied" "${log}"; then
          result="denied"
        elif [[ -f "${log}" ]] && grep -q "^bhcap: microphone access restricted" "${log}"; then
          result="restricted"
        elif [[ "${supported}" -eq 0 && -f "${log}" ]] && grep -q "bhcap: capturing" "${log}"; then
          result="unverified"
        else
          result="failed"
        fi
        break
      fi
    fi
    # An older helper cannot report its permission. Once it is capturing, stop
    # waiting, but do not claim that access is granted.
    if [[ "${supported}" -eq 0 && -f "${log}" ]] && grep -q "bhcap: capturing" "${log}"; then
      result="unverified"
      break
    fi
    sleep 1
    waited=$((waited + 1))
  done

  cleanup_mic_check
  trap - EXIT INT TERM HUP

  case "${result}" in
    granted)
      info "  Microphone access is granted to blackhole-capture" ;;
    denied)
      info "  Microphone access is denied for blackhole-capture."
      info "  Allow blackhole-capture in System Settings > Privacy & Security > Microphone, then run setup again." ;;
    restricted)
      info "  Microphone access is restricted for blackhole-capture, for example by a profile or Screen Time."
      info "  SyncRoom cannot capture BlackHole until that restriction is lifted." ;;
    unverified)
      info "  blackhole-capture started, but this build cannot report its Microphone permission."
      info "  Check that blackhole-capture is allowed in System Settings > Privacy & Security > Microphone." ;;
    failed)
      info "  blackhole-capture stopped without reporting its Microphone permission. Its output:"
      if [[ -s "${log}" ]]; then sed 's/^/    /' "${log}"; else info "    (no output)"; fi
      info "  Fix the error above if there is one, then run setup again." ;;
    timeout)
      info "  Microphone access was not decided within ${timeout} seconds. Its output:"
      if [[ -s "${log}" ]]; then sed 's/^/    /' "${log}"; else info "    (no output)"; fi
      info "  If a Microphone prompt is still open, answer it. Otherwise allow blackhole-capture in System Settings > Privacy & Security > Microphone, then run setup again." ;;
  esac
}

# ---------------------------------------------------------------------------
# [4/9] macOS helpers + wrapper scripts
# ---------------------------------------------------------------------------

step 4 "Building macOS helpers and installing wrapper scripts"

if [[ -n "$HELPERS_DIR" ]]; then
  [[ -d "$HELPERS_DIR" ]] || die "--helpers-dir not found: $HELPERS_DIR"
  mkdir -p "${OWNTONE_PREFIX}/bin"
  for helper in blackhole-capture coreaudio-id blackhole-rate; do
    [[ -f "$HELPERS_DIR/$helper" ]] || die "missing helper $HELPERS_DIR/$helper"
    if [[ -f "${OWNTONE_PREFIX}/bin/$helper" ]] && cmp -s "$HELPERS_DIR/$helper" "${OWNTONE_PREFIX}/bin/$helper"; then
      continue
    fi
    # Atomic replace keeps the code signature and identifier, which macOS ties
    # the Microphone permission for blackhole-capture to. Unchanged helpers are
    # left alone so an upgrade does not reset that permission.
    cp -p "$HELPERS_DIR/$helper" "${OWNTONE_PREFIX}/bin/.$helper.new.$$"
    chmod 755 "${OWNTONE_PREFIX}/bin/.$helper.new.$$"
    mv -f "${OWNTONE_PREFIX}/bin/.$helper.new.$$" "${OWNTONE_PREFIX}/bin/$helper"
  done
  for py in blackhole-to-pipe.py karaoke_worker.py; do
    [[ -f "${REPO_ROOT}/macos/$py" ]] && install -m 755 "${REPO_ROOT}/macos/$py" "${OWNTONE_PREFIX}/bin/"
  done
  for py in karaoke_dsp.py karaoke_pipe_io.py; do
    [[ -f "${REPO_ROOT}/macos/$py" ]] && install -m 644 "${REPO_ROOT}/macos/$py" "${OWNTONE_PREFIX}/bin/"
  done
  info "  copied prebuilt helpers from $HELPERS_DIR"
else
  (
    cd "${REPO_ROOT}/macos"
    make install PREFIX="${OWNTONE_PREFIX}"
  )
fi

# Soloist updater lives next to the Soloist binary (LaunchAgent path).
install -m 755 "${REPO_ROOT}/macos/update-soloist.sh" "${SOLOIST_PREFIX}/bin/update-soloist.sh"

# Render shell wrappers from templates/scripts (including start-soloist).
for example in \
  "${REPO_ROOT}/templates/scripts/start-pulseaudio.sh.example" \
  "${REPO_ROOT}/templates/scripts/run-owntone.sh.example" \
  "${REPO_ROOT}/templates/scripts/blackhole-to-pipe.sh.example"
do
  base="$(basename "${example}" .example)"
  dest="${OWNTONE_PREFIX}/bin/${base}"
  render_template "${example}" "${dest}"
  chmod 755 "${dest}"
  info "  installed ${dest}"
done

render_template "${REPO_ROOT}/templates/scripts/start-soloist.sh.example" "${SOLOIST_PREFIX}/bin/start-soloist.sh"
chmod 755 "${SOLOIST_PREFIX}/bin/start-soloist.sh"
info "  installed ${SOLOIST_PREFIX}/bin/start-soloist.sh"

# Check that macOS has loaded the BlackHole 2ch device, and offer to load it.
ensure_blackhole_device

# Pin BlackHole to Spotify's native 44.1 kHz if the device is present.
# Read the current rate first and only change it when it differs, so re-running
# setup or an upgrade does not touch a device that is already at 44.1 kHz.
if [[ -x "${OWNTONE_PREFIX}/bin/blackhole-rate" ]]; then
  BLACKHOLE_RATE="$("${OWNTONE_PREFIX}/bin/blackhole-rate" 2>/dev/null | head -1 | tr -d '[:space:]' || true)"
  if [[ "${BLACKHOLE_RATE}" == "44100.0" || "${BLACKHOLE_RATE}" == "44100" ]]; then
    info "  BlackHole sample rate already 44100 Hz, left unchanged"
  elif [[ -z "${BLACKHOLE_RATE}" ]]; then
    info "  BlackHole device not found yet (it may need a reboot after cask install)"
  elif "${OWNTONE_PREFIX}/bin/blackhole-rate" 44100 >/dev/null 2>&1; then
    info "  BlackHole sample rate changed from ${BLACKHOLE_RATE} to 44100 Hz"
  else
    info "  could not set BlackHole rate (currently ${BLACKHOLE_RATE})"
  fi
fi

# ---------------------------------------------------------------------------
# [5/9] SyncRoom UI
# ---------------------------------------------------------------------------

step 5 "Installing SyncRoom UI into ${UI_PREFIX}"

# Copy the UI tree; preserve an existing local config.json if present.
rsync -a --delete \
  --exclude 'config.json' \
  --exclude 'audio-ui.log' \
  --exclude 'node_modules' \
  "${REPO_ROOT}/ui/" "${UI_PREFIX}/"
info "  UI files synced to ${UI_PREFIX}"
info "  runtime config will be ${CONFIG_PATH} (written after speaker discovery)"

# ---------------------------------------------------------------------------
# [6/9] Human step 1 — Microphone permission
# ---------------------------------------------------------------------------

step 6 "Human step: Microphone permission for blackhole-capture"

cat <<EOF
macOS treats every CoreAudio *input* stream as a microphone, including the
BlackHole virtual loopback. Without Microphone access, blackhole-capture
blocks or reads silence under launchd.

When the binary runs for the first time, macOS shows a one-time permission
prompt. Click Allow. (System Settings > Privacy & Security > Microphone if
you need to confirm later.)
EOF

if [[ "$NONINTERACTIVE" -eq 1 ]]; then
  info "  non-interactive: skipping the Microphone permission prompt."
  info "  Run setup again from Terminal to grant it, or allow blackhole-capture in"
  info "  System Settings > Privacy & Security > Microphone."
else
  request_microphone_access
fi

# ---------------------------------------------------------------------------
# [7/9] Human step 2 — Soloist + Spotify Connect
# ---------------------------------------------------------------------------

step 7 "Human step: Soloist API key and Spotify Connect pairing"

if [[ "${SKIP_SOLOIST}" -eq 1 ]]; then
  info "  skipping Soloist (--skip-soloist)"
elif [[ "${ARCH}" != "arm64" ]]; then
  cat <<EOF
  Spotify currently publishes Soloist only for Apple Silicon (arm64), not
  Intel Macs. OwnTone, BlackHole, and the SyncRoom UI can still run here.
  Re-run later with Soloist on an Apple Silicon Mac, or pass --skip-soloist.
  Docs: ${SOLOIST_DOCS_URL}
EOF
  SKIP_SOLOIST=1
else
  SOLOIST_BIN="${SOLOIST_PREFIX}/bin/soloist"
  SOLOIST_ARCHIVE="soloist_release_osx_arm64.tar.gz"
  SOLOIST_URL="${SOLOIST_CDN_BASE}/${SOLOIST_ARCHIVE}"

  SOLOIST_WAS_PRESENT=0
  [[ -x "$SOLOIST_BIN" ]] && SOLOIST_WAS_PRESENT=1

  if [[ -x "${SOLOIST_BIN}" ]]; then
    info "  Soloist already present: $("${SOLOIST_BIN}" --version 2>/dev/null || echo "${SOLOIST_BIN}")"
  else
    info "  downloading Soloist from Spotify CDN"
    TMP_SOLOIST="$(mktemp -d "${BUILD_DIR}/soloist.XXXXXX")"
    if curl -fsSL --retry 3 -o "${TMP_SOLOIST}/${SOLOIST_ARCHIVE}" "${SOLOIST_URL}"; then
      tar -xzf "${TMP_SOLOIST}/${SOLOIST_ARCHIVE}" -C "${TMP_SOLOIST}"
      [[ -f "${TMP_SOLOIST}/soloist" ]] || die "Soloist tarball had no soloist binary"
      chmod 755 "${TMP_SOLOIST}/soloist"
      xattr -d com.apple.quarantine "${TMP_SOLOIST}/soloist" 2>/dev/null || true
      mv -f "${TMP_SOLOIST}/soloist" "${SOLOIST_BIN}"
      [[ -f "${TMP_SOLOIST}/CHANGELOG.md" ]] && cp "${TMP_SOLOIST}/CHANGELOG.md" "${SOLOIST_PREFIX}/CHANGELOG.md"
      info "  installed ${SOLOIST_BIN}"
    else
      cat <<EOF
  Could not download ${SOLOIST_URL}
  Download Soloist from Spotify's portal, place the binary at:
    ${SOLOIST_BIN}
  Docs: ${SOLOIST_DOCS_URL}
EOF
      open "${SOLOIST_DOCS_URL}" 2>/dev/null || true
      pause_enter "Press Enter once ${SOLOIST_BIN} exists..."
      [[ -x "${SOLOIST_BIN}" ]] || die "Soloist binary still missing at ${SOLOIST_BIN}"
    fi
    rm -rf "${TMP_SOLOIST}"
  fi

  resolve_device_name
  SOLOIST_HAS_DATA=0
  if [[ -d "${SOLOIST_PREFIX}/data" ]] && [[ -n "$(ls -A "${SOLOIST_PREFIX}/data" 2>/dev/null)" ]]; then
    SOLOIST_HAS_DATA=1
  fi

  if [[ "${DEFER_SOLOIST_PAIR}" -eq 1 ]]; then
    info "  Soloist binary ready (device name: ${CONNECT_DEVICE_NAME}); pairing will run after services start"
  elif [[ ( "$SOLOIST_WAS_PRESENT" -eq 1 || "$SOLOIST_HAS_DATA" -eq 1 ) && "$KEEP_CONFIG" -eq 1 ]]; then
    info "  Soloist already configured (device name: ${CONNECT_DEVICE_NAME}); keeping existing API key and pairing"
  elif [[ "$NONINTERACTIVE" -eq 1 ]]; then
    info "  non-interactive: skipping Soloist API key and Spotify Connect pairing"
    info "  Pair later with: syncroom pair"
  else
  cat <<EOF

Soloist needs a Spotify Soloist API key (one-time).
Opening the Spotify developer dashboard in your browser. Create or copy a
Soloist-capable key, then paste it below when setup-api-key prompts.
EOF
  open "${SOLOIST_PORTAL_URL}" 2>/dev/null || info "  open ${SOLOIST_PORTAL_URL} in a browser"

  "${SOLOIST_BIN}" setup-api-key --data-dir "${SOLOIST_PREFIX}/data"

  cat <<EOF

Next: pair Spotify Connect.
  1. Soloist will advertise this Mac as: "${CONNECT_DEVICE_NAME}"
  2. Open Spotify on your phone or Mac -> Devices (Connect) -> tap "${CONNECT_DEVICE_NAME}"
  3. Wait for pairing to finish (or press Ctrl-C to skip and run "syncroom pair" later)
EOF
  # Foreground pair; user completes in Spotify, then Ctrl-C or the command exits.
  set +e
  "${SOLOIST_BIN}" -n "${CONNECT_DEVICE_NAME}" --data-dir "${SOLOIST_PREFIX}/data" --pair
  pair_status=$?
  set -e
  if [[ "${pair_status}" -ne 0 ]]; then
    info "  soloist --pair exited with status ${pair_status} (continuing; you can re-pair later with: syncroom pair)"
  else
    info "  Soloist pairing finished"
  fi
  fi
fi

# ---------------------------------------------------------------------------
# [8/9] LaunchAgents
# ---------------------------------------------------------------------------

step 8 "Installing and loading LaunchAgents"

BREW_BIN="$(brew --prefix)/bin"
# PATH used inside plists: both Apple Silicon and Intel Homebrew prefixes.
PLIST_PATH="${BREW_BIN}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"

render_launch_agent() {
  local name="$1"
  local example="$2"
  local dest
  dest="$(launch_agent_path "${name}")"
  render_template "${example}" "${dest}"

  # Rewrite agents that need env vars the stock templates do not carry.
  if [[ "${name}" == "audio-ui" ]]; then
    cat >"${dest}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>$(launch_agent_label audio-ui)</string>
	<key>ProgramArguments</key>
	<array>
		<string>${NODE_BIN}</string>
		<string>${UI_PREFIX}/server.mjs</string>
	</array>
	<key>WorkingDirectory</key>
	<string>${UI_PREFIX}</string>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ThrottleInterval</key>
	<integer>5</integer>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>${PLIST_PATH}</string>
		<key>PORT</key>
		<string>8080</string>
		<key>HOST</key>
		<string>0.0.0.0</string>
		<key>CONFIG_PATH</key>
		<string>${CONFIG_PATH}</string>
	</dict>
	<key>StandardOutPath</key>
	<string>${UI_PREFIX}/audio-ui.log</string>
	<key>StandardErrorPath</key>
	<string>${UI_PREFIX}/audio-ui.log</string>
</dict>
</plist>
EOF
  elif [[ "${name}" == "soloist-updater" ]]; then
    cat >"${dest}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>$(launch_agent_label soloist-updater)</string>
	<key>ProgramArguments</key>
	<array>
		<string>${SOLOIST_PREFIX}/bin/update-soloist.sh</string>
	</array>
	<key>StartCalendarInterval</key>
	<dict>
		<key>Weekday</key>
		<integer>1</integer>
		<key>Hour</key>
		<integer>4</integer>
		<key>Minute</key>
		<integer>0</integer>
	</dict>
	<key>EnvironmentVariables</key>
	<dict>
		<key>SOLOIST_HOME</key>
		<string>${SOLOIST_PREFIX}</string>
		<key>SOLOIST_LABEL</key>
		<string>$(launch_agent_label soloist)</string>
		<key>PATH</key>
		<string>${PLIST_PATH}</string>
	</dict>
	<key>StandardOutPath</key>
	<string>${SOLOIST_PREFIX}/log/update-soloist.launchd.log</string>
	<key>StandardErrorPath</key>
	<string>${SOLOIST_PREFIX}/log/update-soloist.launchd.log</string>
</dict>
</plist>
EOF
  fi
  info "  wrote ${dest}"
}

render_launch_agent pulseaudio "${REPO_ROOT}/templates/launchd/pulseaudio.plist.example"
render_launch_agent owntone "${REPO_ROOT}/templates/launchd/owntone.plist.example"
render_launch_agent blackhole-bridge "${REPO_ROOT}/templates/launchd/blackhole-bridge.plist.example"
render_launch_agent soloist "${REPO_ROOT}/templates/launchd/soloist.plist.example"
render_launch_agent soloist-updater "${REPO_ROOT}/templates/launchd/soloist-updater.plist.example"
render_launch_agent audio-ui "${REPO_ROOT}/templates/launchd/audio-ui.plist.example"

# Load in dependency order. Soloist only if we did not skip it and the binary exists.
bootstrap_agent pulseaudio
bootstrap_agent owntone
bootstrap_agent blackhole-bridge
if [[ "${SKIP_SOLOIST}" -eq 0 && -x "${SOLOIST_PREFIX}/bin/soloist" ]]; then
  bootstrap_agent soloist
  bootstrap_agent soloist-updater
else
  info "  skipping soloist / soloist-updater LaunchAgents (Soloist not installed)"
fi
bootstrap_agent audio-ui

# ---------------------------------------------------------------------------
# [9/9] Discover speakers + finish
# ---------------------------------------------------------------------------

step 9 "Waiting for OwnTone and writing syncroom-config.json"

info "  waiting for http://127.0.0.1:3689/api/outputs ..."
OWNTONE_READY=0
OWNTONE_WAIT_SECS=60
# With --defer-config and --no-start, OwnTone was not started by this run, so
# do not wait a full minute for it.
if [[ "$DEFER_CONFIG" -eq 1 && "$NO_START" -eq 1 ]]; then
  OWNTONE_WAIT_SECS=3
fi
for _ in $(seq 1 "$OWNTONE_WAIT_SECS"); do
  if curl -fsS --max-time 2 "http://127.0.0.1:3689/api/outputs" >/dev/null 2>&1; then
    OWNTONE_READY=1
    break
  fi
  sleep 1
done

if [[ "${OWNTONE_READY}" -ne 1 ]]; then
  info "  OwnTone API did not become ready in time."
  info "  Check: ${OWNTONE_PREFIX}/var/log/owntone.launchd.log"
  if [[ "$DEFER_CONFIG" -eq 1 && ! -f "${CONFIG_PATH}" ]]; then
    info "  not writing ${CONFIG_PATH} yet; speakers are discovered when the services start."
  else
    info "  You can re-run discovery later; writing a minimal config for now."
  fi
fi

WRITE_CONFIG=1
if [[ -f "${CONFIG_PATH}" ]]; then
  if [[ "$KEEP_CONFIG" -eq 1 ]]; then
    WRITE_CONFIG=0
    info "  keeping existing ${CONFIG_PATH} (--keep-config)"
    sync_device_name_in_config
  elif ask_confirm "${CONFIG_PATH} already exists. Overwrite with auto-discovered speakers?"; then
    WRITE_CONFIG=1
  else
    WRITE_CONFIG=0
    info "  keeping existing ${CONFIG_PATH}"
  fi
fi

if [[ "$DEFER_CONFIG" -eq 1 && "${OWNTONE_READY}" -ne 1 && ! -f "${CONFIG_PATH}" ]]; then
  WRITE_CONFIG=0
fi

if [[ "${WRITE_CONFIG}" -eq 1 ]]; then
  OUTPUTS_JSON='{"outputs":[]}'
  if [[ "${OWNTONE_READY}" -eq 1 ]]; then
    OUTPUTS_JSON="$(curl -fsS --max-time 5 "http://127.0.0.1:3689/api/outputs")"
  fi

  resolve_device_name
  CONFIG_PATH="${CONFIG_PATH}" \
  OWNTONE_PREFIX="${OWNTONE_PREFIX}" \
  USER_NAME="${USER}" \
  CONNECT_DEVICE_NAME="${CONNECT_DEVICE_NAME}" \
  OUTPUTS_JSON="${OUTPUTS_JSON}" \
  "${NODE_BIN}" <<'NODE'
const fs = require("fs");
const path = process.env.CONFIG_PATH;
const user = process.env.USER_NAME;
const owntonePrefix = process.env.OWNTONE_PREFIX;
let data;
try {
  data = JSON.parse(process.env.OUTPUTS_JSON || '{"outputs":[]}');
} catch (err) {
  data = { outputs: [] };
}
const wanted = new Set(["AirPlay", "AirPlay 2", "Chromecast", "Pulseaudio"]);
const outputs = (data.outputs || []).filter((o) => wanted.has(o.type));
const names = outputs.map((o) => o.name);
const airplay = outputs.find((o) => o.type === "AirPlay" || o.type === "AirPlay 2");
const config = {
  port: 8080,
  host: "0.0.0.0",
  owntone_url: "http://127.0.0.1:3689",
  soloist_ws_url: "ws://127.0.0.1:8081",
  airplay_probe_host: "",
  airplay_probe_port: 7000,
  airplay_probe_label: airplay ? airplay.name : "AirPlay receiver",
  owntone_launchd_label: "com." + user + ".owntone",
  connect_device_name: process.env.CONNECT_DEVICE_NAME || "SyncRoom",
  hide_self_airplay: true,
  auto_pause_idle_sec: 20,
  owntone_log_path: pathJoin(owntonePrefix, "var/log/owntone.log"),
  presets: {
    "all-speakers": {
      label: "All Speakers",
      outputs: ["*"],
    },
  },
};
function pathJoin(a, b) {
  return String(a).replace(/\/+$/, "") + "/" + String(b).replace(/^\/+/, "");
}
fs.writeFileSync(path, JSON.stringify(config, null, 2) + "\n");
console.log("  discovered " + names.length + " output(s): " + (names.join(", ") || "(none yet)"));
console.log("  wrote " + path);
NODE

  # Reload UI so it picks up the new config.
  if [[ "${NO_START}" -eq 0 ]] && launchctl print "gui/$(id -u)/$(launch_agent_label audio-ui)" >/dev/null 2>&1; then
    launchctl kickstart -k "gui/$(id -u)/$(launch_agent_label audio-ui)" >/dev/null 2>&1 || true
  fi
fi

if [[ "${QUIET_SUMMARY}" -eq 0 ]]; then
LAN_IP="$(ipconfig getifaddr en0 2>/dev/null || true)"
if [[ -z "${LAN_IP}" ]]; then
  LAN_IP="$(ipconfig getifaddr en1 2>/dev/null || true)"
fi

echo
echo "========================================"
echo " SyncRoom install complete"
echo "========================================"
echo "  Local UI:   http://localhost:8080"
if [[ -n "${LAN_IP}" ]]; then
  echo "  LAN UI:     http://${LAN_IP}:8080"
else
  echo "  LAN UI:     http://<this-mac-lan-ip>:8080"
fi
echo "  Config:     ${CONFIG_PATH}"
echo "  OwnTone:    ${OWNTONE_PREFIX}"
echo "  Soloist:    ${SOLOIST_PREFIX}"
echo
echo "Optional: tune speaker offsets with the click-sync tools:"
echo "  python3 ${REPO_ROOT}/calibration/generate-click-sync.py"
echo "  python3 ${REPO_ROOT}/calibration/measure-sync.py <recording> --trace"
fi

# Record the files this install owns, so "syncroom uninstall" can remove only
# those and leave anything else under the prefix alone. Entries from an earlier
# manifest are kept, so files dropped by a later version are still removed.
write_install_manifest() {
  local manifest="${PREFIX}/.syncroom-manifest"
  local tmp="${manifest}.new.$$"
  local rel f
  {
    echo "# SyncRoom install manifest v1"
    echo "# Written by install.sh. Each line is: program|data <tab> path relative to the prefix."
    echo "# program files are removed by uninstall; data is kept unless uninstall --purge."
    if [[ -f "${manifest}" ]]; then
      grep -v '^#' "${manifest}" || true
    fi
    for rel in \
      owntone/sbin/owntone \
      owntone/lib/libinotify.0.dylib \
      owntone/lib/libinotify.dylib \
      owntone/lib/libinotify.a \
      owntone/lib/libinotify.la \
      owntone/lib/pkgconfig/libinotify.pc \
      owntone/include/sys/inotify.h \
      owntone/lib/owntone/owntone-sqlext.so \
      owntone/lib/owntone/owntone-sqlext.la \
      owntone/etc/owntone.conf.dist \
      owntone/etc/systemd/system/owntone.service \
      owntone/etc/systemd/system/owntone@.service \
      owntone/bin/blackhole-capture \
      owntone/bin/blackhole-rate \
      owntone/bin/coreaudio-id \
      owntone/bin/blackhole-to-pipe.py \
      owntone/bin/blackhole-to-pipe.sh \
      owntone/bin/karaoke_dsp.py \
      owntone/bin/karaoke_pipe_io.py \
      owntone/bin/karaoke_worker.py \
      owntone/bin/run-owntone.sh \
      owntone/bin/start-pulseaudio.sh \
      owntone/media/spotify.pipe \
      soloist/bin/soloist \
      soloist/bin/start-soloist.sh \
      soloist/bin/update-soloist.sh \
      soloist/CHANGELOG.md
    do
      if [[ -f "${PREFIX}/${rel}" || -L "${PREFIX}/${rel}" || -p "${PREFIX}/${rel}" ]]; then
        printf 'program\t%s\n' "${rel}"
      fi
    done
    for rel in owntone/share/doc/owntone owntone/share/man owntone/share/owntone; do
      [[ -d "${PREFIX}/${rel}" ]] || continue
      while IFS= read -r -d '' f; do
        printf 'program\t%s\n' "${f#${PREFIX}/}"
      done < <(find "${PREFIX}/${rel}" \( -type f -o -type l \) -print0)
    done
    while IFS= read -r -d '' f; do
      rel="${f#${REPO_ROOT}/ui/}"
      if [[ -f "${UI_PREFIX}/${rel}" || -L "${UI_PREFIX}/${rel}" ]]; then
        printf 'program\t%s\n' "ui/${rel}"
      fi
    done < <(find "${REPO_ROOT}/ui" -type f -print0)
    if [[ -f "${OWNTONE_CONF}" ]]; then
      printf 'data\t%s\n' "owntone/etc/owntone.conf"
    fi
    if [[ -f "${CONFIG_PATH}" ]]; then
      printf 'data\t%s\n' "syncroom-config.json"
    fi
  } | awk -F '\t' 'NR <= 3 { print; next } NF == 2 && !seen[$2]++' > "${tmp}"
  mv -f "${tmp}" "${manifest}"
  info "  recorded installed files in ${manifest}"
}
write_install_manifest

if [[ "${QUIET_SUMMARY}" -eq 0 ]]; then
echo
echo "Uninstall later with:  ${REPO_ROOT}/uninstall.sh"
echo "  (removes only the files SyncRoom installed; add --purge to remove config too)"
echo
fi
