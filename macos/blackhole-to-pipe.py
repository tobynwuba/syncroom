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

Optional Karaoke mode (Off by default): when enabled via the SyncRoom control
file, PCM is routed through an on-demand karaoke_worker.py subprocess using the
configured karaoke_python interpreter. When Karaoke is Off the bridge is pure
passthrough — no worker process, no ONNX import, no extra latency.
"""
import array
import errno
import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import time

# karaoke_pipe_io.py lives next to this script (repo macos/ or installed bin/).
_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)
from karaoke_pipe_io import WorkerPipeIO  # noqa: E402

# Paths default to ~/audio/owntone/... and can be overridden with environment variables.
AUDIO_HOME = os.environ.get("AUDIO_HOME", os.path.expanduser("~/audio"))
BIN = os.path.join(AUDIO_HOME, "owntone", "bin")
CAPTURE = os.environ.get("BLACKHOLE_CAPTURE", os.path.join(BIN, "blackhole-capture"))
SET_RATE = os.environ.get("BLACKHOLE_RATE", os.path.join(BIN, "blackhole-rate"))
FFMPEG = os.environ.get("FFMPEG") or shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
PIPE = os.environ.get("OWNTONE_PIPE", os.path.join(AUDIO_HOME, "owntone", "media", "spotify.pipe"))
RUN_DIR = os.environ.get("KARAOKE_RUN_DIR", os.path.join(AUDIO_HOME, "owntone", "var", "run"))
CONTROL_PATH = os.environ.get("KARAOKE_CONTROL", os.path.join(RUN_DIR, "karaoke-control.json"))
STATUS_PATH = os.environ.get("KARAOKE_STATUS", os.path.join(RUN_DIR, "karaoke-status.json"))
KARAOKE_PYTHON = os.environ.get(
    "KARAOKE_PYTHON",
    os.path.join(AUDIO_HOME, "karaoke-venv", "bin", "python3"),
)
KARAOKE_WORKER = os.environ.get(
    "KARAOKE_WORKER",
    os.path.join(BIN, "karaoke_worker.py"),
)
KARAOKE_MODELS = os.environ.get(
    "KARAOKE_MODELS_DIR",
    os.path.join(AUDIO_HOME, "karaoke-venv", "models"),
)
# Worker module lives next to karaoke_worker.py (karaoke_dsp.py).
KARAOKE_MODULE_DIR = os.environ.get(
    "KARAOKE_MODULE_DIR",
    os.path.dirname(KARAOKE_WORKER) if KARAOKE_WORKER else BIN,
)

RATE, CH, WIDTH = 44100, 2, 2
CHUNK_S = 0.1
CHUNK = int(RATE * CHUNK_S) * CH * WIDTH
THRESHOLD = int(os.environ.get("BRIDGE_THRESHOLD", "8"))      # peak abs sample, of 32767
HOLD_S = float(os.environ.get("BRIDGE_HOLD_S", "20"))          # silence before closing pipe
PREROLL_CHUNKS = int(0.5 / CHUNK_S)                             # audio kept before onset
FRAME = CH * WIDTH                                                 # stereo s16le frame
STALL_S = float(os.environ.get("BRIDGE_STALL_S", "0.5"))            # pipe full with no progress before dropping
REOPEN_COOLDOWN_S = float(os.environ.get("BRIDGE_REOPEN_COOLDOWN_S", "1.0"))  # wait before reopening after a stall
DROP_LOG_EVERY_S = 5.0                                             # rate limit for the dropping-audio log line
CONTROL_POLL_S = 0.25


def log(msg):
    print(time.strftime("%F %T"), msg, flush=True)


def peak(buf):
    a = array.array("h")
    a.frombytes(buf[: len(buf) // 2 * 2])
    if sys.byteorder != "little":
        a.byteswap()
    return max(max(a), -min(a)) if a else 0


def write_json(path, payload):
    try:
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f)
            f.write("\n")
        os.replace(tmp, path)
    except OSError as e:
        log(f"karaoke status write failed: {e}")


def read_control():
    try:
        with open(CONTROL_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError, ValueError):
        return {}


def read_status():
    try:
        with open(STATUS_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError, ValueError):
        return {}


def control_fingerprint(ctrl):
    """Match karaoke_dsp.karaoke_control_fingerprint (stdlib-only here)."""
    ctrl = ctrl or {}
    return (
        bool(ctrl.get("enabled")),
        str(ctrl.get("mode") or "umx"),
        str(ctrl.get("updated_at") if ctrl.get("updated_at") is not None else ""),
    )


def default_status(**extra):
    payload = {
        "status": "off",
        "enabled": False,
        "mode": "umx",
        "vocal_level": 100,
        "latency_ms": None,
        "latency_label": None,
        "provider": None,
        "worker_pid": None,
        "error": None,
        "updated_at": time.time(),
    }
    payload.update(extra)
    return payload


class PipeWriter:
    """Writes PCM to OwnTone's pipe without ever blocking the capture path for long.

    If OwnTone stops reading (for example after a speaker marks itself busy and
    OwnTone suspends playback without closing the pipe), the FIFO fills and a
    blocking writer would stall ffmpeg and blackhole-capture behind it. Instead,
    when the pipe makes no progress for STALL_S seconds, the writer closes its end,
    drops audio in whole frames, and keeps the caller draining ffmpeg. It refuses
    to reopen for REOPEN_COOLDOWN_S, then opens again once OwnTone is reading.

    Writes are kept frame-aligned: a trailing partial frame is carried over to the
    next write, and anything left unwritten when the pipe is closed is discarded
    together with that pipe session.
    """

    def __init__(self, stall_s=None, reopen_cooldown_s=None, clock=time.monotonic):
        self.fd = None
        self.stall_s = STALL_S if stall_s is None else stall_s
        self.reopen_cooldown_s = REOPEN_COOLDOWN_S if reopen_cooldown_s is None else reopen_cooldown_s
        self.clock = clock
        self.carry = b""          # trailing bytes that do not fill a whole frame
        self.reopen_after = 0.0  # monotonic time before which open() is refused
        self.last_drop_log = None
        self.dropped_bytes = 0   # bytes dropped since the last drop log line
        self.stall_drops = 0     # number of stall events

    @property
    def is_open(self):
        return self.fd is not None

    def open(self):
        if self.clock() < self.reopen_after:
            return False
        try:
            self.fd = os.open(PIPE, os.O_WRONLY | os.O_NONBLOCK)
            self.carry = b""
            return True
        except OSError as e:
            if e.errno != errno.ENXIO:  # ENXIO: no reader (OwnTone not watching yet)
                log(f"open {PIPE} failed: {e}")
            return False

    def _log_drop(self, nbytes):
        self.dropped_bytes += nbytes
        now = self.clock()
        if self.last_drop_log is None or now - self.last_drop_log >= DROP_LOG_EVERY_S:
            log(f"OwnTone not reading pipe; dropping audio ({self.dropped_bytes} bytes dropped)")
            self.last_drop_log = now
            self.dropped_bytes = 0

    def _stall(self, unwritten):
        self.stall_drops += 1
        self._log_drop(unwritten + len(self.carry))
        self.close()
        self.reopen_after = self.clock() + self.reopen_cooldown_s

    def write(self, data):
        """Write data. Returns False if the pipe was closed (reader gone or stalled)."""
        if self.fd is None:
            return False
        buf = self.carry + bytes(data)
        whole = len(buf) - (len(buf) % FRAME)
        self.carry = buf[whole:]
        view = memoryview(buf)[:whole]
        stalled_since = None
        while view:
            try:
                n = os.write(self.fd, view)
                if n <= 0:
                    self._stall(len(view))
                    return False
                view = view[n:]
                stalled_since = None  # progress: OwnTone is reading
            except BlockingIOError:
                now = self.clock()
                if stalled_since is None:
                    stalled_since = now
                elif now - stalled_since >= self.stall_s:
                    self._stall(len(view))
                    return False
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
        self.carry = b""


class KaraokeBridge:
    """Spawns karaoke_worker only while enabled; otherwise zero-cost passthrough."""

    def __init__(self):
        self.proc = None
        self.mode = None
        self.enabled = False
        self._io = None  # WorkerPipeIO while worker is live
        self._primed = False  # True once worker has emitted audio
        self._last_control_check = 0.0
        self._last_ctrl_mtime = None
        self._unavailable_logged = False
        self._stopping = False
        # After a non-zero worker exit, hold until the control fingerprint changes.
        self._hold_error = False
        self._hold_control_fp = None

    def available(self):
        py = os.path.expanduser(KARAOKE_PYTHON)
        worker = os.path.expanduser(KARAOKE_WORKER)
        return os.path.isfile(py) and os.access(py, os.X_OK) and os.path.isfile(worker)

    def _clear_hold(self):
        self._hold_error = False
        self._hold_control_fp = None

    def _enter_error_hold(self, ctrl, error_msg, mode, vocal_level):
        self._hold_error = True
        self._hold_control_fp = control_fingerprint(ctrl)
        existing = read_status()
        err = existing.get("error") if existing.get("status") == "error" else None
        write_json(
            STATUS_PATH,
            default_status(
                status="error",
                enabled=True,
                mode=mode,
                vocal_level=vocal_level,
                error=err or error_msg,
                latency_ms=2500 if mode == "umx" else 6300,
                latency_label="~2.5s latency" if mode == "umx" else "~6.3s latency",
            ),
        )
        log(f"karaoke worker error hold: {err or error_msg}")

    def _stop_io(self):
        io = self._io
        self._io = None
        if io is not None:
            io.stop(close_stdin=True)

    def poll_control(self):
        now = time.time()
        if now - self._last_control_check < CONTROL_POLL_S:
            return
        self._last_control_check = now
        try:
            mtime = os.path.getmtime(CONTROL_PATH)
        except OSError:
            mtime = None
        self._last_ctrl_mtime = mtime

        ctrl = read_control()
        want_enabled = bool(ctrl.get("enabled"))
        want_mode = ctrl.get("mode") if ctrl.get("mode") in ("umx", "mdx_kara") else "umx"
        vocal_level = ctrl.get("vocal_level", 100)
        fp = control_fingerprint(ctrl)

        if not want_enabled:
            self._clear_hold()
            if self.enabled or self.proc is not None:
                self.stop("off")
            else:
                write_json(
                    STATUS_PATH,
                    default_status(
                        status="off",
                        enabled=False,
                        mode=want_mode,
                        vocal_level=vocal_level,
                    ),
                )
            return

        if not self.available():
            if not self._unavailable_logged:
                log(
                    "karaoke enabled but runtime unavailable "
                    f"(python={KARAOKE_PYTHON}, worker={KARAOKE_WORKER})"
                )
                self._unavailable_logged = True
            write_json(
                STATUS_PATH,
                default_status(
                    status="unavailable",
                    enabled=True,
                    mode=want_mode,
                    vocal_level=vocal_level,
                    error="Karaoke runtime not configured (venv/models missing)",
                ),
            )
            self.stop(keep_status=True)
            return

        self._unavailable_logged = False

        # Reap a dead worker without crash-looping.
        if self.proc is not None and self.proc.poll() is not None:
            rc = self.proc.returncode
            self._stop_io()
            self.proc = None
            self.enabled = False
            prev_mode = self.mode
            self.mode = None
            self._primed = False
            if rc:
                self._enter_error_hold(
                    ctrl,
                    f"karaoke worker exited (rc={rc})",
                    prev_mode or want_mode,
                    vocal_level,
                )
            else:
                log("karaoke worker exited cleanly")

        if self._hold_error:
            if fp == self._hold_control_fp:
                # Stay in error; keep passthrough until the UI changes control.
                return
            log("karaoke control changed after error; clearing hold")
            self._clear_hold()

        if self.proc is None or want_mode != self.mode:
            self.start(want_mode, vocal_level)

    def start(self, mode, vocal_level=100):
        self.stop(keep_status=True, reason="restart")
        self._clear_hold()
        py = os.path.expanduser(KARAOKE_PYTHON)
        worker = os.path.expanduser(KARAOKE_WORKER)
        models = os.path.expanduser(KARAOKE_MODELS)
        module_dir = os.path.expanduser(KARAOKE_MODULE_DIR)
        env = os.environ.copy()
        env["PYTHONPATH"] = module_dir + os.pathsep + env.get("PYTHONPATH", "")
        env["KARAOKE_CONTROL"] = CONTROL_PATH
        env["KARAOKE_STATUS"] = STATUS_PATH
        env["KARAOKE_MODELS_DIR"] = models
        # Do NOT rewrite the control file here — the UI owns it. Rewriting would
        # bump updated_at and defeat error-hold fingerprinting.
        write_json(
            STATUS_PATH,
            default_status(
                status="loading",
                enabled=True,
                mode=mode,
                vocal_level=vocal_level,
                latency_ms=2500 if mode == "umx" else 6300,
                latency_label="~2.5s latency" if mode == "umx" else "~6.3s latency",
            ),
        )
        cmd = [
            py,
            worker,
            "--mode",
            mode,
            "--models-dir",
            models,
            "--control",
            CONTROL_PATH,
            "--status",
            STATUS_PATH,
        ]
        log(f"starting karaoke worker: mode={mode} py={py}")
        try:
            self.proc = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
                bufsize=0,
            )
        except OSError as e:
            log(f"failed to spawn karaoke worker: {e}")
            write_json(
                STATUS_PATH,
                default_status(
                    status="error",
                    enabled=True,
                    mode=mode,
                    vocal_level=vocal_level,
                    error=str(e),
                ),
            )
            self.proc = None
            self.enabled = False
            self.mode = None
            self._hold_error = True
            self._hold_control_fp = control_fingerprint(read_control())
            return

        self._io = WorkerPipeIO(self.proc)

        def _drain_stderr():
            try:
                while True:
                    proc = self.proc
                    if proc is None or proc.stderr is None:
                        break
                    line = proc.stderr.readline()
                    if not line:
                        break
                    msg = line.decode("utf-8", "replace").rstrip()
                    if msg:
                        log(msg)
            except Exception:
                pass

        t = threading.Thread(target=_drain_stderr, name="karaoke-stderr", daemon=True)
        t.start()
        self.enabled = True
        self.mode = mode
        self._primed = False
        self._stopping = False

    def stop(self, reason="off", keep_status=False):
        proc = self.proc
        self._stopping = True
        self.enabled = False
        self.mode = None
        self._primed = False
        self._stop_io()
        self.proc = None
        if proc is None:
            if not keep_status:
                write_json(STATUS_PATH, default_status(status="off"))
            self._stopping = False
            return
        if reason == "off":
            log("stopping karaoke worker (reason=off)")
        elif reason == "restart":
            log("restarting karaoke worker")
        else:
            log(f"stopping karaoke worker (reason={reason})")
        try:
            # stdin already closed by WorkerPipeIO.stop; wait for clean exit.
            try:
                proc.wait(timeout=1.5)
            except subprocess.TimeoutExpired:
                proc.terminate()
                try:
                    proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=2)
        except Exception as e:
            log(f"karaoke stop error: {e}")
        if not keep_status:
            write_json(STATUS_PATH, default_status(status="off"))
        self._stopping = False

    def _note_unexpected_pipe_close(self, detail):
        """Worker died while still enabled — hold error, keep passthrough."""
        ctrl = read_control()
        mode = self.mode or ctrl.get("mode") or "umx"
        vocal_level = ctrl.get("vocal_level", 100)
        self._stop_io()
        self.proc = None
        self.enabled = False
        self.mode = None
        self._primed = False
        self._enter_error_hold(ctrl, detail, mode, vocal_level)

    def process(self, buf):
        """Return a list of CHUNK-sized PCM buffers to feed the gate.

        While the worker is warming up (loading model / filling first OLA
        chunk), passthrough keeps OwnTone's pipe fed so it does not wedge.
        Once the worker emits audio we switch to its output exclusively.

        stdin writes and stdout reads happen on daemon threads so a 176–522 KB
        karaoke hop cannot deadlock the capture loop against the 64 KB pipe.
        """
        self.poll_control()
        if self._hold_error or not self.enabled or self.proc is None or self._io is None:
            return [buf]

        if self._io.write_failed():
            if self._stopping or not self.enabled:
                return [buf]
            self._note_unexpected_pipe_close("karaoke worker stdin closed unexpectedly")
            return [buf]

        submitted = self._io.submit(buf)
        out = self._io.take_chunks(CHUNK)
        if out:
            if not self._primed:
                log("karaoke worker producing audio; leaving passthrough")
                self._primed = True
            return out
        if not self._primed:
            # Warmup (or write queue briefly full): keep the pipe alive.
            return [buf]
        if not submitted and self._io.write_failed():
            self._note_unexpected_pipe_close("karaoke worker stdin closed unexpectedly")
            return [buf]
        return []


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
    # Seed status so the UI sees a clean Off state even before any control write.
    write_json(STATUS_PATH, default_status(status="off"))
    if not os.path.isfile(CONTROL_PATH):
        write_json(
            CONTROL_PATH,
            {
                "enabled": False,
                "mode": "umx",
                "vocal_level": 100,
                "updated_at": time.time(),
            },
        )

    cap = subprocess.Popen([CAPTURE], stdout=subprocess.PIPE)
    conv_cmd = [FFMPEG, "-hide_banner", "-nostdin", "-loglevel", "warning",
                "-f", "f32le", "-ar", str(RATE), "-ac", "2", "-i", "-",
                "-f", "s16le", "-ar", str(RATE), "-ac", str(CH), "-"]
    conv = subprocess.Popen(conv_cmd, stdin=cap.stdout, stdout=subprocess.PIPE)
    cap.stdout.close()
    log(f"starting capture: {CAPTURE} | ffmpeg f32le 44.1k -> s16le 44.1k (threshold={THRESHOLD}, hold={HOLD_S}s)")
    karaoke = KaraokeBridge()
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
            chunks = karaoke.process(buf)
            for out in chunks:
                loud = peak(out) > THRESHOLD
                if not w.is_open:
                    preroll.append(out)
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
                if not w.write(out):
                    continue
                silent_s = 0.0 if loud else silent_s + len(out) / (RATE * CH * WIDTH)
                if silent_s >= HOLD_S:
                    w.close()
                    log(f"{HOLD_S:.0f}s of silence: closed pipe")
                    silent_s = 0.0
    finally:
        karaoke.stop("shutdown")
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
