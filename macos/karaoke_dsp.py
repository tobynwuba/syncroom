#!/usr/bin/env python3
"""Pure DSP helpers for SyncRoom Karaoke (no ONNX dependency).

Used by karaoke_worker.py and by unit tests that mock the ONNX session.
"""
from __future__ import annotations

import json
import math
import os
import struct
from typing import Any, Dict, List, Optional, Sequence, Tuple

# Match blackhole-to-pipe.py / OwnTone pipe format.
RATE = 44100
CHANNELS = 2
SAMPLE_WIDTH = 2  # int16
BYTES_PER_FRAME = CHANNELS * SAMPLE_WIDTH


def clamp_vocal_level(level) -> float:
    try:
        v = float(level)
    except (TypeError, ValueError):
        return 100.0
    if v < 0:
        return 0.0
    if v > 100:
        return 100.0
    return v


def blend_stems(
    mix: Sequence[float],
    model_stem: Sequence[float],
    vocal_level: float,
    stem_polarity: str,
    compensate: float = 1.0,
) -> List[float]:
    """Blend mix with a separated stem according to vocal_level (0..100).

    stem_polarity:
      - "vocals": model_stem is the vocal stem; instrumental = mix - vocals
      - "instrumental": model_stem is instrumental; vocals = mix - instrumental

    compensate: UVR-style gain applied to the extracted stem before blending
    (e.g. 1.035 for UVR_MDXNET_KARA).

    output = instrumental + (vocal_level / 100) * vocals
    """
    if len(mix) != len(model_stem):
        raise ValueError("mix and model_stem must have the same length")
    level = clamp_vocal_level(vocal_level) / 100.0
    polarity = (stem_polarity or "vocals").strip().lower()
    try:
        gain = float(compensate)
    except (TypeError, ValueError):
        gain = 1.0
    if not math.isfinite(gain) or gain == 0.0:
        gain = 1.0
    out: List[float] = []
    if polarity == "instrumental":
        for m, inst_raw in zip(mix, model_stem):
            inst = inst_raw * gain
            vocals = m - inst
            out.append(inst + level * vocals)
    else:
        for m, voc_raw in zip(mix, model_stem):
            voc = voc_raw * gain
            instrumental = m - voc
            out.append(instrumental + level * voc)
    return out


def hann_window(length: int) -> List[float]:
    if length <= 1:
        return [1.0] * max(0, length)
    # Periodic Hann (matches typical STFT COLA with 50% hop).
    return [0.5 - 0.5 * math.cos(2.0 * math.pi * i / length) for i in range(length)]


def periodic_hann(n_fft: int) -> List[float]:
    """Periodic Hann matching scipy.signal.windows.hann(n_fft, sym=False)."""
    if n_fft <= 0:
        return []
    if n_fft == 1:
        return [1.0]
    # Periodic: period is n_fft (not n_fft-1 as in symmetric Hann).
    return [0.5 - 0.5 * math.cos(2.0 * math.pi * i / n_fft) for i in range(n_fft)]


def stft_window_sum(n_fft: int) -> float:
    """Sum of the periodic Hann window — scipy.stft's implicit scale factor."""
    return float(sum(periodic_hann(n_fft)))


def overlap_add_crossfade(
    prev_tail: Sequence[float],
    curr_head: Sequence[float],
    fade_len: int | None = None,
) -> Tuple[List[float], List[float]]:
    """50% Hann/COLA crossfade between consecutive chunk regions.

    Returns (crossfaded_overlap, remainder_of_curr_after_overlap).
    prev_tail and curr_head should each be at least fade_len samples (mono or
    interleaved; treated as a flat float sequence).
    """
    if fade_len is None:
        fade_len = min(len(prev_tail), len(curr_head))
    if fade_len <= 0:
        return [], list(curr_head)
    if len(prev_tail) < fade_len or len(curr_head) < fade_len:
        raise ValueError("tails shorter than fade_len")
    win = hann_window(fade_len * 2)
    fade_out = win[fade_len:]  # decreasing
    fade_in = win[:fade_len]  # increasing
    mixed = [
        prev_tail[i] * fade_out[i] + curr_head[i] * fade_in[i]
        for i in range(fade_len)
    ]
    return mixed, list(curr_head[fade_len:])


def int16_bytes_to_float_interleaved(buf: bytes) -> List[float]:
    n = len(buf) // 2
    if n == 0:
        return []
    samples = struct.unpack("<" + "h" * n, buf[: n * 2])
    scale = 1.0 / 32768.0
    return [s * scale for s in samples]


def float_interleaved_to_int16_bytes(samples: Sequence[float]) -> bytes:
    out = bytearray()
    for x in samples:
        if x > 1.0:
            v = 32767
        elif x < -1.0:
            v = -32768
        else:
            v = int(round(x * 32767.0))
            if v > 32767:
                v = 32767
            elif v < -32768:
                v = -32768
        out += struct.pack("<h", v)
    return bytes(out)


