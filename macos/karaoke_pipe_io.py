#!/usr/bin/env python3
"""Non-blocking stdin/stdout bridge for the Karaoke worker subprocess.

Karaoke hops are 176–522 KB — larger than the typical 64 KB macOS pipe
buffer. A single-threaded parent that writes stdin before reading stdout
deadlocks once the child's stdout.write blocks. Dedicated daemon threads
keep both directions draining so the capture loop never blocks on pipe I/O.
"""
from __future__ import annotations

import queue
import threading


class WorkerPipeIO:
    """Thread-safe pipe I/O for a karaoke_worker-style subprocess.

    - Writer thread: drains a bounded queue into proc.stdin (may block).
    - Reader thread: continuously copies proc.stdout into a locked buffer.
    - submit() / take_chunks() never block the caller.
    """

    # Bound covers several seconds of 0.1 s capture chunks without stalling.
    DEFAULT_WRITE_QUEUE = 256

    def __init__(self, proc, write_queue_size=None):
        if proc is None or proc.stdin is None or proc.stdout is None:
            raise ValueError("proc must expose stdin and stdout pipes")
        self.proc = proc
        self._write_q = queue.Queue(
            maxsize=write_queue_size if write_queue_size is not None else self.DEFAULT_WRITE_QUEUE
        )
        self._out_lock = threading.Lock()
        self._out_buf = bytearray()
        self._stop = threading.Event()
        self._write_error = None
        self._reader = threading.Thread(
            target=self._reader_loop, name="karaoke-stdout-reader", daemon=True
        )
        self._writer = threading.Thread(
            target=self._writer_loop, name="karaoke-stdin-writer", daemon=True
        )
        self._reader.start()
        self._writer.start()

    def _reader_loop(self):
        stdout = self.proc.stdout
        try:
            while not self._stop.is_set():
                try:
                    chunk = stdout.read(65536)
                except (BrokenPipeError, ValueError, OSError):
                    break
                if not chunk:
                    break
                with self._out_lock:
                    self._out_buf.extend(chunk)
        finally:
            self._stop.set()

    def _writer_loop(self):
        # This thread is allowed to block on stdin.write — the reader thread
        # keeps draining stdout so large hops cannot deadlock the pair.
        stdin = self.proc.stdin
        try:
            while True:
                try:
                    item = self._write_q.get(timeout=0.1)
                except queue.Empty:
                    if self._stop.is_set():
                        break
                    continue
                if item is None:
                    break
                try:
                    stdin.write(item)
                    stdin.flush()
                except BrokenPipeError as e:
                    self._write_error = e
                    self._stop.set()
                    return
                except OSError as e:
                    self._write_error = e
                    self._stop.set()
                    return
        finally:
            self._stop.set()

    def submit(self, data):
        """Enqueue PCM for the worker. Never blocks. Returns False if full/stopped."""
        if self._stop.is_set() or not data:
            return False
        try:
            self._write_q.put_nowait(data)
            return True
        except queue.Full:
            return False

    def take_chunks(self, chunk_size):
        """Pop complete chunk_size frames from the stdout buffer (may be empty)."""
        if chunk_size <= 0:
            return []
        out = []
        with self._out_lock:
            while len(self._out_buf) >= chunk_size:
                out.append(bytes(self._out_buf[:chunk_size]))
                del self._out_buf[:chunk_size]
        return out

    def pending_out_bytes(self):
        with self._out_lock:
            return len(self._out_buf)

    def write_failed(self):
        return self._write_error is not None

    def stop(self, close_stdin=True, join_timeout=2.0):
        """Signal threads to exit and optionally close worker stdin (EOF)."""
        self._stop.set()
        try:
            self._write_q.put_nowait(None)
        except queue.Full:
            try:
                self._write_q.get_nowait()
            except queue.Empty:
                pass
            try:
                self._write_q.put_nowait(None)
            except queue.Full:
                pass
        if close_stdin and self.proc is not None and self.proc.stdin:
            try:
                self.proc.stdin.close()
            except OSError:
                pass
        for t in (self._writer, self._reader):
            if t is not None and t.is_alive():
                t.join(timeout=join_timeout)
