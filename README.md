# syncroom

An open-source multi-room audio stack for macOS on Apple Silicon. It plays Spotify in sync across AirPlay 2 speakers, Chromecast / Google Home speakers and a speaker wired to the Mac's aux output, and gives you a Roon-inspired web app (installable as a PWA) to control it from a phone, tablet or laptop.

I built this for my own flat: KEF LSX II speakers over AirPlay 2, a Google Home speaker in the bedroom over Chromecast, and a wired speaker on the Mac mini's headphone jack. After acoustic calibration the three land within about 6 to 10 ms of each other, which is well below the threshold where you notice a delay between speakers.

## How it works

~~~
 iPhone Spotify app
        |  Spotify Connect
        v
 Spotify Soloist (official headless Connect client)
        |  CoreAudio output to BlackHole2ch_UID
        v
 BlackHole 2ch virtual loopback, locked to 44.1 kHz
        |  blackhole-capture (CoreAudio HAL input, float32)
        v
 blackhole-to-pipe.py: ffmpeg float32 -> s16le 44.1 kHz stereo, silence gate,
        |                 optional on-demand Karaoke worker (Off by default)
        |  named pipe spotify.pipe
        v
 OwnTone 29.4 (pipe input, multi-protocol sync clock)
        |
        +--> AirPlay 2      --> Living Room Speakers   (offset_ms 0, reference)
        +--> PulseAudio     --> Aux Speaker            (offset_ms -6)
        +--> Chromecast     --> Bedroom Speaker        (offset_ms -155)

 SyncRoom PWA  <-->  ui/server.mjs  <-->  OwnTone REST + WebSocket
                                      <-->  Soloist WebSocket (Now Playing, transport)
~~~

- **Spotify Soloist** is Spotify's official headless Spotify Connect client. It appears in the Spotify app as a Connect device and writes the audio to BlackHole.
- **BlackHole 2ch** is a virtual CoreAudio loopback device. It is pinned to 44.1 kHz so Spotify's native 44.1 kHz stream is never resampled on the way to OwnTone.
- **blackhole-capture** reads BlackHole through a CoreAudio HAL input AudioUnit. ffmpeg's avfoundation input worked from a shell but failed or hung when started by launchd, which is why this helper exists.
- **blackhole-to-pipe.py** converts the capture to OwnTone's pipe format and gates the pipe: OwnTone's pipe_autostart starts playback on any data, even silence, so the bridge keeps the pipe closed until sound arrives, keeps it open across gaps between tracks, and closes it after 20 s of silence. When Karaoke is Off it is pure passthrough (no ML process). When Karaoke is On it spawns `karaoke_worker.py` in the configured venv only for that session.
- **Karaoke mode** (optional) removes or blends vocals in real time on the Spotify/BlackHole path. Fast mode uses Open-Unmix UMX-HQ on CPU (~2.5 s latency); Studio mode uses UVR MDX-NET Kara on CoreML with CPU fallback (~6.3 s latency). A Vocals slider (0–100%) blends instrumental with vocals without reloading the model. Hosts without the karaoke venv/models keep working normally; the UI shows Unavailable.
- **OwnTone** reads the pipe and sends the same audio to every selected output, using per-output offset_ms to line them up.
- **PulseAudio** drives the local aux output, because OwnTone's local output on macOS goes through PulseAudio.
- **SyncRoom** (ui/) is a zero-dependency Node.js server and PWA: Now Playing with artwork, room presets, per-speaker toggles and volume, a live signal path with each speaker's offset, and daemon health checks. It also watches OwnTone's log for PulseAudio underruns, auto-pauses the OwnTone pipe session when Spotify Connect is idle, and offers a one-tap Resync to re-lock the multi-room clock.

## Why not the obvious options

