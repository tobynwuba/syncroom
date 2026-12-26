#!/usr/bin/env python3
"""Unit tests for Karaoke DSP + control math (no ONNX / model downloads).

Run: python3 macos/test_karaoke_dsp.py
Uses stdlib + karaoke_dsp.py. STFT round-trip tests skip cleanly when
numpy/scipy are not installed.
"""
from __future__ import annotations

import json
import math
import os
import sys
import tempfile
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
    istft_torch_compatible,
    karaoke_control_fingerprint,
    mode_configs,
    overlap_add_crossfade,
    pack_mdx_input,
    parse_model_data_meta,
    periodic_hann,
    shape_dim_as_int,
    smooth_vocal_level,
    stft_torch_compatible,
    stft_window_sum,
    unpack_mdx_output,
)

try:
    import numpy as np
    from scipy import signal as scipy_signal

    HAS_SCIPY = True
except ImportError:
    HAS_SCIPY = False


class VocalLevelTests(unittest.TestCase):
    def test_clamp(self):
        self.assertEqual(clamp_vocal_level(-5), 0.0)
        self.assertEqual(clamp_vocal_level(150), 100.0)
        self.assertEqual(clamp_vocal_level("40"), 40.0)
        self.assertEqual(clamp_vocal_level("nope"), 100.0)

    def test_smooth_alpha_one_is_immediate(self):
        # Slider must take full effect on the next hop (OLA already crossfades).
        v = smooth_vocal_level(100, 0, alpha=1.0)
        self.assertAlmostEqual(v, 0.0)
        v2 = smooth_vocal_level(0, 50, alpha=1.0)
        self.assertAlmostEqual(v2, 50.0)

    def test_smooth_partial_alpha(self):
        v = smooth_vocal_level(100, 0, alpha=0.5)
        self.assertAlmostEqual(v, 50.0)


