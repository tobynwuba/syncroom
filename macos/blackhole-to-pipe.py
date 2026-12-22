#!/usr/bin/env python3
"""Bridge BlackHole 2ch -> OwnTone named pipe, with a silence gate.

Capture: ~/audio/owntone/bin/blackhole-capture reads BlackHole 2ch through a
CoreAudio HAL input AudioUnit (native float32, stereo, at BlackHole's
nominal sample rate; the helper follows the device format) and writes it to
stdout. ffmpeg converts that to s16le / 44100 Hz / stereo, OwnTone's pipe format
(pipe_sample_rate = 44100, pipe_bits_per_sample = 16).
(ffmpeg's avfoundation input worked from a shell but failed or hung when run from
launchd, hence the HAL helper.)

OwnTone's pipe_autostart starts playback as soon as ANY data is written to the pipe
(verified: 0.1 s of zeros autostarted it) and stops reading when the writer closes.
A bridge that streams continuously would keep OwnTone busy with silence forever.

So this gate:
  - keeps the pipe CLOSED while BlackHole is silent (nothing playing into it);
  - opens the pipe when a chunk peaks above THRESHOLD (playback starts);
  - keeps writing while open, silence included, so gaps between tracks and quiet
    passages pass through untouched;
  - closes the pipe after HOLD_S seconds of continuous silence. OwnTone then
    suspends the pipe item (state "pause"); new data resumes it.
"""
import array
import errno
import os
import shutil
import signal
import subprocess
import sys
import time

# Paths default to ~/audio/owntone/... and can be overridden with environment variables.
AUDIO_HOME = os.environ.get("AUDIO_HOME", os.path.expanduser("~/audio"))
BIN = os.path.join(AUDIO_HOME, "owntone", "bin")
CAPTURE = os.environ.get("BLACKHOLE_CAPTURE", os.path.join(BIN, "blackhole-capture"))
SET_RATE = os.environ.get("BLACKHOLE_RATE", os.path.join(BIN, "blackhole-rate"))
FFMPEG = os.environ.get("FFMPEG") or shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
PIPE = os.environ.get("OWNTONE_PIPE", os.path.join(AUDIO_HOME, "owntone", "media", "spotify.pipe"))
RATE, CH, WIDTH = 44100, 2, 2
CHUNK_S = 0.1
CHUNK = int(RATE * CHUNK_S) * CH * WIDTH
THRESHOLD = int(os.environ.get("BRIDGE_THRESHOLD", "8"))      # peak abs sample, of 32767
HOLD_S = float(os.environ.get("BRIDGE_HOLD_S", "20"))          # silence before closing pipe
PREROLL_CHUNKS = int(0.5 / CHUNK_S)                             # audio kept before onset


def log(msg):
    print(time.strftime("%F %T"), msg, flush=True)


def peak(buf):
    a = array.array("h")
    a.frombytes(buf[: len(buf) // 2 * 2])
    if sys.byteorder != "little":
        a.byteswap()
    return max(max(a), -min(a)) if a else 0


class PipeWriter:
    def __init__(self):
        self.fd = None

    @property
    def is_open(self):
        return self.fd is not None

    def open(self):
        try:
            self.fd = os.open(PIPE, os.O_WRONLY | os.O_NONBLOCK)
            return True
        except OSError as e:
            if e.errno != errno.ENXIO:  # ENXIO: no reader (OwnTone not watching yet)
                log(f"open {PIPE} failed: {e}")
            return False

    def write(self, data):
        view = memoryview(data)
        while view:
            try:
                n = os.write(self.fd, view)
                view = view[n:]
            except BlockingIOError:
                time.sleep(0.005)  # pipe buffer full: OwnTone paces us
            except BrokenPipeError:
                log("OwnTone closed its end of the pipe")
                self.close()
                return False
        return True

    def close(self):
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None


def ensure_rate():
    """Keep BlackHole 2ch at 44100 Hz so capture -> pipe needs no resampling."""
    try:
        r = subprocess.run([SET_RATE, str(RATE)], capture_output=True, text=True, timeout=15)
        log(f"BlackHole 2ch nominal rate: {r.stdout.strip() or '?'} Hz (rc={r.returncode})"
            + (f" {r.stderr.strip()}" if r.stderr.strip() else ""))
        return r.returncode == 0
    except Exception as e:
        log(f"could not set BlackHole 2ch rate: {e}")
        return False


def main():
    signal.signal(signal.SIGTERM, lambda *a: sys.exit(0))
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)
    ensure_rate()
    cap = subprocess.Popen([CAPTURE], stdout=subprocess.PIPE)
    conv_cmd = [FFMPEG, "-hide_banner", "-nostdin", "-loglevel", "warning",
                "-f", "f32le", "-ar", str(RATE), "-ac", "2", "-i", "-",
                "-f", "s16le", "-ar", str(RATE), "-ac", str(CH), "-"]
    conv = subprocess.Popen(conv_cmd, stdin=cap.stdout, stdout=subprocess.PIPE)
    cap.stdout.close()
    log(f"starting capture: {CAPTURE} | ffmpeg f32le 44.1k -> s16le 44.1k (threshold={THRESHOLD}, hold={HOLD_S}s)")
    w = PipeWriter()
    preroll = []
    silent_s = 0.0
    pending_open_logged = False
    try:
        while True:
            buf = conv.stdout.read(CHUNK)
            if not buf:
                log(f"capture ended (capture rc={cap.poll()}, ffmpeg rc={conv.poll()})")
                return 1
            loud = peak(buf) > THRESHOLD
            if not w.is_open:
                preroll.append(buf)
                del preroll[:-PREROLL_CHUNKS]
                if loud:
                    if w.open():
                        log("sound detected: opened pipe")
                        pending_open_logged = False
                        for b in preroll:
                            if not w.write(b):
                                break
                        preroll.clear()
                        silent_s = 0.0
                    elif not pending_open_logged:
                        log("sound detected but pipe has no reader yet; will retry")
                        pending_open_logged = True
                continue
            if not w.write(buf):
                continue
            silent_s = 0.0 if loud else silent_s + len(buf) / (RATE * CH * WIDTH)
            if silent_s >= HOLD_S:
                w.close()
                log(f"{HOLD_S:.0f}s of silence: closed pipe")
                silent_s = 0.0
    finally:
        w.close()
        for p in (cap, conv):
            p.terminate()
        for p in (cap, conv):
            try:
                p.wait(5)
            except subprocess.TimeoutExpired:
                p.kill()


if __name__ == "__main__":
    sys.exit(main())
