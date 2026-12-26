#!/usr/bin/env python3
"""Tests for the bridge PipeWriter: bounded stall handling, dropping, reopen
cooldown and frame alignment.

Run: python3 macos/test_pipe_writer.py
"""
from __future__ import annotations

import importlib.util
import os
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location(
    "blackhole_to_pipe", os.path.join(HERE, "blackhole-to-pipe.py")
)
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)

FRAME = bridge.FRAME


def pattern(nbytes, start=0):
    return bytes((start + i) % 251 for i in range(nbytes))


class PipeWriterTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.pipe = os.path.join(self.tmp.name, "test.pipe")
        os.mkfifo(self.pipe)
        self._old_pipe = bridge.PIPE
        bridge.PIPE = self.pipe
        self.reader = None
        self.logs = []
        self._old_log = bridge.log
        bridge.log = lambda msg: self.logs.append(msg)

    def tearDown(self):
        bridge.PIPE = self._old_pipe
        bridge.log = self._old_log
        if self.reader is not None:
            try:
                os.close(self.reader)
            except OSError:
                pass
        self.tmp.cleanup()

    def open_reader(self):
        self.reader = os.open(self.pipe, os.O_RDONLY | os.O_NONBLOCK)
        return self.reader

    def drain(self):
        out = b""
        while True:
            try:
                chunk = os.read(self.reader, 65536)
            except BlockingIOError:
                break
            if not chunk:
                break
            out += chunk
        return out

    def fill_pipe(self, fd):
        """Fill the kernel pipe buffer so further writes get EAGAIN."""
        chunk = b"\0" * 4096
        while True:
            try:
                os.write(fd, chunk)
            except BlockingIOError:
                return

    def test_normal_write_roundtrip(self):
        self.open_reader()
        w = bridge.PipeWriter()
        self.assertTrue(w.open())
        data = pattern(4000)
        self.assertTrue(w.write(data))
        self.assertEqual(self.drain(), data)
        w.close()

    def test_open_without_reader_fails(self):
        w = bridge.PipeWriter()
        self.assertFalse(w.open())
        self.assertFalse(w.is_open)

    def test_stall_closes_pipe_within_bound_and_logs(self):
        self.open_reader()  # reader exists but never reads
        w = bridge.PipeWriter(stall_s=0.3, reopen_cooldown_s=1.0)
        self.assertTrue(w.open())
        self.fill_pipe(w.fd)
        t0 = time.monotonic()
        ok = w.write(pattern(4000))
        elapsed = time.monotonic() - t0
        self.assertFalse(ok)
        self.assertFalse(w.is_open)
        self.assertGreaterEqual(elapsed, 0.3)
        self.assertLess(elapsed, 1.5)
        self.assertEqual(w.stall_drops, 1)
        self.assertTrue(any("OwnTone not reading pipe; dropping audio" in m for m in self.logs))

    def test_reopen_cooldown_then_reopen(self):
        self.open_reader()
        w = bridge.PipeWriter(stall_s=0.1, reopen_cooldown_s=0.4)
        self.assertTrue(w.open())
        self.fill_pipe(w.fd)
        self.assertFalse(w.write(pattern(4000)))
        # Within the cooldown, open() is refused even though a reader exists.
        self.assertFalse(w.open())
        time.sleep(0.45)
        # Drain what was left in the pipe and reopen.
        self.drain()
        self.assertTrue(w.open())
        data = pattern(800, start=7)
        self.assertTrue(w.write(data))
        self.assertEqual(self.drain(), data)
        w.close()

    def test_progress_resets_stall_timer(self):
        self.open_reader()
        w = bridge.PipeWriter(stall_s=0.3)
        self.assertTrue(w.open())
        self.fill_pipe(w.fd)

        def slow_reader():
            # Read a little every 0.1 s so the writer keeps making progress.
            for _ in range(8):
                time.sleep(0.1)
                try:
                    os.read(self.reader, 8192)
                except (BlockingIOError, OSError):
                    pass

        t = threading.Thread(target=slow_reader)
        t.start()
        ok = w.write(pattern(16384))
        t.join()
        self.assertTrue(ok)
        self.assertTrue(w.is_open)
        self.assertEqual(w.stall_drops, 0)
        w.close()

    def test_partial_frame_is_carried_to_next_write(self):
        self.open_reader()
        w = bridge.PipeWriter()
        self.assertTrue(w.open())
        data = pattern(41)  # 10 frames + 1 byte
        self.assertTrue(w.write(data[:7]))  # 1 frame + 3 bytes
        self.assertTrue(w.write(data[7:]))
        got = self.drain()
        self.assertEqual(len(got) % FRAME, 0)
        self.assertEqual(got, data[:40])
        self.assertEqual(w.carry, data[40:])
        self.assertTrue(w.write(b"\x01\x02\x03"))
        got2 = self.drain()
        self.assertEqual(got2, data[40:] + b"\x01\x02\x03")
        w.close()
        self.assertEqual(w.carry, b"")

    def test_broken_pipe_closes(self):
        self.open_reader()
        w = bridge.PipeWriter()
        self.assertTrue(w.open())
        os.close(self.reader)
        self.reader = None
        self.assertFalse(w.write(pattern(400)))
        self.assertFalse(w.is_open)
        self.assertTrue(any("OwnTone closed its end of the pipe" in m for m in self.logs))

    def test_drop_log_is_rate_limited(self):
        clock = [100.0]
        w = bridge.PipeWriter(clock=lambda: clock[0])
        w._log_drop(100)
        w._log_drop(100)
        clock[0] += 1.0
        w._log_drop(100)
        self.assertEqual(sum("dropping audio" in m for m in self.logs), 1)
        clock[0] += bridge.DROP_LOG_EVERY_S
        w._log_drop(100)
        self.assertEqual(sum("dropping audio" in m for m in self.logs), 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