class BlendTests(unittest.TestCase):
    def test_vocals_polarity_levels(self):
        mix = [1.0, -1.0, 0.5, -0.5]
        vocals = [0.4, -0.4, 0.2, -0.2]
        out0 = blend_stems(mix, vocals, 0, "vocals")
        for m, v, o in zip(mix, vocals, out0):
            self.assertAlmostEqual(o, m - v)
        out100 = blend_stems(mix, vocals, 100, "vocals")
        for m, o in zip(mix, out100):
            self.assertAlmostEqual(o, m)
        out50 = blend_stems(mix, vocals, 50, "vocals")
        for m, v, o in zip(mix, vocals, out50):
            self.assertAlmostEqual(o, (m - v) + 0.5 * v)

    def test_vocals_polarity_with_compensate(self):
        mix = [1.0, -0.5]
        vocals = [0.4, -0.2]
        out = blend_stems(mix, vocals, 0, "vocals", compensate=1.035)
        for m, v, o in zip(mix, vocals, out):
            self.assertAlmostEqual(o, m - v * 1.035)

    def test_instrumental_polarity(self):
        mix = [1.0, 0.0, -0.5]
        instrumental = [0.7, 0.0, -0.2]
        out0 = blend_stems(mix, instrumental, 0, "instrumental")
        for inst, o in zip(instrumental, out0):
            self.assertAlmostEqual(o, inst)
        out100 = blend_stems(mix, instrumental, 100, "instrumental")
        for m, o in zip(mix, out100):
            self.assertAlmostEqual(o, m)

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
        mid = mixed[n // 2]
        self.assertTrue(0.4 <= mid <= 0.6, f"mid={mid}")
        self.assertGreater(mixed[0], 0.95)
        self.assertLess(mixed[-1], 0.05)

    def test_no_energy_explosion_on_identical_chunks(self):
        n = 64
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
        self.assertGreaterEqual(back[3], 0.99)
        self.assertLessEqual(back[4], -0.99)


class PassthroughAndModeTests(unittest.TestCase):
    def test_passthrough_identity(self):
        buf = b"\x01\x02\x03\x04"
        self.assertEqual(apply_passthrough(buf), buf)

    def test_mode_configs_mdx_kara_defaults(self):
        cfg = mode_configs()
        self.assertEqual(cfg["umx"]["stem_polarity"], "vocals")
        # UVR_MDXNET_KARA primary stem is Vocals (not instrumental).
        self.assertEqual(cfg["mdx_kara"]["stem_polarity"], "vocals")
        self.assertEqual(cfg["mdx_kara"]["dim_f"], 2048)
        self.assertEqual(cfg["mdx_kara"]["dim_t"], 256)
        self.assertAlmostEqual(cfg["mdx_kara"]["compensate"], 1.035)
        self.assertEqual(cfg["mdx_kara"]["chunk_samples"], 1024 * 255)
        self.assertEqual(chunk_samples_for_mode("mdx_kara"), 261120)
        self.assertEqual(chunk_samples_for_mode("umx"), 88200)
        self.assertEqual(hop_samples_for_mode("umx"), 44100)
        self.assertEqual(hop_samples_for_mode("mdx_kara"), 130560)


class MdxChannelLayoutTests(unittest.TestCase):
    def test_pack_order_is_real_l_imag_l_real_r_imag_r(self):
        packed = pack_mdx_input("rL", "iL", "rR", "iR")
        self.assertEqual(packed, ["rL", "iL", "rR", "iR"])

    def test_unpack_matches_pack(self):
        # Use plain numbers so 1j arithmetic works without numpy.
        out = [0.5, -0.25, 0.1, 0.2]
        stem_l, stem_r = unpack_mdx_output(out)
        self.assertAlmostEqual(stem_l.real, 0.5)
        self.assertAlmostEqual(stem_l.imag, -0.25)
        self.assertAlmostEqual(stem_r.real, 0.1)
        self.assertAlmostEqual(stem_r.imag, 0.2)

    def test_wrong_channel_count_raises(self):
        with self.assertRaises(ValueError):
            unpack_mdx_output([1.0, 2.0, 3.0])


class ModelDataMetaTests(unittest.TestCase):
    def test_parse_uvr_mdx_kara_model_data(self):
        with tempfile.TemporaryDirectory() as tmp:
            model_path = os.path.join(tmp, "UVR_MDXNET_KARA.onnx")
            open(model_path, "wb").close()
            meta_path = os.path.join(tmp, "model_data.json")
            with open(meta_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "compensate": 1.035,
                        "mdx_dim_f_set": 2048,
                        "mdx_dim_t_set": 8,
                        "mdx_n_fft_scale_set": 6144,
                        "primary_stem": "Vocals",
                    },
                    f,
                )
            meta = parse_model_data_meta(
                model_path,
                models_dir=tmp,
                default_polarity="instrumental",
                default_compensate=1.0,
            )
            self.assertEqual(meta["stem_polarity"], "vocals")
            self.assertAlmostEqual(meta["compensate"], 1.035)
            self.assertEqual(meta["dim_f"], 2048)
            self.assertEqual(meta["n_fft"], 6144)
            self.assertEqual(meta["source"], meta_path)

    def test_parse_models_dir_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            models = os.path.join(tmp, "models")
            os.makedirs(models)
            model_path = os.path.join(models, "umx", "model.onnx")
            os.makedirs(os.path.dirname(model_path))
            open(model_path, "wb").close()
            with open(os.path.join(models, "model_data.json"), "w", encoding="utf-8") as f:
                json.dump({"primary_stem": "Instrumental", "compensate": 1.1}, f)
            meta = parse_model_data_meta(model_path, models_dir=models)
            self.assertEqual(meta["stem_polarity"], "instrumental")
            self.assertAlmostEqual(meta["compensate"], 1.1)


class ShapeDimTests(unittest.TestCase):
    def test_shape_dim_as_int(self):
        self.assertEqual(shape_dim_as_int(2048, 99), 2048)
        self.assertEqual(shape_dim_as_int("256", 99), 256)
        self.assertEqual(shape_dim_as_int("dim_f", 2048), 2048)
        self.assertEqual(shape_dim_as_int(None, 256), 256)