def deinterleave_stereo(interleaved: Sequence[float]) -> Tuple[List[float], List[float]]:
    left = list(interleaved[0::2])
    right = list(interleaved[1::2])
    return left, right


def interleave_stereo(left: Sequence[float], right: Sequence[float]) -> List[float]:
    if len(left) != len(right):
        raise ValueError("left/right length mismatch")
    out: List[float] = []
    for l, r in zip(left, right):
        out.append(l)
        out.append(r)
    return out


def pack_mdx_input(real_l, imag_l, real_r, imag_r):
    """UVR MDX-Net channel order: [real_L, imag_L, real_R, imag_R]."""
    return [real_l, imag_l, real_r, imag_r]


def unpack_mdx_output(out_channels: Sequence) -> Tuple[Any, Any]:
    """Unpack MDX-Net 4-channel stem to complex L/R spectrograms.

    out_channels layout: [real_L, imag_L, real_R, imag_R]
    """
    if len(out_channels) < 4:
        raise ValueError("MDX output must have 4 channels")
    stem_l = out_channels[0] + 1j * out_channels[1]
    stem_r = out_channels[2] + 1j * out_channels[3]
    return stem_l, stem_r


def shape_dim_as_int(value, fallback: int) -> int:
    """Coerce an ONNX shape dim to int; keep fallback for symbolic dims."""
    try:
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return int(value)
        if isinstance(value, str) and value.lstrip("-").isdigit():
            return int(value)
    except (TypeError, ValueError):
        pass
    return int(fallback)


