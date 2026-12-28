"""The warm process: it imports the heavy libraries once, and every run starts as a copy of it.

It may import polars but never use it. Polars starts its thread pool on first use, and a copy of a
process made after that has a pool with no threads, so its first query would wait forever.
"""

import contextlib
import gc
import importlib
import json
import os
import signal
import socket
import subprocess
import sys
import threading
import traceback
import warnings
from pathlib import Path
from typing import Never

from pokus.worker.contract import Limits
from pokus.worker.script import run_job
from pokus.worker.supervisor import supervise

_PRELOADED = ("numpy", "polars", "scipy.stats", "pokus")
_FD_COUNT = 3
_MESSAGE_MAX = 64 * 1024
_START_TIMEOUT = 60
_INHERITED = ("PATH", "LANG", "LC_ALL", "TZ")


class ZygoteLost(Exception):
    """The warm process did not start, or ended."""


def _script_environment() -> dict[str, str]:
    """All a script sees of the service's environment, which may hold credentials."""
    return {name: os.environ[name] for name in _INHERITED if name in os.environ} | {
        # Reusing an earlier run relies on equal inputs giving equal outputs, and by default
        # the order of a set of strings changes with every process.
        "PYTHONHASHSEED": "0",
        # A run stopped by a limit keeps all it printed, down to an unfinished line.
        "PYTHONUNBUFFERED": "1",
        "PYTHONIOENCODING": "utf-8:backslashreplace",
        # Its threads would start at import, before the copies are made.
        "OPENBLAS_NUM_THREADS": "1",
    }


class Zygote:
    """The service's handle on the warm process, which it starts again if it ever ends."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._process: subprocess.Popen[bytes] | None = None
        self._socket: socket.socket | None = None

    def start(self) -> None:
        """Starts the warm process and waits until it is ready."""
        with self._lock:
            self._start()

    def _start(self) -> socket.socket:
        self._stop()
        ours, theirs = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with theirs:
            self._process = subprocess.Popen(
                [sys.executable, "-P", "-s", "-m", __name__, str(theirs.fileno())],
                env=_script_environment(),
                stdin=subprocess.DEVNULL,
                pass_fds=[theirs.fileno()],
                start_new_session=True,
            )
        self._socket = ours
        ours.settimeout(_START_TIMEOUT)
        try:
            ready = ours.recv(1)
        except OSError:
            ready = b""
        if not ready:
            self._stop()
            raise ZygoteLost("the warm Python process did not start")
        ours.settimeout(None)
        return ours

    def spawn(self, work: Path, limits: Limits, fds: tuple[int, int, int]) -> None:
        """Starts the job in ``work``, giving it the ends of its control socket and pipes."""
        message = json.dumps([str(work), limits.timeout, limits.memory]).encode()
        with self._lock:
            try:
                if self._socket is None:
                    raise BrokenPipeError
                socket.send_fds(self._socket, [message], fds)
            except OSError:
                socket.send_fds(self._start(), [message], fds)

    def _stop(self) -> None:
        if self._socket is not None:
            self._socket.close()
            self._socket = None
        if self._process is not None:
            # Closing the socket ends it; killing covers one still importing.
            self._process.kill()
            self._process.wait()
            self._process = None

    def stop(self) -> None:
        with self._lock:
            self._stop()


def _run_copy(message: bytes, fds: list[int]) -> Never:
    """What a new copy does: it becomes the supervisor of one job, and then ends."""
    try:
        control, output, reads = fds
        work, timeout, memory = json.loads(message)
        supervise(
            socket.socket(fileno=control),
            output,
            reads,
            Limits(timeout=timeout, memory=memory),
            lambda: run_job(Path(work), output, reads),
        )
    except BaseException:
        traceback.print_exc()
    finally:
        os._exit(0)


def _serve(service: socket.socket) -> None:
    while True:
        message, fds, _, _ = socket.recv_fds(service, _MESSAGE_MAX, _FD_COUNT)
        if not message:
            return
        with warnings.catch_warnings():
            # Python warns that a process with threads is copied. The only ones here belong to
            # polars' allocator, which prepares for it.
            warnings.simplefilter("ignore", DeprecationWarning)
            pid = os.fork()
        if pid != 0:
            for fd in fds:
                os.close(fd)
            continue
        service.close()
        _run_copy(message, fds)


def main() -> None:
    service = socket.socket(fileno=int(sys.argv[1]))
    service.set_inheritable(False)
    for module in _PRELOADED:
        importlib.import_module(module)
    # Keeps the garbage collector from touching, and so copying, what every run shares.
    gc.freeze()
    # Supervisors are reaped by the kernel.
    signal.signal(signal.SIGCHLD, signal.SIG_IGN)
    # The service may already be gone.
    with contextlib.suppress(OSError):
        service.send(b"\1")
        _serve(service)


if __name__ == "__main__":
    main()
