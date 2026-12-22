"""A run's output: the full log on disk, and the tail its report carries."""

from pathlib import Path

from pokus.worker.contract import Json

TAIL_MAX = 64 * 1024
"""Bytes. ``RunLog`` allows as many UTF-16 units, which UTF-8 text never exceeds."""
FILE_MAX = 64 * 1024 * 1024

_REST_DROPPED = b"\n[pokus: the log is over its size limit, so the rest is only in its tail]\n"


class RunLog:
    """Collects output as it arrives. Only the thread of its job appends."""

    def __init__(self, path: Path, file_max: int = FILE_MAX) -> None:
        self.path = path
        self._file = path.open("wb", buffering=0)
        self._room = file_max
        self._tail = bytearray()
        self._size = 0

    def append(self, output: bytes) -> None:
        self._size += len(output)
        self._tail += output
        del self._tail[:-TAIL_MAX]
        if self._room > 0:
            self._file.write(output[: self._room])
            if len(output) >= self._room:
                self._file.write(_REST_DROPPED)
            self._room -= len(output)

    def close(self) -> None:
        self._file.close()

    def report(self) -> Json:
        tail = bytes(self._tail)
        truncated = self._size > len(tail)
        if truncated:
            # Drop what the cut left of a character: at most three continuation bytes.
            start = next((i for i, byte in enumerate(tail[:4]) if byte & 0xC0 != 0x80), 0)
            tail = tail[start:]
        return {"tail": tail.decode(errors="replace"), "truncated": truncated}