- **Roon** is excellent but does not support Spotify, which is what I mostly listen to.
- **Airfoil** does multi-output routing on macOS, but it is commercial and closed source. I wanted something open and hackable.
- **Google Home speaker groups** sync Chromecast speakers, and speakers that support Cast, but a speaker wired to the Mac's aux output cannot join a group.
- **librespot** was my first open-source plan for Spotify. Spotify is retiring the legacy authentication method librespot relies on, so I moved to Soloist instead.

## Requirements

- A Mac running macOS, logged in as the user that stays on screen (audio follows the active console user). Apple Silicon is required for Spotify Soloist; OwnTone, BlackHole and the SyncRoom UI also build on Intel.
- Xcode Command Line Tools (`xcode-select --install`) to build the helpers and OwnTone.
- [Homebrew](https://brew.sh/).
- [Spotify Soloist](https://developer.spotify.com/) and a Soloist API key from Spotify (Apple Silicon only). Soloist is not included in this repository.
- For calibration: Python 3 with numpy, and ffmpeg.

## Quickstart

With Homebrew, trust the tap once before installing:

~~~
brew trust tobynwuba/tap
brew install tobynwuba/tap/syncroom
syncroom setup
~~~

From a checkout:

~~~
git clone https://github.com/tobynwuba/syncroom.git
cd syncroom
./install.sh
~~~

`install.sh` installs Homebrew dependencies (including BlackHole 2ch), builds OwnTone 29.4 with the SyncRoom pulse patch, builds the macOS helpers, installs the SyncRoom UI, loads the LaunchAgents, and writes `~/audio/syncroom-config.json` from speakers OwnTone discovers on the LAN.

Two interactive prompts:

1. **Microphone permission**: setup starts `blackhole-capture` through launchd, the way it runs normally, so macOS asks once for Microphone access for `blackhole-capture` itself. Click Allow. `blackhole-capture --microphone-status` reports its own Microphone permission, and setup waits until that is granted or denied. Starting capture alone does not prove access, because denied access can still deliver silence. If the helper stops with an error, setup shows it.
2. **Soloist API key + Spotify Connect** — the installer opens Spotify's developer dashboard, runs `soloist setup-api-key`, then `soloist --pair` so you can tap **SyncRoom** in the Spotify app.

When it finishes, open `http://localhost:8080` (or `http://<mac-lan-ip>:8080` from your phone) and optionally add it to the home screen as a PWA. Uninstall with `./uninstall.sh`. It asks before stopping anything and removes only the files SyncRoom installed, keeping config, the OwnTone database and Soloist pairing unless you pass `--purge`. Other files under the install folder, such as source trees, media, notes, patches, backups and logs, are left alone.

Useful flags: `--prefix <dir>` (default `$HOME/audio`), `--skip-owntone-build`, `--skip-soloist`, `--help`.

### Install layout

~~~
~/audio/
  owntone/               OwnTone prefix (bin, etc, media, sbin, var), helpers in bin/
  soloist/               Soloist binary, data, cache, logs
  ui/                    SyncRoom server and PWA
  karaoke-venv/          Optional: onnxruntime venv + models/ for Karaoke mode
  syncroom-config.json   UI config (speakers, optional karaoke_python paths)
~~~

### Manual install (optional)

If you prefer to wire each piece yourself, or to customise paths before the first LaunchAgent load:

1. **Install BlackHole 2ch** and set it to 44.1 kHz: `blackhole-rate 44100`.
2. **Build OwnTone 29.4** into `~/audio/owntone`, applying the patch in `patches/` first (see below). OwnTone needs `--enable-chromecast --with-pulseaudio` and [libinotify-kqueue](https://github.com/libinotify-kqueue/libinotify-kqueue).
3. **Build the helpers**: `cd macos && make install` puts `blackhole-capture`, `coreaudio-id`, `blackhole-rate`, `blackhole-to-pipe.py`, `karaoke_worker.py` and `karaoke_dsp.py` in `~/audio/owntone/bin`.
4. **Create the pipe**: `mkfifo ~/audio/owntone/media/spotify.pipe`.
5. **Install Soloist** into `~/audio/soloist/bin` from Spotify's official download, following Spotify's instructions for the API key.
6. **Copy the templates**, replacing `YOUR_USER` with your macOS user name:
   - `templates/owntone.conf.example` to `~/audio/owntone/etc/owntone.conf`, with your speaker names and offsets.
   - `templates/scripts/start-soloist.sh.example` to `~/audio/soloist/bin/start-soloist.sh`.
   - `templates/scripts/*.example` (the OwnTone helpers) to `~/audio/owntone/bin/` (drop the `.example` suffix).
   - `templates/launchd/*.plist.example` to `~/Library/LaunchAgents/` as `com.$USER.<name>.plist`.
   - `macos/update-soloist.sh` to `~/audio/soloist/bin/`.
7. **Copy `ui/`** to `~/audio/ui`, then copy `ui/config.example.json` to `~/audio/syncroom-config.json` (or `ui/config.json`) and set your OwnTone output names, presets and launchd label. Point the UI LaunchAgent at it with `CONFIG_PATH`.
8. **Load the LaunchAgents** in order: PulseAudio, OwnTone, the BlackHole bridge, Soloist, the Soloist updater, and the UI.

   ~~~
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.$USER.pulseaudio.plist
   ~~~

9. Open `http://<mac-lan-ip>:8080` and add it to your home screen to install the PWA.
10. Calibrate the offsets (see below).

## macOS gotchas

These are the problems that cost me the most time.

**PulseAudio crashes with module-coreaudio-detect.** On my Mac, PulseAudio 17.0 aborted on a nameless virtual CoreAudio device. templates/scripts/start-pulseaudio.sh.example starts PulseAudio with -n (no default configuration) and loads only module-native-protocol-unix and one module-coreaudio-device.

**CoreAudio object_id values change.** PulseAudio's module-coreaudio-device takes a numeric object_id, and the id of the headphone output changed across coreaudiod restarts and reboots. coreaudio-id resolves the id from the stable device UID (BuiltInHeadphoneOutputDevice) every time PulseAudio starts.

**Local output on Macs with built-in speakers.** Earlier versions always sent the local output to the headphone/aux jack (BuiltInHeadphoneOutputDevice), so on a MacBook with nothing plugged into the jack, `This Mac (Local)` played to an empty jack. `coreaudio-id --local-output` now picks the device each time PulseAudio starts: the headphone/aux jack when the jack reports a plug (the HPDetect property of the built-in audio codec in the IORegistry), otherwise the built-in speakers. The jack device can stay listed while nothing is plugged in, so its presence alone is not used. If the jack state cannot be read, it uses the jack when that is the macOS default output, and the built-in speakers otherwise. It never picks BlackHole, which is the capture device. Set `SYNCROOM_LOCAL_OUTPUT_UID` in the PulseAudio LaunchAgent to force a device UID. Run `~/audio/owntone/bin/coreaudio-id --local-output --explain` to see the choice and why. The choice is only made when PulseAudio starts, so restart PulseAudio after plugging in or unplugging the jack.

**Microphone permission for blackhole-capture under launchd.** macOS gates every CoreAudio input stream behind the Microphone privacy permission, including virtual loopback devices such as BlackHole, even on a Mac with no microphone. Without it the helper blocks or reads silence. Grant Microphone access to blackhole-capture itself. Because macOS ties the grant to the binary, rebuilding it can reset the permission, so check it again after a rebuild.

**Local Network privacy and UDP 5353 for Soloist.** Soloist opens its own raw UDP 5353 multicast socket for discovery instead of going through mDNSResponder. macOS Local Network privacy (and any application firewall) must allow the soloist binary, otherwise the Connect device does not show up in the Spotify app. Processes inherit Local Network restrictions from the app that launched them, so run the stack as LaunchAgents of the user on screen.

**Local Network privacy and the UI AirPlay health probe.** On macOS Sequoia / macOS 26+, a `node` process started by launchd (for example `/usr/local/bin/node` from the UI LaunchAgent) can get `connect EHOSTUNREACH <lan-ip>:7000` when opening a direct TCP socket to a LAN AirPlay speaker, even while `/usr/bin/nc` and OwnTone reach port 7000 cleanly. The UI keeps the fast Node RTSP `GET /info` probe as the primary check, then falls back to `/usr/bin/nc` on `EHOSTUNREACH` / `EACCES` / `EPERM`. You can also grant Local Network access to the node binary used by the LaunchAgent if you want the direct probe to succeed.

**Audio follows the user on screen.** CoreAudio hardware follows the active console user. Run the audio LaunchAgents as that user.

**OwnTone pulse.c abort when stopping or toggling outputs.** OwnTone 29.4 could abort with SIGABRT inside libpulse's pa_stream_cork, called from pulse_device_flush during playback_stop. A PulseAudio session exists with stream == NULL until the first audio write, and stopping playback or toggling speakers in that window passed NULL to pa_stream_cork. patches/owntone-pulse-null-stream-flush.patch skips the cork and flush when there is no ready stream, still reports completion, and fixes two error paths that returned while holding the mainloop lock. Apply it to the 29.4 source before building:

~~~
cd owntone-server/src/outputs
patch -p0 < /path/to/syncroom/patches/owntone-pulse-null-stream-flush.patch
~~~

**Offsets and unclean shutdowns.** Offsets changed in OwnTone's web UI are only saved on a clean shutdown, so a crash loses them. Put your calibrated offset_ms values in owntone.conf, and update the file if you change them later.

**Stale PulseAudio state.** If PulseAudio restarts while OwnTone is running, OwnTone's PulseAudio output can get stuck until OwnTone is restarted (launchctl kickstart -k gui/$(id -u)/com.$USER.owntone). run-owntone.sh waits for the PulseAudio socket at startup.

**Long Spotify Connect sessions drift.** BlackHole keeps streaming silence while Soloist is connected, so OwnTone can hold a single pipe session open for hours until PulseAudio underruns and speakers slip. SyncRoom watches `owntone.log` for underrun lines, surfaces a Resync banner in the PWA, and (by default after 20 s of Spotify idle) stops OwnTone so the next play starts a fresh clock. Configure with `auto_pause_idle_sec` / `AUTO_PAUSE_IDLE_SEC` (0 disables) and `owntone_log_path` / `OWNTONE_LOG_PATH`.

**Soloist builds expire after 90 days.** The binary exits with code 10 once it expires; the API key does not expire. macos/update-soloist.sh runs weekly from soloist-updater.plist.example, does nothing until the installed build is 75 days old, then downloads the current release, checks that it is signed by Spotify's Developer ID team, swaps it in atomically and restarts Soloist.

**AirPlay receivers can hang.** After many connect and disconnect cycles, an AirPlay receiver can accept TCP connections but stop answering RTSP GET /info. The UI health check probes this; power-cycling the speaker clears it.

## Acoustic calibration

Delays differ per protocol, so I measured them acoustically rather than by ear.

1. Generate the test track and copy it into OwnTone's library folder, then let OwnTone scan it:

   ~~~
   python3 calibration/generate-click-sync.py click-sync.wav
   ~~~

   It is 30 s of 44.1 kHz 16-bit stereo audio with a 5 ms, 2 kHz Hann-windowed click every 1.000 s.

2. Enable two speakers, play the track, and record about 30 s on a phone placed where you normally listen.

3. Measure the recording:

   ~~~
   python3 calibration/measure-sync.py recording.m4a --trace
   ~~~

   The tool decodes the recording with ffmpeg, correlates it with the click (matched filter), folds the envelope modulo 1.000 s, takes the median across all cycles to reject background noise, and lists the peaks in ms relative to the strongest peak.

4. Room reflections also produce peaks, often 5 to 40 ms after the direct sound. To tell them apart, change one speaker's offset_ms by a known amount (for example -20 ms), record again, and compare:

   ~~~
   python3 calibration/measure-sync.py before.m4a --compare after.m4a
   ~~~

   The tool aligns the two folded envelopes by cross-correlation and marks peaks that stayed in place and peaks that appear in only one recording. Peaks that stay put are reflections or the reference speaker; the peaks that changed belong to the speaker you adjusted. Keep the phone in the same place for both recordings.

5. Set each speaker's offset_ms in owntone.conf so its arrival lines up with the reference speaker, then verify with all speakers playing.

My results: the aux speaker was 6 ms behind the AirPlay 2 speakers, so offset_ms = -6; the Chromecast speaker was 154 ms behind, so offset_ms = -155. Your numbers will differ.

## Repository layout

~~~
install.sh      One-command macOS installer (narrated steps, LaunchAgents, discovery)
uninstall.sh    Matching uninstaller (asks first, then unloads LaunchAgents and
                removes only the files SyncRoom installed)
ui/             SyncRoom server entrypoint (server.mjs), lib/ modules, PWA assets,
                config.example.json, and tests/
macos/          blackhole-capture, coreaudio-id, blackhole-rate, blackhole-to-pipe.py,
                karaoke_worker.py, karaoke_dsp.py, karaoke_pipe_io.py, update-soloist.sh,
                Makefile
calibration/    generate-click-sync.py, measure-sync.py
patches/        OwnTone 29.4 pulse.c NULL-stream flush fix
templates/      owntone.conf, scripts/ (Soloist + helpers), LaunchAgent plists
~~~

## Karaoke (optional)

Karaoke is Off by default and costs nothing until you turn it on. To enable it on a Mac:

1. Create a venv (example): `python3 -m venv ~/audio/karaoke-venv && ~/audio/karaoke-venv/bin/pip install onnxruntime numpy scipy`
2. Place models under `~/audio/karaoke-venv/models/` — `umx/model.onnx` (Fast) and/or `UVR_MDXNET_KARA.onnx` (Studio).
3. Optionally set `karaoke_python` / `karaoke_models_dir` in `~/audio/syncroom-config.json` if you use non-default paths.
4. In the SyncRoom PWA, open the Karaoke chip on Now Playing: toggle On, set Vocals 0–100%, pick Fast or Studio.

The UI exposes `GET` / `POST /api/karaoke` and includes a `karaoke` object in `/api/state` and SSE `/api/events`. Without the venv/models, SyncRoom keeps working; Karaoke shows as Unavailable.

## Tests

From the repo root (no npm dependencies):

~~~
npm test
~~~

That runs the Node tests under `ui/tests/` (including Karaoke API/state wiring) and the Python DSP unit tests in `macos/test_karaoke_dsp.py` (stdlib-only; skips gracefully if needed).

## Credits

This project builds on the work of others:

- [OwnTone](https://github.com/owntone/owntone-server) by the OwnTone contributors, the multi-protocol sync engine (AirPlay 2, Chromecast and local output). OwnTone is licensed under GPLv2 or later. This repository only contains a small patch against its source and does not bundle OwnTone binaries.
- [BlackHole](https://existential.audio/blackhole/) by Existential Audio, the virtual loopback audio device.
- Spotify Soloist, Spotify's headless Spotify Connect client. Soloist is proprietary and is not included in this repository; download it from Spotify.
- [PulseAudio](https://www.freedesktop.org/wiki/Software/PulseAudio/), used for the local aux output.
- [FFmpeg](https://ffmpeg.org/), used for format conversion in the bridge and for decoding recordings in the calibration tools.
- [libinotify-kqueue](https://github.com/libinotify-kqueue/libinotify-kqueue), which provides inotify on macOS for OwnTone's library watcher.

## License

The code in this repository is released under the [MIT License](LICENSE). The OwnTone patch in patches/ is a modification of OwnTone source code and remains under OwnTone's GPLv2-or-later license.