class ControlFingerprintTests(unittest.TestCase):
    def test_fingerprint_tracks_enabled_mode_updated_at(self):
        a = karaoke_control_fingerprint(
            {"enabled": True, "mode": "umx", "updated_at": 1.0, "vocal_level": 50}
        )
        b = karaoke_control_fingerprint(
            {"enabled": True, "mode": "umx", "updated_at": 1.0, "vocal_level": 0}
        )
        # vocal_level alone is not part of the fingerprint tuple fields we key on
        # via updated_at — UI always bumps updated_at on write.
        self.assertEqual(a, b)
        c = karaoke_control_fingerprint(
            {"enabled": True, "mode": "umx", "updated_at": 2.0, "vocal_level": 0}
        )
        self.assertNotEqual(a, c)
        d = karaoke_control_fingerprint(
            {"enabled": False, "mode": "umx", "updated_at": 2.0}
        )
        self.assertNotEqual(c, d)

    def test_error_hold_clears_only_when_fingerprint_changes(self):
        hold_fp = karaoke_control_fingerprint(
            {"enabled": True, "mode": "mdx_kara", "updated_at": 10}
        )
        same = karaoke_control_fingerprint(
            {"enabled": True, "mode": "mdx_kara", "updated_at": 10}
        )
        changed = karaoke_control_fingerprint(
            {"enabled": True, "mode": "umx", "updated_at": 10}
        )
        self.assertEqual(hold_fp, same)
        self.assertNotEqual(hold_fp, changed)


class PeriodicHannTests(unittest.TestCase):
    def test_periodic_hann_sum_matches_known_scale(self):
        # Periodic Hann sum is n_fft / 2 for even n_fft.
        self.assertAlmostEqual(stft_window_sum(4096), 2048.0, places=6)
        self.assertAlmostEqual(stft_window_sum(6144), 3072.0, places=6)
        w = periodic_hann(8)
        self.assertEqual(len(w), 8)
        self.assertAlmostEqual(w[0], 0.0, places=6)


@unittest.skipUnless(HAS_SCIPY, "numpy/scipy not installed")
class StftTorchCompatibleRoundTripTests(unittest.TestCase):
    def test_stft_undoes_scipy_window_normalization(self):
        # scipy.signal.stft divides by window.sum(); our helper multiplies back.
        n_fft, hop = 256, 64
        x = np.random.RandomState(0).randn(4096).astype(np.float32) * 0.1
        window = scipy_signal.windows.hann(n_fft, sym=False).astype(np.float32)
        scale = float(window.sum())
        _, _, raw = scipy_signal.stft(
            x,
            fs=44100,
            window=window,
            nperseg=n_fft,
            noverlap=n_fft - hop,
            nfft=n_fft,
            boundary="even",
            padded=True,
            return_onesided=True,
        )
        stft, win2, scale2 = stft_torch_compatible(
            x, n_fft=n_fft, hop=hop, boundary="even", fs=44100
        )
        self.assertAlmostEqual(scale2, scale, places=5)
        np.testing.assert_allclose(np.abs(stft), np.abs(raw) * scale, rtol=1e-5, atol=1e-6)

    def test_roundtrip_unity_gain(self):
        n_fft, hop = 512, 128
        rng = np.random.RandomState(1)
        x = rng.randn(8192).astype(np.float32) * 0.25
        stft, window, scale = stft_torch_compatible(
            x, n_fft=n_fft, hop=hop, boundary="even", fs=44100
        )
        y = istft_torch_compatible(
            stft,
            n_fft=n_fft,
            hop=hop,
            boundary="even",
            length=len(x),
            window=window,
            scale=scale,
            fs=44100,
        )
        # Trim edges affected by STFT padding.
        trim = n_fft
        err = np.max(np.abs(x[trim:-trim] - y[trim:-trim]))
        self.assertLess(err, 1e-3, f"max abs error {err}")
        # Peak gain near unity.
        peak_in = float(np.max(np.abs(x[trim:-trim])))
        peak_out = float(np.max(np.abs(y[trim:-trim])))
        self.assertAlmostEqual(peak_out / peak_in, 1.0, delta=0.02)


class MockOnnxBlendPathTests(unittest.TestCase):
    def test_mock_umx_vocals_stem(self):
        mix = [0.8, -0.6, 0.2, 0.0]
        model_vocals = [0.3, -0.2, 0.1, 0.0]
        out = blend_stems(mix, model_vocals, 0, "vocals")
        expected = [m - v for m, v in zip(mix, model_vocals)]
        for a, b in zip(out, expected):
            self.assertAlmostEqual(a, b)

    def test_mock_mdx_kara_vocals_stem_with_compensate(self):
        mix = [0.8, -0.6, 0.2]
        model_vocals = [0.3, -0.2, 0.1]
        out = blend_stems(mix, model_vocals, 0, "vocals", compensate=1.035)
        for m, v, o in zip(mix, model_vocals, out):
            self.assertAlmostEqual(o, m - v * 1.035)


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
