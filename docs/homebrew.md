# Homebrew install (prepared, not published yet)

The tap files are prepared locally and are not in a GitHub repository yet.

    brew install tobynwuba/tap/syncroom
    syncroom setup

`syncroom setup` reuses `install.sh` with these options:

- `--owntone-bin` copies the patched OwnTone built by `syncroom-owntone`
- `--helpers-dir` copies the helpers built by the formula, keeping their code signatures
- `--skip-brew` leaves Homebrew packages alone (BlackHole is installed by `syncroom setup`)
- `--keep-config` keeps an existing `syncroom-config.json`, and skips Soloist API key and pairing when Soloist is already installed
- `--no-start` writes the LaunchAgents without loading them; `syncroom setup` then loads only agents that were not already running, unless `--restart` is given
- `--agents-dir` chooses where the LaunchAgent plists go

Without these options `install.sh` behaves as before.
