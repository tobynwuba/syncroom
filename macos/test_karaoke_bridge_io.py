#!/usr/bin/env python3
"""Regression tests for Karaoke worker JSON helpers and large-hop pipe I/O.

Run: python3 macos/test_karaoke_bridge_io.py
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from karaoke_pipe_io import WorkerPipeIO  # noqa: E402
from karaoke_worker import read_control, write_status  # noqa: E402


class WorkerJsonHelperTests(unittest.TestCase):
    def test_write_status_and_read_control_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            status_path = os.path.join(tmp, "karaoke-status.json")
            control_path = os.path.join(tmp, "karaoke-control.json")

            write_status(
                status_path,
                {
                    "status": "active",
                    "enabled": True,
                    "mode": "umx",
                    "vocal_level": 25,
                    "error": None,
                },
            )
            self.assertTrue(os.path.isfile(status_path))
            with open(status_path, "r", encoding="utf-8") as f:
                status = json.load(f)
            self.assertEqual(status["status"], "active")
            self.assertEqual(status["vocal_level"], 25)
            self.assertIn("updated_at", status)

            with open(control_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "enabled": True,
                        "mode": "mdx_kara",
                        "vocal_level": 0,
                        "updated_at": 123.0,
                    },
                    f,
                )
            ctrl = read_control(control_path)
            self.assertEqual(ctrl["enabled"], True)
            self.assertEqual(ctrl["mode"], "mdx_kara")
            self.assertEqual(ctrl["vocal_level"], 0)

            missing = read_control(os.path.join(tmp, "nope.json"))
            self.assertEqual(missing, {})

            # Malformed JSON should not raise.
            bad = os.path.join(tmp, "bad.json")
            with open(bad, "w", encoding="utf-8") as f:
                f.write("{not-json")
            self.assertEqual(read_control(bad), {})


class LargeHopPipeIOTests(unittest.TestCase):
    def test_worker_pipe_io_survives_hops_larger_than_pipe_buffer(self):
        """Simulate Studio-sized hops (>512 KB) without deadlocking.

        A single-threaded parent that write(stdin) then read(stdout) deadlocks
        once the child emits a hop bigger than the OS pipe buffer (~64 KB).
        WorkerPipeIO's reader/writer threads must keep both directions moving.
        """
        hop = 600 * 1024  # > 512 KB and well above a 64 KB pipe buffer
        chunk = 17640  # ~0.1 s s16le stereo @ 44.1 kHz
        # Child: accumulate stdin; every 4 chunks emit one huge stdout hop.
        child = (
            "import sys\n"
            f"HOP = {hop}\n"
            f"CHUNK = {chunk}\n"
            "acc = bytearray()\n"
            "stdin = sys.stdin.buffer\n"
            "stdout = sys.stdout.buffer\n"
            "emitted = 0\n"
            "while True:\n"
            "    b = stdin.read(CHUNK)\n"
            "    if not b:\n"
            "        break\n"
            "    acc.extend(b)\n"
            "    while len(acc) >= CHUNK * 4:\n"
            "        stdout.write(bytes([0xAB]) * HOP)\n"
            "        stdout.flush()\n"
            "        del acc[: CHUNK * 4]\n"
            "        emitted += 1\n"
            "        if emitted >= 3:\n"
            "            # Keep reading until EOF so the parent can finish feeding.\n"
            "            pass\n"
        )
        proc = subprocess.Popen(
            [sys.executable, "-c", child],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=0,
        )
        io = WorkerPipeIO(proc, write_queue_size=512)
        got = 0
        deadline = time.time() + 10.0
        try:
            for _ in range(80):  # 80 * 17.6 KB ≈ 1.4 MB of input → several hops
                self.assertLess(time.time(), deadline, "timed out feeding worker (deadlock?)")
                ok = io.submit(b"\x00" * chunk)
                self.assertTrue(ok, "write queue unexpectedly full")
                for piece in io.take_chunks(hop):
                    self.assertEqual(piece[0], 0xAB)
                    self.assertEqual(len(piece), hop)
                    got += len(piece)
                # Tiny yield so reader/writer threads can run on a busy CI core.
                time.sleep(0.001)

            # Drain remaining hops after feeding.
            while got < hop * 2 and time.time() < deadline:
                for piece in io.take_chunks(hop):
                    self.assertEqual(len(piece), hop)
                    got += len(piece)
                time.sleep(0.01)

            self.assertGreaterEqual(
                got,
                hop * 2,
                f"expected at least 2 large hops, got {got} bytes (deadlock?)",
            )
            self.assertLess(
                time.time(),
                deadline,
                "large-hop exchange exceeded deadline (likely deadlock)",
            )
        finally:
            io.stop(close_stdin=True, join_timeout=3.0)
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=2)
                self.fail("child process did not exit after stdin EOF (deadlock?)")


def main() -> int:
    suite = unittest.defaultTestLoader.loadTestsFromModule(sys.modules[__name__])
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
