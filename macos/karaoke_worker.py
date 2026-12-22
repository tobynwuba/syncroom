#!/usr/bin/env python3
"""On-demand Karaoke vocal-separation worker for SyncRoom.

Spawned by blackhole-to-pipe.py ONLY when Karaoke is enabled. Speaks raw
s16le / 44100 Hz / stereo PCM on stdin -> stdout. Reads live control from a
JSON control file (vocal_level / mode) and writes status JSON for the UI.

Requires numpy, scipy, and onnxruntime in the karaoke venv — never imported by
the always-on system-Python bridge.
"""
from __future__ import annotations

import argparse
import json
import os
import signal
import sys
import time
import traceback
from typing import Any, Dict, List, Optional, Tuple

from karaoke_dsp import (
    BYTES_PER_FRAME,
    RATE,
    blend_stems,
    chunk_samples_for_mode,
    clamp_vocal_level,
    deinterleave_stereo,
    float_interleaved_to_int16_bytes,
    hop_samples_for_mode,
    int16_bytes_to_float_interleaved,
    interleave_stereo,
    mode_configs,
    overlap_add_crossfade,
    smooth_vocal_level,
)


def log(msg: str) -> None:
    print(time.strftime("%F %T"), "[karaoke-worker]", msg, file=sys.stderr, flush=True)


def write_status(path: str, payload: Dict[str, Any]) -> None:
    payload = dict(payload)
    payload["updated_at"] = time.time()
    tmp = path + ".tmp"
    try:
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f)
            f.write("\n")
        os.replace(tmp, path)
    except OSError as e:
        log(f"status write failed: {e}")


def read_control(path: str) -> Dict[str, Any]:
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def resolve_model_path(models_dir: str, relpath: str) -> str:
    return os.path.join(os.path.expanduser(models_dir), relpath)


def load_model_data_polarity(model_path: str, default: str) -> str:
    """Prefer model_data.json stem hint when present (UVR packages)."""
    base = os.path.dirname(model_path)
    for name in ("model_data.json", "data.json"):
        candidate = os.path.join(base, name)
        if not os.path.isfile(candidate):
            # Also check beside the onnx file with a sibling name.
            sibling = model_path.rsplit(".", 1)[0] + "." + name
            if os.path.isfile(sibling):
                candidate = sibling
            else:
                continue
        try:
            with open(candidate, "r", encoding="utf-8") as f:
                meta = json.load(f)
        except (OSError, json.JSONDecodeError):
            continue
        for key in ("stem", "target", "primary_stem", "output_stem"):
            val = meta.get(key)
            if isinstance(val, str):
                low = val.strip().lower()
                if "instrument" in low or low in ("inst", "no_vocals", "karaoke"):
                    return "instrumental"
                if "vocal" in low:
                    return "vocals"
        # UVR sometimes lists stems as an array; first stem is the model target.
        stems = meta.get("stems") or meta.get("training_instruments")
        if isinstance(stems, list) and stems:
            first = str(stems[0]).strip().lower()
            if "instrument" in first or first in ("inst", "no_vocals", "karaoke"):
                return "instrumental"
            if "vocal" in first:
                return "vocals"
    return default


