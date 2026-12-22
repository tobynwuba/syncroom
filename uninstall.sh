#!/usr/bin/env bash
# SyncRoom uninstaller for macOS.
#
# Unloads the six LaunchAgents, removes their plists, and optionally deletes
# the install prefix. Does not uninstall Homebrew packages.
#
# Usage:
#   ./uninstall.sh
#   ./uninstall.sh --prefix "$HOME/audio"
#   ./uninstall.sh --yes --keep-config
#   ./uninstall.sh --help
set -euo pipefail

PREFIX="${HOME}/audio"
ASSUME_YES=0
KEEP_CONFIG=0

AGENT_NAMES=(
  pulseaudio
  owntone
  blackhole-bridge
  soloist
  soloist-updater
  audio-ui
)

die() {
  echo "error: $*" >&2
  exit 1
}

info() {
  echo "$*"
}

usage() {
  cat <<'EOF'
SyncRoom uninstaller for macOS

Usage:
  ./uninstall.sh [options]

Options:
  --prefix <dir>   Install root to remove (default: $HOME/audio)
  --yes            Delete the prefix without an interactive prompt
  --keep-config    Preserve syncroom-config.json and owntone/etc/owntone.conf
  -h, --help       Show this help

Always:
  - launchctl bootout of the six SyncRoom LaunchAgents
  - removes ~/Library/LaunchAgents/com.$USER.<name>.plist

Never:
  - does not uninstall Homebrew formulae/casks automatically
EOF
}

ask_confirm() {
  local prompt="$1"
  local reply=""
  if [[ "${ASSUME_YES}" -eq 1 ]]; then
    return 0
  fi
  if [[ ! -t 0 ]]; then
    echo "${prompt} [non-interactive: assuming no]"
    return 1
  fi
  read -r -p "${prompt} [y/N] " reply || true
  [[ "${reply}" == "y" || "${reply}" == "Y" || "${reply}" == "yes" ]]
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --prefix)
      [[ $# -ge 2 ]] || die "--prefix requires a directory"
      PREFIX="$2"
      shift 2
      ;;
    --yes|-y)
      ASSUME_YES=1
      shift
      ;;
    --keep-config)
      KEEP_CONFIG=1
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
PREFIX="$(
  python3 -c 'import os,sys; print(os.path.abspath(sys.argv[1]))' "${PREFIX}" 2>/dev/null \
    || echo "${PREFIX}"
)"

[[ "$(uname -s)" == "Darwin" ]] || die "this uninstaller only supports macOS"

DOMAIN="gui/$(id -u)"
AGENTS_DIR="${HOME}/Library/LaunchAgents"

info "SyncRoom uninstaller"
info "  prefix: ${PREFIX}"
info "  user:   ${USER}"
echo

info "Unloading LaunchAgents..."
for name in "${AGENT_NAMES[@]}"; do
  label="com.${USER}.${name}"
  plist="${AGENTS_DIR}/${label}.plist"
  if launchctl print "${DOMAIN}/${label}" >/dev/null 2>&1; then
    launchctl bootout "${DOMAIN}/${label}" >/dev/null 2>&1 \
      || launchctl bootout "${DOMAIN}" "${plist}" >/dev/null 2>&1 \
      || true
    info "  booted out ${label}"
  else
    info "  ${label} was not loaded"
  fi
  if [[ -f "${plist}" ]]; then
    rm -f "${plist}"
    info "  removed ${plist}"
  fi
done

CONFIG_PATH="${PREFIX}/syncroom-config.json"
OWNTONE_CONF="${PREFIX}/owntone/etc/owntone.conf"

if [[ ! -d "${PREFIX}" ]]; then
  info "Prefix ${PREFIX} does not exist; LaunchAgents cleaned up."
else
  echo
  if ask_confirm "Delete install tree ${PREFIX}?"; then
    if [[ "${KEEP_CONFIG}" -eq 1 ]]; then
      KEEP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/syncroom-keep.XXXXXX")"
      [[ -f "${CONFIG_PATH}" ]] && cp -p "${CONFIG_PATH}" "${KEEP_DIR}/syncroom-config.json"
      [[ -f "${OWNTONE_CONF}" ]] && mkdir -p "${KEEP_DIR}/owntone/etc" \
        && cp -p "${OWNTONE_CONF}" "${KEEP_DIR}/owntone/etc/owntone.conf"
      rm -rf "${PREFIX}"
      mkdir -p "${PREFIX}"
      if [[ -f "${KEEP_DIR}/syncroom-config.json" ]]; then
        mkdir -p "$(dirname "${CONFIG_PATH}")"
        mv "${KEEP_DIR}/syncroom-config.json" "${CONFIG_PATH}"
        info "  preserved ${CONFIG_PATH}"
      fi
      if [[ -f "${KEEP_DIR}/owntone/etc/owntone.conf" ]]; then
        mkdir -p "$(dirname "${OWNTONE_CONF}")"
        mv "${KEEP_DIR}/owntone/etc/owntone.conf" "${OWNTONE_CONF}"
        info "  preserved ${OWNTONE_CONF}"
      fi
      rm -rf "${KEEP_DIR}"
      info "  removed ${PREFIX} (config kept)"
    else
      rm -rf "${PREFIX}"
      info "  removed ${PREFIX}"
    fi
  else
    info "Keeping ${PREFIX}"
    if [[ "${KEEP_CONFIG}" -eq 1 ]]; then
      info "(--keep-config noted; prefix was not deleted)"
    fi
  fi
fi

echo
info "Homebrew packages were left installed. To remove them yourself:"
info "  brew uninstall pulseaudio ffmpeg node autoconf automake libtool pkg-config gettext gperf bison flex libevent confuse libunistring libplist libsodium libgcrypt json-c sqlite libmxml protobuf-c libwebsockets curl gnutls openssl libantlr3c"
info "  brew uninstall --cask blackhole-2ch"
echo
info "Done."
