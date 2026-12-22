#!/usr/bin/env python3
"""Pure DSP helpers for SyncRoom Karaoke (no ONNX dependency).

Used by karaoke_worker.py and by unit tests that mock the ONNX session.
"""
from __future__ import annotations

import math
import struct
from typing import Iterable, List, Sequence, Tuple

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
) -> List[float]:
    """Blend mix with a separated stem according to vocal_level (0..100).

    stem_polarity:
      - "vocals": model_stem is the vocal stem; instrumental = mix - vocals
      - "instrumental": model_stem is instrumental; vocals = mix - instrumental

    output = instrumental + (vocal_level / 100) * vocals
    """
    if len(mix) != len(model_stem):
        raise ValueError("mix and model_stem must have the same length")
    level = clamp_vocal_level(vocal_level) / 100.0
    polarity = (stem_polarity or "vocals").strip().lower()
    out: List[float] = []
    if polarity == "instrumental":
        for m, inst in zip(mix, model_stem):
            vocals = m - inst
            out.append(inst + level * vocals)
    else:
        for m, voc in zip(mix, model_stem):
            instrumental = m - voc
            out.append(instrumental + level * voc)
    return out


def hann_window(length: int) -> List[float]:
    if length <= 1:
        return [1.0] * max(0, length)
    # Periodic Hann (matches typical STFT COLA with 50% hop).
    return [0.5 - 0.5 * math.cos(2.0 * math.pi * i / length) for i in range(length)]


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
    # Second half of Hann fades prev out; first half fades curr in — but for
    # equal-power 50% OLA on consecutive hops we use complementary halves of one Hann.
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


def frames_for_samples(num_samples: int, n_fft: int, hop: int, center: bool) -> int:
    if center:
        # With center=True / reflect-or-even pad of n_fft//2 on each side.
        padded = num_samples + n_fft
        return max(0, 1 + (padded - n_fft) // hop)
    return max(0, 1 + (num_samples - n_fft) // hop) if num_samples >= n_fft else 0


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
            "dim_f": 3072,
            "dim_t": 256,
            "boundary": "zeros",
            # hop * (dim_t - 1) = 261_120 samples ≈ 5.921 s at 44.1 kHz
            "chunk_samples": 1024 * (256 - 1),
            "overlap": 0.5,
            "stem_polarity": "instrumental",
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


def smooth_vocal_level(current: float, target: float, alpha: float = 0.15) -> float:
    """One-pole smoother so slider moves do not click."""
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


__all__ = [
    "RATE",
    "CHANNELS",
    "SAMPLE_WIDTH",
    "BYTES_PER_FRAME",
    "clamp_vocal_level",
    "blend_stems",
    "hann_window",
    "overlap_add_crossfade",
    "int16_bytes_to_float_interleaved",
    "float_interleaved_to_int16_bytes",
    "deinterleave_stereo",
    "interleave_stereo",
    "mode_configs",
    "chunk_samples_for_mode",
    "hop_samples_for_mode",
    "apply_passthrough",
    "smooth_vocal_level",
    "split_bytes_into_chunks",
]