class Separator:
    def __init__(self, mode_id: str, models_dir: str, control_path: str, status_path: str):
        self.mode_id = mode_id
        self.models_dir = models_dir
        self.control_path = control_path
        self.status_path = status_path
        self.cfg = mode_configs()[mode_id]
        self.chunk_samples = chunk_samples_for_mode(mode_id)
        self.hop_samples = hop_samples_for_mode(mode_id)
        self.fade_samples = self.chunk_samples - self.hop_samples
        self.n_fft = int(self.cfg["n_fft"])
        self.hop = int(self.cfg["hop"])
        self.stem_polarity = self.cfg["stem_polarity"]
        self.session = None
        self.provider = None
        self.np = None
        self.scipy_signal = None
        self.vocal_level = 100.0
        self._target_vocal_level = 100.0
        self._ola_tail: Optional[List[float]] = None  # interleaved float tail
        self._input_pcm = bytearray()
        self._carry_frames: List[float] = []  # leftover mono-frame interleaved

    def _set_status(self, status: str, error: str | None = None, **extra: Any) -> None:
        payload = {
            "status": status,
            "enabled": True,
            "mode": self.mode_id,
            "vocal_level": round(self._target_vocal_level),
            "latency_ms": self.cfg.get("latency_ms"),
            "latency_label": self.cfg.get("latency_label"),
            "provider": self.provider,
            "stem_polarity": self.stem_polarity,
            "worker_pid": os.getpid(),
            "error": error,
        }
        payload.update(extra)
        write_status(self.status_path, payload)

    def load(self) -> None:
        self._set_status("loading", error=None)
        import numpy as np
        from scipy import signal as scipy_signal
        import onnxruntime as ort

        self.np = np
        self.scipy_signal = scipy_signal

        model_path = resolve_model_path(self.models_dir, self.cfg["model_relpath"])
        if not os.path.isfile(model_path):
            raise FileNotFoundError(f"model not found: {model_path}")

        self.stem_polarity = load_model_data_polarity(model_path, self.cfg["stem_polarity"])
        # UVR_MDXNET_KARA is known to target instrumental even without metadata.
        if self.mode_id == "mdx_kara":
            self.stem_polarity = "instrumental"

        providers = list(self.cfg.get("providers") or ["CPUExecutionProvider"])
        available = set(ort.get_available_providers())
        chosen = [p for p in providers if p in available]
        if not chosen:
            chosen = ["CPUExecutionProvider"]

        so = ort.SessionOptions()
        so.intra_op_num_threads = 2
        so.inter_op_num_threads = 1
        last_err = None
        for prov in chosen:
            try:
                self.session = ort.InferenceSession(
                    model_path, sess_options=so, providers=[prov]
                )
                self.provider = self.session.get_providers()[0]
                break
            except Exception as e:  # noqa: BLE001 — try next EP
                last_err = e
                log(f"provider {prov} failed: {e}")
                self.session = None
        if self.session is None:
            raise RuntimeError(f"failed to load ONNX session: {last_err}")

        ctrl = read_control(self.control_path)
        self._target_vocal_level = clamp_vocal_level(ctrl.get("vocal_level", 100))
        self.vocal_level = self._target_vocal_level
        log(
            f"loaded mode={self.mode_id} provider={self.provider} "
            f"stem={self.stem_polarity} chunk={self.chunk_samples} hop={self.hop_samples}"
        )
        self._set_status("active")

    def refresh_control(self) -> bool:
        """Return False if the UI asked us to stop (enabled=false)."""
        ctrl = read_control(self.control_path)
        if ctrl.get("enabled") is False:
            return False
        mode = ctrl.get("mode")
        if mode and mode != self.mode_id:
            # Mode switches require a new process (different model / chunk).
            log(f"mode change requested ({self.mode_id} -> {mode}); exiting for respawn")
            return False
        if "vocal_level" in ctrl:
            self._target_vocal_level = clamp_vocal_level(ctrl.get("vocal_level"))
        return True

    def _stft_stereo(self, left, right, boundary: str):
        np = self.np
        signal = self.scipy_signal
        window = np.hanning(self.n_fft).astype(np.float32)
        # scipy.signal.stft: boundary 'even' ≈ reflect/even; 'zeros' pads with 0.
        kwargs = dict(
            fs=RATE,
            window=window,
            nperseg=self.n_fft,
            noverlap=self.n_fft - self.hop,
            nfft=self.n_fft,
            boundary=boundary if boundary in ("even", "zeros", "odd", "constant") else None,
            padded=True,
            return_onesided=True,
        )
        _, _, stft_l = signal.stft(left, **kwargs)
        _, _, stft_r = signal.stft(right, **kwargs)
        return stft_l.astype(np.complex64), stft_r.astype(np.complex64)

    def _istft_stereo(self, stft_l, stft_r, boundary: str, length: int):
        np = self.np
        signal = self.scipy_signal
        window = np.hanning(self.n_fft).astype(np.float32)
        kwargs = dict(
            fs=RATE,
            window=window,
            nperseg=self.n_fft,
            noverlap=self.n_fft - self.hop,
            nfft=self.n_fft,
            boundary=boundary if boundary in ("even", "zeros", "odd", "constant") else None,
            input_onesided=True,
        )
        _, left = signal.istft(stft_l, **kwargs)
        _, right = signal.istft(stft_r, **kwargs)
        left = np.asarray(left, dtype=np.float32)[:length]
        right = np.asarray(right, dtype=np.float32)[:length]
        if len(left) < length:
            left = np.pad(left, (0, length - len(left)))
        if len(right) < length:
            right = np.pad(right, (0, length - len(right)))
        return left, right

    def _separate_umx(self, left, right):
        np = self.np
        stft_l, stft_r = self._stft_stereo(left, right, boundary="even")
        # shapes: (freq, time) — freq should be 2049 for n_fft=4096
        mag_l = np.abs(stft_l)
        mag_r = np.abs(stft_r)
        mag = np.stack([mag_l, mag_r], axis=0)[None, ...].astype(np.float32)  # [1,2,F,T]
        inp_name = self.cfg.get("input_name") or "magnitude"
        voc_mag = self.session.run(None, {inp_name: mag})[0]
        voc_mag = np.asarray(voc_mag, dtype=np.float32)
        if voc_mag.ndim == 4:
            voc_mag = voc_mag[0]
        # ratio mask per channel
        eps = 1e-10
        ratio_l = np.clip(voc_mag[0] / np.maximum(mag_l, eps), 0.0, 1.0)
        ratio_r = np.clip(voc_mag[1] / np.maximum(mag_r, eps), 0.0, 1.0)
        voc_l = stft_l * ratio_l
        voc_r = stft_r * ratio_r
        v_l, v_r = self._istft_stereo(voc_l, voc_r, boundary="even", length=len(left))
        return v_l, v_r

    def _separate_mdx(self, left, right):
        np = self.np
        dim_f = int(self.cfg["dim_f"])
        dim_t = int(self.cfg["dim_t"])
        stft_l, stft_r = self._stft_stereo(left, right, boundary="zeros")
        # Trim/pad to dim_f x dim_t
        def fit(spec):
            f, t = spec.shape
            out = np.zeros((dim_f, dim_t), dtype=np.complex64)
            ff = min(f, dim_f)
            tt = min(t, dim_t)
            out[:ff, :tt] = spec[:ff, :tt]
            return out

        sl = fit(stft_l)
        sr = fit(stft_r)
        inp = np.stack(
            [sl.real, sr.real, sl.imag, sr.imag],
            axis=0,
        )[None, ...].astype(np.float32)  # [1,4,dim_f,dim_t]
        inp_name = self.cfg.get("input_name") or "input"
        out = self.session.run(None, {inp_name: inp})[0]
        out = np.asarray(out, dtype=np.float32)
        if out.ndim == 4:
            out = out[0]
        # out channels: real_L, real_R, imag_L, imag_R (instrumental stem)
        stem_l = out[0] + 1j * out[2]
        stem_r = out[1] + 1j * out[3]
        # Reconstruct full-band STFT by placing dim_f bins back.
        full_l = np.zeros_like(stft_l)
        full_r = np.zeros_like(stft_r)
        ff = min(dim_f, full_l.shape[0])
        tt = min(dim_t, full_l.shape[1])
        full_l[:ff, :tt] = stem_l[:ff, :tt]
        full_r[:ff, :tt] = stem_r[:ff, :tt]
        s_l, s_r = self._istft_stereo(full_l, full_r, boundary="zeros", length=len(left))
        return s_l, s_r

    def separate_chunk(self, interleaved: List[float]) -> List[float]:
        left, right = deinterleave_stereo(interleaved)
        np = self.np
        left_a = np.asarray(left, dtype=np.float32)
        right_a = np.asarray(right, dtype=np.float32)
        if self.mode_id == "mdx_kara":
            stem_l, stem_r = self._separate_mdx(left_a, right_a)
        else:
            stem_l, stem_r = self._separate_umx(left_a, right_a)
        mix = interleaved
        stem = interleave_stereo(stem_l.tolist(), stem_r.tolist())
        # Smooth vocal level toward target once per chunk (no model reload).
        self.vocal_level = smooth_vocal_level(self.vocal_level, self._target_vocal_level, alpha=0.35)
        return blend_stems(mix, stem, self.vocal_level, self.stem_polarity)

    def push_pcm(self, data: bytes) -> bytes:
        """Accept arbitrary PCM bytes; return zero or more complete hop-sized frames."""
        if not data:
            return b""
        self._input_pcm.extend(data)
        # Align to stereo frames.
        usable = len(self._input_pcm) - (len(self._input_pcm) % BYTES_PER_FRAME)
        if usable <= 0:
            return b""
        block = bytes(self._input_pcm[:usable])
        del self._input_pcm[:usable]
        floats = int16_bytes_to_float_interleaved(block)
        self._carry_frames.extend(floats)

        out_floats: List[float] = []
        need = self.chunk_samples * 2  # interleaved
        hop_interleaved = self.hop_samples * 2
        fade_interleaved = self.fade_samples * 2

        while len(self._carry_frames) >= need:
            chunk = self._carry_frames[:need]
            processed = self.separate_chunk(chunk)
            if self._ola_tail is None:
                # First chunk: emit the leading hop; keep the trailing fade for OLA.
                out_floats.extend(processed[:hop_interleaved])
                self._ola_tail = processed[hop_interleaved:]
            else:
                # 50% overlap: fade == hop. Crossfade previous tail with the
                # leading half of this chunk, then keep the trailing half.
                mixed, _ = overlap_add_crossfade(
                    self._ola_tail[:fade_interleaved],
                    processed[:fade_interleaved],
                    fade_len=fade_interleaved,
                )
                out_floats.extend(mixed)
                self._ola_tail = processed[hop_interleaved:]
            # Advance input by hop.
            del self._carry_frames[:hop_interleaved]
            self._target_vocal_level = clamp_vocal_level(
                read_control(self.control_path).get("vocal_level", self._target_vocal_level)
            )

        if not out_floats:
            return b""
        return float_interleaved_to_int16_bytes(out_floats)