def parse_model_data_meta(
    model_path: str,
    models_dir: str | None = None,
    default_polarity: str = "vocals",
    default_compensate: float = 1.0,
) -> Dict[str, Any]:
    """Read UVR-style model_data.json next to the model or under models_dir."""
    candidates: List[str] = []
    base = os.path.dirname(model_path)
    for name in ("model_data.json", "data.json"):
        candidates.append(os.path.join(base, name))
        sibling = model_path.rsplit(".", 1)[0] + "." + name
        candidates.append(sibling)
    if models_dir:
        for name in ("model_data.json", "data.json"):
            candidates.append(os.path.join(os.path.expanduser(models_dir), name))

    meta: Dict[str, Any] = {
        "stem_polarity": default_polarity,
        "compensate": float(default_compensate),
        "dim_f": None,
        "dim_t": None,
        "n_fft": None,
        "source": None,
    }
    seen = set()
    for candidate in candidates:
        if candidate in seen or not os.path.isfile(candidate):
            continue
        seen.add(candidate)
        try:
            with open(candidate, "r", encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(data, dict):
            continue
        meta["source"] = candidate

        for key in ("stem", "target", "primary_stem", "output_stem"):
            val = data.get(key)
            if isinstance(val, str):
                low = val.strip().lower()
                if "instrument" in low or low in ("inst", "no_vocals", "karaoke"):
                    meta["stem_polarity"] = "instrumental"
                elif "vocal" in low:
                    meta["stem_polarity"] = "vocals"
                break

        if "compensate" in data:
            try:
                meta["compensate"] = float(data["compensate"])
            except (TypeError, ValueError):
                pass

        if "mdx_dim_f_set" in data:
            try:
                meta["dim_f"] = int(data["mdx_dim_f_set"])
            except (TypeError, ValueError):
                pass
        # mdx_dim_t_set is often log2(dim_t) in UVR (e.g. 8 → 256); do not
        # treat it as a raw frame count. Prefer ONNX input shape for dim_t.

        if "mdx_n_fft_scale_set" in data:
            try:
                meta["n_fft"] = int(data["mdx_n_fft_scale_set"])
            except (TypeError, ValueError):
                pass

        break
    return meta


def karaoke_control_fingerprint(ctrl: Optional[Dict[str, Any]]) -> Tuple[bool, str, str]:
    """Fingerprint used by the bridge to decide whether to clear an error hold."""
    ctrl = ctrl or {}
    return (
        bool(ctrl.get("enabled")),
        str(ctrl.get("mode") or "umx"),
        str(ctrl.get("updated_at") if ctrl.get("updated_at") is not None else ""),
    )


def mode_configs():
    """Canonical per-mode processing parameters (stem polarity included)."""
    return {
        "umx": {
            "id": "umx",
            "label": "Fast",
            "model_relpath": "umx/model.onnx",
            "n_fft": 4096,
            "hop": 1024,
            "boundary": "even",
            "chunk_seconds": 2.0,
            "overlap": 0.5,
            "stem_polarity": "vocals",
            "compensate": 1.0,
            "input_name": "magnitude",
            "providers": ["CPUExecutionProvider"],
            "latency_ms": 2500,
            "latency_label": "~2.5s latency",
        },
        "mdx_kara": {
            "id": "mdx_kara",
            "label": "Studio",
            "model_relpath": "UVR_MDXNET_KARA.onnx",
            "n_fft": 6144,
            "hop": 1024,
            # UVR_MDXNET_KARA.onnx input is [1, 4, 2048, 256] (not 3072).
            "dim_f": 2048,
            "dim_t": 256,
            "boundary": "zeros",
            # hop * (dim_t - 1) = 261_120 samples ≈ 5.921 s at 44.1 kHz
            "chunk_samples": 1024 * (256 - 1),
            "overlap": 0.5,
            # Verified via model_data.json: primary_stem=Vocals, compensate=1.035
            "stem_polarity": "vocals",
            "compensate": 1.035,
            "input_name": "input",
            "providers": ["CoreMLExecutionProvider", "CPUExecutionProvider"],
            "latency_ms": 6300,
            "latency_label": "~6.3s latency",
        },
    }


def chunk_samples_for_mode(mode_id: str) -> int:
    cfg = mode_configs()[mode_id]
    if "chunk_samples" in cfg:
        return int(cfg["chunk_samples"])
    return int(round(float(cfg["chunk_seconds"]) * RATE))


def hop_samples_for_mode(mode_id: str) -> int:
    cfg = mode_configs()[mode_id]
    chunk = chunk_samples_for_mode(mode_id)
    overlap = float(cfg.get("overlap", 0.5))
    return max(1, int(round(chunk * (1.0 - overlap))))


def apply_passthrough(pcm: bytes) -> bytes:
    """Identity path used when Karaoke is Off."""
    return pcm


def smooth_vocal_level(current: float, target: float, alpha: float = 1.0) -> float:
    """Approach target vocal level. alpha=1 applies the target immediately.

    Overlap-add already crossfades consecutive chunks, so the live slider can
    snap to the target each hop without clicks.
    """
    c = clamp_vocal_level(current)
    t = clamp_vocal_level(target)
    a = min(1.0, max(0.0, float(alpha)))
    return c + (t - c) * a


def split_bytes_into_chunks(buf: bytes, chunk_size: int) -> Tuple[List[bytes], bytes]:
    if chunk_size <= 0:
        raise ValueError("chunk_size must be positive")
    out = []
    i = 0
    while i + chunk_size <= len(buf):
        out.append(buf[i : i + chunk_size])
        i += chunk_size
    return out, buf[i:]


def stft_torch_compatible(x, n_fft: int, hop: int, boundary: str, fs: int = RATE):
    """STFT matching unnormalized torch.stft + periodic Hann.

    scipy.signal.stft divides by window.sum(); multiply back so ONNX models
    trained against torch.stft magnitudes see the expected scale.

    Returns (stft_complex, window, scale) where scale == float(window.sum()).
    Requires numpy + scipy.
    """
    import numpy as np
    from scipy import signal as scipy_signal

    x = np.asarray(x, dtype=np.float32)
    window = scipy_signal.windows.hann(n_fft, sym=False).astype(np.float32)
    scale = float(window.sum())
    kwargs = dict(
        fs=fs,
        window=window,
        nperseg=n_fft,
        noverlap=n_fft - hop,
        nfft=n_fft,
        boundary=boundary if boundary in ("even", "zeros", "odd", "constant") else None,
        padded=True,
        return_onesided=True,
    )
    _, _, stft = scipy_signal.stft(x, **kwargs)
    stft = stft.astype(np.complex64) * scale
    return stft, window, scale


def istft_torch_compatible(
    stft,
    n_fft: int,
    hop: int,
    boundary: str,
    length: int,
    window,
    scale: float,
    fs: int = RATE,
):
    """Inverse of stft_torch_compatible (divide out the torch-compat scale first)."""
    import numpy as np
    from scipy import signal as scipy_signal

    scale = float(scale) if scale else 1.0
    stft_in = np.asarray(stft, dtype=np.complex64) / scale
    kwargs = dict(
        fs=fs,
        window=window,
        nperseg=n_fft,
        noverlap=n_fft - hop,
        nfft=n_fft,
        boundary=boundary if boundary in ("even", "zeros", "odd", "constant") else None,
        input_onesided=True,
    )
    _, y = scipy_signal.istft(stft_in, **kwargs)
    y = np.asarray(y, dtype=np.float32)[:length]
    if len(y) < length:
        y = np.pad(y, (0, length - len(y)))
    return y


__all__ = [
    "RATE",
    "CHANNELS",
    "SAMPLE_WIDTH",
    "BYTES_PER_FRAME",
    "clamp_vocal_level",
    "blend_stems",
    "hann_window",
    "periodic_hann",
    "stft_window_sum",
    "overlap_add_crossfade",
    "int16_bytes_to_float_interleaved",
    "float_interleaved_to_int16_bytes",
    "deinterleave_stereo",
    "interleave_stereo",
    "pack_mdx_input",
    "unpack_mdx_output",
    "shape_dim_as_int",
    "parse_model_data_meta",
    "karaoke_control_fingerprint",
    "mode_configs",
    "chunk_samples_for_mode",
    "hop_samples_for_mode",
    "apply_passthrough",
    "smooth_vocal_level",
    "split_bytes_into_chunks",
    "stft_torch_compatible",
    "istft_torch_compatible",
]
