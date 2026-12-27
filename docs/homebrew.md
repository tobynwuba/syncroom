# Homebrew install (prepared, not published yet)

The tap files are prepared locally and are not in a GitHub repository yet.

    brew trust tobynwuba/tap
    brew install tobynwuba/tap/syncroom
    syncroom setup

`syncroom setup` reuses `install.sh` with these options:

- `--owntone-bin` copies the patched OwnTone built by `syncroom-owntone`, together with
  its libinotify library, and points the copy at that library relative to itself
  (`@loader_path/../lib`), so it keeps working if the Homebrew keg moves
- `--defer-config` leaves `syncroom-config.json` unwritten while OwnTone is not
  reachable; `syncroom setup` and `syncroom start` discover the speakers once
  OwnTone is running, and also fill in a config whose presets list no speakers
- `--helpers-dir` copies the helpers built by the formula, keeping their code signatures
- `--skip-brew` leaves Homebrew packages alone (BlackHole is installed by `syncroom setup`)
- `--keep-config` keeps an existing `syncroom-config.json`, and skips Soloist API key and pairing when Soloist is already installed
- `--no-start` writes the LaunchAgents without loading them; `syncroom setup` then loads only agents that were not already running, unless `--restart` is given
- `--agents-dir` chooses where the LaunchAgent plists go

Without these options `install.sh` behaves as before, except that it now also applies
the PulseAudio latency servo patch after the flush fix, and it only changes the
BlackHole sample rate when it is not already 44.1 kHz.

`syncroom uninstall` asks for confirmation before stopping services, removes only the
files SyncRoom installed, and refuses `/`, the home directory and directories
that do not look like a SyncRoom install. Setup records the files it installs in
`.syncroom-manifest` under the prefix, and uninstall removes only those files. Config,
the OwnTone database and Soloist pairing are kept unless you pass `--purge`. For an
install made before the manifest existed, uninstall removes a conservative list of
known program files. Other files under the prefix, such as source trees, media,
notes, patches, backups and logs, are left alone, and folders are removed only once
they are empty.

Homebrew refuses to load formulae from a tap it does not trust. If `brew install`
stops with an untrusted tap error, run `brew trust tobynwuba/tap` once, then install
again.

Setup checks that macOS has loaded the BlackHole 2ch device. If the driver is
installed but the device is missing, setup offers to restart the macOS audio
service (`sudo killall coreaudiod`, which needs an admin password). If the device
is still missing, restart the Mac and run `syncroom setup` again. Setup then
starts `blackhole-capture --microphone-status` through launchd to ask for Microphone
access, and waits until the helper reports that access is granted or denied.
Starting capture alone does not prove access, because denied access can still
deliver silence. If the helper stops with an error, setup shows it.