def run_worker(args: argparse.Namespace) -> int:
    mode = args.mode if args.mode in mode_configs() else "umx"
    sep = Separator(mode, args.models_dir, args.control, args.status)
    try:
        sep.load()
    except Exception as e:  # noqa: BLE001
        log(f"load failed: {e}")
        write_status(
            args.status,
            {
                "status": "error",
                "enabled": True,
                "mode": mode,
                "vocal_level": 100,
                "latency_ms": mode_configs()[mode].get("latency_ms"),
                "provider": None,
                "worker_pid": os.getpid(),
                "error": str(e),
            },
        )
        return 1

    # Unbuffered binary stdin/stdout
    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer
    last_ctrl = 0.0
    try:
        while True:
            now = time.time()
            if now - last_ctrl >= 0.2:
                last_ctrl = now
                if not sep.refresh_control():
                    log("control requested stop")
                    break
                sep._set_status("active")
            chunk = stdin.read(BYTES_PER_FRAME * 4410)  # ~0.1 s
            if not chunk:
                break
            out = sep.push_pcm(chunk)
            if out:
                stdout.write(out)
                stdout.flush()
    except BrokenPipeError:
        log("stdout pipe closed")
    except Exception as e:  # noqa: BLE001
        log(f"runtime error: {e}")
        traceback.print_exc(file=sys.stderr)
        sep._set_status("error", error=str(e))
        return 1
    finally:
        write_status(
            args.status,
            {
                "status": "off",
                "enabled": False,
                "mode": mode,
                "vocal_level": round(sep._target_vocal_level),
                "latency_ms": None,
                "provider": None,
                "worker_pid": None,
                "error": None,
            },
        )
    return 0


def main(argv: Optional[List[str]] = None) -> int:
    audio_home = os.environ.get("AUDIO_HOME", os.path.expanduser("~/audio"))
    default_models = os.environ.get(
        "KARAOKE_MODELS_DIR",
        os.path.join(audio_home, "karaoke-venv", "models"),
    )
    default_run = os.path.join(audio_home, "owntone", "var", "run")
    p = argparse.ArgumentParser(description="SyncRoom Karaoke worker")
    p.add_argument("--mode", default="umx", choices=sorted(mode_configs().keys()))
    p.add_argument("--models-dir", default=default_models)
    p.add_argument(
        "--control",
        default=os.environ.get("KARAOKE_CONTROL", os.path.join(default_run, "karaoke-control.json")),
    )
    p.add_argument(
        "--status",
        default=os.environ.get("KARAOKE_STATUS", os.path.join(default_run, "karaoke-status.json")),
    )
    args = p.parse_args(argv)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    signal.signal(signal.SIGINT, lambda *_: sys.exit(0))
    return run_worker(args)


if __name__ == "__main__":
    # Allow running from installed bin/ without package install.
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    raise SystemExit(main())
