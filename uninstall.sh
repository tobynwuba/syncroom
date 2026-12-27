#!/usr/bin/env bash
# SyncRoom uninstaller for macOS.
#
# Uses the same safe uninstall as "syncroom uninstall": it asks for
# confirmation before stopping anything, unloads the six LaunchAgents, removes
# their plists, and removes only the files SyncRoom installed. The install
# manifest (.syncroom-manifest) lists those files; installs made before the
# manifest existed use a conservative list of known program files. Config, the
# OwnTone database and Soloist pairing are kept unless --purge is given, and
# other files under the prefix (source trees, media, notes, patches, backups,
# logs) are left alone. Does not uninstall Homebrew packages.
#
# Usage:
#   ./uninstall.sh
#   ./uninstall.sh --prefix "$HOME/audio"
#   ./uninstall.sh --yes
#   ./uninstall.sh --yes --purge
#   ./uninstall.sh --help
set -euo pipefail

# Resolve symlinks so the script finds bin/syncroom next to the checkout or
# in the Homebrew layout (uninstall.sh in libexec, syncroom in bin).
SOURCE="${BASH_SOURCE[0]}"
while [[ -L "${SOURCE}" ]]; do
  DIR="$(cd "$(dirname "${SOURCE}")" && pwd)"
  SOURCE="$(readlink "${SOURCE}")"
  [[ "${SOURCE}" != /* ]] && SOURCE="${DIR}/${SOURCE}"
done
SCRIPT_DIR="$(cd "$(dirname "${SOURCE}")" && pwd)"

die() {
  echo "error: $*" >&2
  exit 1
}

usage() {
  cat <<'USAGE'
SyncRoom uninstaller for macOS

Usage:
  ./uninstall.sh [options]

Options:
  --prefix <dir>   Install root (default: $HOME/audio)
  --yes            Do not ask for confirmation
  --keep-config    Keep config, the OwnTone database and Soloist pairing.
                   This is the default, so the option is accepted for
                   compatibility and changes nothing.
  --purge          Also remove config, the OwnTone config, the database and
                   Soloist pairing data
  -h, --help       Show this help

Before stopping anything, the uninstaller asks for confirmation. Without a
terminal and without --yes, it stops and deletes nothing.

It then:
  - unloads the six SyncRoom LaunchAgents
  - removes ~/Library/LaunchAgents/com.$USER.<name>.plist
  - removes only the files SyncRoom installed, listed in .syncroom-manifest
    (or a conservative list of known program files for older installs)
  - keeps config, the OwnTone database and Soloist pairing unless --purge

It never deletes the whole install folder, so other files under the prefix
stay, and folders are removed only once they are empty. It does not uninstall
Homebrew formulae or casks.
USAGE
}

SYNCROOM=""
for cand in "${SCRIPT_DIR}/bin/syncroom" "${SCRIPT_DIR}/../bin/syncroom"; do
  if [[ -f "${cand}" ]]; then
    SYNCROOM="${cand}"
    break
  fi
done
[[ -n "${SYNCROOM}" ]] || die "cannot find bin/syncroom next to ${SCRIPT_DIR}"

args=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --prefix)
      [[ $# -ge 2 ]] || die "--prefix requires a directory"
      args+=(--prefix "$2")
      shift 2
      ;;
    --prefix=*)
      args+=(--prefix "${1#--prefix=}")
      shift
      ;;
    --yes|-y)
      args+=(--yes)
      shift
      ;;
    --keep-config)
      # Kept for compatibility. Config is kept by default now.
      shift
      ;;
    --purge)
      args+=(--purge)
      shift
      ;;
    --agents-dir)
      [[ $# -ge 2 ]] || die "--agents-dir requires a directory"
      args+=(--agents-dir "$2")
      shift 2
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

[[ "$(uname -s)" == "Darwin" ]] || die "this uninstaller only supports macOS"

if [[ ${#args[@]} -gt 0 ]]; then
  exec bash "${SYNCROOM}" uninstall "${args[@]}"
fi
exec bash "${SYNCROOM}" uninstall
