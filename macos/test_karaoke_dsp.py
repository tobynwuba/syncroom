#!/usr/bin/env python3
"""Unit tests for Karaoke DSP + control math (no ONNX / model downloads).

Run: python3 macos/test_karaoke_dsp.py
Uses only the stdlib plus karaoke_dsp.py. Optional numpy/scipy imports are
not required for these tests.
"""
from __future__ import annotations

import math
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from karaoke_dsp import (  # noqa: E402
    apply_passthrough,
    blend_stems,
    chunk_samples_for_mode,
    clamp_vocal_level,
    float_interleaved_to_int16_bytes,
    hop_samples_for_mode,
    int16_bytes_to_float_interleaved,
    mode_configs,
    overlap_add_crossfade,
    smooth_vocal_level,
)


class VocalLevelTests(unittest.TestCase):
    def test_clamp(self):
        self.assertEqual(clamp_vocal_level(-5), 0.0)
        self.assertEqual(clamp_vocal_level(150), 100.0)
        self.assertEqual(clamp_vocal_level("40"), 40.0)
        self.assertEqual(clamp_vocal_level("nope"), 100.0)

    def test_smooth(self):
        v = smooth_vocal_level(100, 0, alpha=0.5)
        self.assertAlmostEqual(v, 50.0)
        v2 = smooth_vocal_level(v, 0, alpha=1.0)
        self.assertAlmostEqual(v2, 0.0)


class BlendTests(unittest.TestCase):
    def test_vocals_polarity_levels(self):
        mix = [1.0, -1.0, 0.5, -0.5]
        vocals = [0.4, -0.4, 0.2, -0.2]
        # 0% -> pure instrumental = mix - vocals
        out0 = blend_stems(mix, vocals, 0, "vocals")
        for m, v, o in zip(mix, vocals, out0):
            self.assertAlmostEqual(o, m - v)
        # 100% -> full mix
        out100 = blend_stems(mix, vocals, 100, "vocals")
        for m, o in zip(mix, out100):
            self.assertAlmostEqual(o, m)
        # 50% -> instrumental + 0.5 * vocals
        out50 = blend_stems(mix, vocals, 50, "vocals")
        for m, v, o in zip(mix, vocals, out50):
            self.assertAlmostEqual(o, (m - v) + 0.5 * v)

    def test_instrumental_polarity_mdx(self):
        mix = [1.0, 0.0, -0.5]
        instrumental = [0.7, 0.0, -0.2]
        # vocals implied = mix - instrumental
        out0 = blend_stems(mix, instrumental, 0, "instrumental")
        for inst, o in zip(instrumental, out0):
            self.assertAlmostEqual(o, inst)
        out100 = blend_stems(mix, instrumental, 100, "instrumental")
        for m, o in zip(mix, out100):
            self.assertAlmostEqual(o, m)
        out50 = blend_stems(mix, instrumental, 50, "instrumental")
        for m, inst, o in zip(mix, instrumental, out50):
            vocals = m - inst
            self.assertAlmostEqual(o, inst + 0.5 * vocals)

    def test_stem_length_mismatch(self):
        with self.assertRaises(ValueError):
            blend_stems([1.0], [1.0, 2.0], 50, "vocals")


class OverlapAddTests(unittest.TestCase):
    def test_cola_crossfade_midpoint(self):
        n = 8
        prev = [1.0] * n
        curr = [0.0] * n
        mixed, rem = overlap_add_crossfade(prev, curr, fade_len=n)
        self.assertEqual(len(mixed), n)
        self.assertEqual(rem, [])
        # At the midpoint of a Hann crossfade, weights are ~0.5 each.
        mid = mixed[n // 2]
        self.assertTrue(0.4 <= mid <= 0.6, f"mid={mid}")
        # Start of fade is dominated by prev (1); end by curr (0).
        # Periodic Hann endpoints are near — not exactly — 0/1.
        self.assertGreater(mixed[0], 0.95)
        self.assertLess(mixed[-1], 0.05)

    def test_no_energy_explosion_on_identical_chunks(self):
        n = 64
        # Same signal in both halves of a 50% overlap should reconstruct ~flat.
        prev = [0.5] * n
        curr = [0.5] * n
        mixed, _ = overlap_add_crossfade(prev, curr, fade_len=n)
        peak = max(abs(x) for x in mixed)
        self.assertLessEqual(peak, 0.51)

    def test_fade_len_validation(self):
        with self.assertRaises(ValueError):
            overlap_add_crossfade([1.0], [1.0, 2.0], fade_len=2)


class Int16RoundTripTests(unittest.TestCase):
    def test_roundtrip_and_clamp(self):
        samples = [0.0, 0.5, -0.5, 1.5, -1.5]
        raw = float_interleaved_to_int16_bytes(samples)
        back = int16_bytes_to_float_interleaved(raw)
        self.assertEqual(len(back), len(samples))
        self.assertAlmostEqual(back[0], 0.0, places=3)
        self.assertGreater(back[1], 0.4)
        self.assertLess(back[2], -0.4)
        # Clamped extremes should sit at ±1 after scale (approx).
        self.assertGreaterEqual(back[3], 0.99)
        self.assertLessEqual(back[4], -0.99)


class PassthroughAndModeTests(unittest.TestCase):
    def test_passthrough_identity(self):
        buf = b"\x01\x02\x03\x04"
        self.assertEqual(apply_passthrough(buf), buf)

    def test_mode_configs_polarity(self):
        cfg = mode_configs()
        self.assertEqual(cfg["umx"]["stem_polarity"], "vocals")
        self.assertEqual(cfg["mdx_kara"]["stem_polarity"], "instrumental")
        self.assertEqual(cfg["mdx_kara"]["chunk_samples"], 1024 * 255)
        self.assertEqual(chunk_samples_for_mode("mdx_kara"), 261120)
        # Fast: 2.0 s @ 44100
        self.assertEqual(chunk_samples_for_mode("umx"), 88200)
        self.assertEqual(hop_samples_for_mode("umx"), 44100)
        self.assertEqual(hop_samples_for_mode("mdx_kara"), 130560)


class MockOnnxBlendPathTests(unittest.TestCase):
    """Simulate a mocked ONNX stem -> blend without importing onnxruntime."""

    def test_mock_umx_vocals_stem(self):
        mix = [0.8, -0.6, 0.2, 0.0]
        # Fake model vocal estimate.
        model_vocals = [0.3, -0.2, 0.1, 0.0]
        out = blend_stems(mix, model_vocals, 0, "vocals")
        expected = [m - v for m, v in zip(mix, model_vocals)]
        for a, b in zip(out, expected):
            self.assertAlmostEqual(a, b)

    def test_mock_mdx_instrumental_stem(self):
        mix = [0.8, -0.6, 0.2]
        model_inst = [0.5, -0.4, 0.1]
        out = blend_stems(mix, model_inst, 0, "instrumental")
        for a, b in zip(out, model_inst):
            self.assertAlmostEqual(a, b)


class ControlStateHandlingTests(unittest.TestCase):
    def test_mode_keys_and_latency(self):
        cfg = mode_configs()
        self.assertIn("latency_ms", cfg["umx"])
        self.assertIn("latency_ms", cfg["mdx_kara"])
        self.assertLess(cfg["umx"]["latency_ms"], cfg["mdx_kara"]["latency_ms"])
        self.assertTrue(math.isclose(cfg["umx"]["chunk_seconds"], 2.0))


def main() -> int:
    suite = unittest.defaultTestLoader.loadTestsFromModule(sys.modules[__name__])
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
