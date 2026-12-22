#!/usr/bin/env python3
"""Generate the click-sync test track used for acoustic offset calibration.

The track is 30 s of 44.1 kHz, 16-bit stereo audio with a 5 ms, 2 kHz,
Hann-windowed click at the same position in every 1.000 s. Playing it through
two or more speakers at once and recording the result on a phone gives one
click arrival per speaker per second. calibration/measure-sync.py then measures
the gap between those arrivals.

Usage:
  python3 generate-click-sync.py [output.wav]      (default: click-sync.wav)

Only the Python standard library is required.
"""
import math
import struct
import sys
import wave

SAMPLE_RATE = 44100
DURATION_S = 30
PERIOD_S = 1.0
CLICK_S = 0.005
CLICK_HZ = 2000.0
AMPLITUDE = 0.7
# Place each click 0.5 s into its second so a click never straddles the
# 1.000 s folding boundary used by measure-sync.py.
CLICK_OFFSET_S = 0.5


def click_samples():
    n = int(round(CLICK_S * SAMPLE_RATE))  # 220 samples
    out = []
    for i in range(n):
        window = 0.5 - 0.5 * math.cos(2.0 * math.pi * i / (n - 1))  # Hann
        out.append(window * math.sin(2.0 * math.pi * CLICK_HZ * i / SAMPLE_RATE))
    peak = max(abs(v) for v in out)
    return [v / peak * AMPLITUDE for v in out]


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else "click-sync.wav"
    click = click_samples()
    period = int(round(PERIOD_S * SAMPLE_RATE))
    offset = int(round(CLICK_OFFSET_S * SAMPLE_RATE))
    frames = bytearray()
    total = DURATION_S * SAMPLE_RATE
    buf = [0.0] * total
    for k in range(DURATION_S):
        start = k * period + offset
        for j, v in enumerate(click):
            if start + j < total:
                buf[start + j] = v
    for v in buf:
        s = int(round(v * 32767))
        frames += struct.pack("<hh", s, s)
    with wave.open(path, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes(bytes(frames))
    print(f"wrote {path}: {DURATION_S} s, {SAMPLE_RATE} Hz, 16-bit stereo, "
          f"{int(CLICK_S * 1000)} ms {int(CLICK_HZ)} Hz Hann click every {PERIOD_S:.3f} s")


if __name__ == "__main__":
    main()
