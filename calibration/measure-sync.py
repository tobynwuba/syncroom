#!/usr/bin/env python3
"""Measure speaker sync offsets from a phone recording of the click-sync track.

Play calibration click-sync.wav (from generate-click-sync.py) through two or
more speakers at once, record about 30 s on a phone, then run:

  python3 measure-sync.py recording.m4a
  python3 measure-sync.py before.m4a --compare after.m4a

Method
  1. Decode the recording to mono 44.1 kHz with ffmpeg (any format ffmpeg reads).
  2. Correlate it with the 5 ms, 2 kHz Hann-windowed click (matched filter) and
     take the envelope of the result.
  3. Fold the envelope modulo 1.000 s and take the median across all cycles.
     Clicks repeat every second, so they add up at fixed positions, while
     background noise and one-off sounds are rejected by the median.
  4. Find the peaks in the folded envelope and print their positions in
     milliseconds relative to the strongest peak (negative = earlier).

Each speaker's direct sound is one peak, but a room adds reflection peaks after
it, often within 5 to 40 ms. To tell them apart, record twice with one speaker's
offset_ms changed by a known amount and use --compare: reflection peaks stay
where they were, the moved speaker's peak shifts by the offset change.

Room reflections show up as later bumps that stay at the same position when you
change an offset_ms. A real speaker arrival moves by exactly the offset change,
which is what --compare shows: it lines the two recordings up on the arrivals
that did not move and lists the ones that did.

Requires numpy and ffmpeg. No other dependencies.
"""
import argparse
import os
import shutil
import subprocess
import sys

try:
    import numpy as np
except ImportError:
    sys.exit("measure-sync.py needs numpy: python3 -m pip install numpy")

SR = 44100
PERIOD = SR  # 1.000 s click spacing


def load_audio(path):
    if not os.path.exists(path):
        sys.exit(f"no such file: {path}")
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        sys.exit("ffmpeg not found on PATH")
    cmd = [ffmpeg, "-v", "error", "-nostdin", "-i", path, "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"]
    res = subprocess.run(cmd, capture_output=True)
    if res.returncode != 0:
        sys.exit(f"ffmpeg could not decode {path}: {res.stderr.decode(errors='replace').strip()}")
    return np.frombuffer(res.stdout, dtype="<f4").astype(np.float64)


def click_template():
    n = int(round(0.005 * SR))
    i = np.arange(n)
    window = 0.5 - 0.5 * np.cos(2.0 * np.pi * i / (n - 1))
    return window * np.sin(2.0 * np.pi * 2000.0 * i / SR)


def analytic_envelope(y):
    n = len(y)
    spectrum = np.fft.fft(y)
    h = np.zeros(n)
    h[0] = 1.0
    if n % 2 == 0:
        h[n // 2] = 1.0
        h[1:n // 2] = 2.0
    else:
        h[1:(n + 1) // 2] = 2.0
    return np.abs(np.fft.ifft(spectrum * h))


def folded_envelope(x):
    corr = np.correlate(x, click_template(), mode="same")
    env = analytic_envelope(corr)
    cycles = len(env) // PERIOD
    if cycles < 3:
        sys.exit("recording is too short: need at least 3 s of clicks")
    folded = np.median(env[:cycles * PERIOD].reshape(cycles, PERIOD), axis=0)
    # Light smoothing (0.5 ms) to suppress single-sample jitter.
    w = max(1, int(0.0005 * SR))
    k = np.ones(w) / w
    ext = np.concatenate([folded[-w:], folded, folded[:w]])
    folded = np.convolve(ext, k, mode="same")[w:-w]
    return folded, cycles


def find_arrivals(folded, min_height, prominence, min_sep_ms, window_ms):
    """Local maxima of the folded envelope that stand out from their surroundings.

    A peak qualifies if it is at least min_height of the strongest peak and its
    topographic prominence is at least prominence of its own height. Positions
    are returned relative to the strongest peak, within +/- window_ms.
    """
    n = len(folded)
    top = folded.max()
    if top <= 0:
        return [], 0.0
    g = folded / top
    floor = float(np.median(g))
    cand = [i for i in range(n) if g[i] >= g[i - 1] and g[i] > g[(i + 1) % n]
            and g[i] >= max(min_height, 4.0 * floor)]
    res = []
    for i in cand:
        l = i
        while g[(l - 1) % n] <= g[l % n] and i - l < n // 4:
            l -= 1
        left_min = min(g[j % n] for j in range(l, i + 1))
        r = i
        while g[(r + 1) % n] <= g[r % n] and r - i < n // 4:
            r += 1
        right_min = min(g[j % n] for j in range(i, r + 1))
        prom = g[i] - max(left_min, right_min)
        if prom >= prominence * g[i]:
            res.append((i, float(g[i])))
    res.sort(key=lambda t: -t[1])
    sep = min_sep_ms * SR / 1000
    sel = []
    for t in res:
        if all(min(abs(t[0] - u[0]), n - abs(t[0] - u[0])) >= sep for u in sel):
            sel.append(t)
    if not sel:
        return [], floor
    ref = max(sel, key=lambda t: t[1])[0]
    out = []
    for i, h in sel:
        rel = (i - ref + n // 2) % n - n // 2
        if abs(ms(rel)) <= window_ms:
            out.append((rel, h))
    out.sort()
    return out, floor


def ascii_trace(folded, window_ms, step_ms=1.0):
    n = len(folded)
    ref = int(np.argmax(folded))
    g = folded / folded.max()
    chars = " .:-=+*#%@"
    cols = int(2 * window_ms / step_ms) + 1
    vals = []
    for c in range(cols):
        m = -window_ms + c * step_ms
        i = int(round(ref + m * SR / 1000)) % n
        vals.append(g[i])
    lines = []
    per_row = 100
    for r in range(0, cols, per_row):
        seg = vals[r:r + per_row]
        start = -window_ms + r * step_ms
        lines.append(f"  {start:+6.0f} ms |" + "".join(chars[min(9, int(v * 9.99))] for v in seg) + "|")
    return chr(10).join(lines)


def ms(samples):
    return samples * 1000.0 / SR


def fmt(v):
    return f"{v:+.1f}" if abs(v) >= 0.05 else "0.0"


def analyse(path, args):
    x = load_audio(path)
    folded, cycles = folded_envelope(x)
    arrivals, floor = find_arrivals(folded, args.min_height, args.prominence, args.min_separation, args.window)
    return {"path": path, "cycles": cycles, "arrivals": arrivals, "floor": floor, "folded": folded}


def print_arrivals(result, args, label=None):
    name = label or os.path.basename(result["path"])
    print(f"{name}: {result['cycles']} cycles folded, noise floor {result['floor']:.3f} of strongest peak")
    print("  arrival   position    height")
    for n, (rel, h) in enumerate(result["arrivals"], 1):
        tag = "  (strongest)" if abs(rel) == 0 else ""
        print(f"  {n:>7}   {fmt(ms(rel)):>8} ms   {h:>5.2f}{tag}")
    if args.trace:
        print(f"  folded envelope, {args.trace_step:g} ms per character:")
        print(ascii_trace(result["folded"], args.window, args.trace_step))
    if len(result["arrivals"]) >= 2:
        first = ms(result["arrivals"][0][0])
        last = ms(result["arrivals"][-1][0])
        print(f"  spread from first to last arrival: {last - first:.1f} ms")


def alignment_lag(fa, fb):
    """Circular lag (samples) by which fb must be shifted to best match fa."""
    n = len(fa)
    a = fa / fa.max()
    b = fb / fb.max()
    c = np.fft.irfft(np.fft.rfft(a) * np.conj(np.fft.rfft(b)), n)
    lag = int(np.argmax(c))
    if lag > n // 2:
        lag -= n
    return lag


def compare(a, b, tolerance_ms):
    """Align two folded envelopes on the pattern that did not change (normally the
    room reflections of the reference speaker) and pair up peaks."""
    tol = tolerance_ms * SR / 1000
    lag = alignment_lag(a["folded"], b["folded"])
    ref_a = int(np.argmax(a["folded"]))
    ref_b = int(np.argmax(b["folded"]))
    # position of b's strongest peak, expressed in a's frame after alignment
    shift_b = (ref_b + lag - ref_a + PERIOD // 2) % PERIOD - PERIOD // 2
    rows_b = [(p + shift_b, h) for p, h in b["arrivals"]]

    print()
    print(f"Comparing {os.path.basename(a['path'])} -> {os.path.basename(b['path'])}")
    print(f"  envelopes aligned by {fmt(ms(lag))} ms (cross-correlation of the folded envelopes)")
    print("  positions below are relative to the strongest peak of the first recording")
    print()
    print("   first rec.   second rec.   difference   note")
    used = set()
    stayed, moved = [], []
    for p, h in a["arrivals"]:
        best = None
        for j, (q, hb) in enumerate(rows_b):
            if j in used:
                continue
            d = (q - p + PERIOD // 2) % PERIOD - PERIOD // 2
            if abs(d) <= tol and (best is None or abs(d) < abs(best[1])):
                best = (j, d)
        if best is not None:
            used.add(best[0])
            stayed.append(p)
            print(f"   {fmt(ms(p)):>8} ms   {fmt(ms(rows_b[best[0]][0])):>8} ms   {fmt(ms(best[1])):>8} ms   unchanged")
        else:
            moved.append(("a", p))
            print(f"   {fmt(ms(p)):>8} ms   {'-':>11}                  only in first recording")
    for j, (q, hb) in enumerate(rows_b):
        if j not in used:
            moved.append(("b", q))
            print(f"   {'-':>11}   {fmt(ms(q)):>8} ms                  only in second recording")
    only_a = sorted(p for src, p in moved if src == "a")
    only_b = sorted(p for src, p in moved if src == "b")
    print()
    if len(only_a) == 1 and len(only_b) == 1:
        print(f"  one peak moved: {fmt(ms(only_a[0]))} ms -> {fmt(ms(only_b[0]))} ms "
              f"({fmt(ms(only_b[0]) - ms(only_a[0]))} ms)")
    else:
        print(f"  {len(stayed)} peaks unchanged, {len(only_a)} only in the first recording, "
              f"{len(only_b)} only in the second.")
        print("  Peaks that appear or disappear are usually the speaker whose offset_ms changed,")
        print("  or reflections of it. Match them by the offset change you applied.")


def main():
    ap = argparse.ArgumentParser(description="Measure speaker sync offsets from a click-sync recording.")
    ap.add_argument("recording", help="phone recording (.m4a, .wav, ...)")
    ap.add_argument("--compare", metavar="RECORDING", help="second recording, made after changing an offset_ms")
    ap.add_argument("--min-height", type=float, default=0.08,
                    help="minimum peak height as a fraction of the strongest peak (default 0.08)")
    ap.add_argument("--prominence", type=float, default=0.10,
                    help="minimum peak prominence as a fraction of its own height (default 0.10)")
    ap.add_argument("--window", type=float, default=250.0,
                    help="only report peaks within this many ms of the strongest peak (default 250)")
    ap.add_argument("--trace", action="store_true", help="also print an ASCII trace of the folded envelope")
    ap.add_argument("--trace-step", type=float, default=1.0, help="ms per character in the ASCII trace (default 1)")
    ap.add_argument("--min-separation", type=float, default=3.0,
                    help="gap in ms below which bumps are merged into one arrival (default 3)")
    ap.add_argument("--tolerance", type=float, default=2.0,
                    help="matching tolerance in ms for --compare (default 2)")
    args = ap.parse_args()

    a = analyse(args.recording, args)
    print_arrivals(a, args)
    if args.compare:
        b = analyse(args.compare, args)
        print()
        print_arrivals(b, args)
        compare(a, b, args.tolerance)


if __name__ == "__main__":
    main()
