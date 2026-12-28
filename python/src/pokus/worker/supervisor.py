"""The process that owns one script: it enforces the run's limits from outside, and leaves none
of the script's processes behind."""

import contextlib
import json
import os
import select
import signal
import socket
import time
from collections.abc import Callable
from typing import Never

from pokus.worker.contract import Limits
from pokus.worker.processes import adopt_orphans, descendants, kill_descendants, memory_used

_MEMORY_INTERVAL = 0.05
"""Seconds between memory checks, so a run can pass its cap by what it allocates in one."""
_CHECKS_PER_SCAN = 5
"""Finding new processes reads all of ``/proc``, so only every fifth check does."""


def _watch(script: int, control: socket.socket, limits: Limits) -> dict[str, object] | None:
    """How the script ended, or none if the service cancelled the run or went away."""
    deadline = time.monotonic() + limits.timeout
    exited = os.pidfd_open(script)
    poll = select.poll()
    poll.register(control, select.POLLIN)
    poll.register(exited, select.POLLIN)
    processes: set[int] = set()
    check = 0
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return {"limit": "timeout"}
        ready = {fd for fd, _ in poll.poll(1_000 * min(_MEMORY_INTERVAL, remaining))}
        if control.fileno() in ready:
            return None
        if exited in ready:
            return {"exit": os.waitstatus_to_exitcode(os.waitpid(script, 0)[1])}
        if check % _CHECKS_PER_SCAN == 0:
            processes = descendants(os.getpid())
        check += 1
        if memory_used(processes) > limits.memory:
            return {"limit": "memory"}


def supervise(
    control: socket.socket, output: int, reads: int, limits: Limits, script: Callable[[], Never]
) -> None:
    """Runs ``script`` in a child process and tells ``control`` how it ended.

    ``control`` closing is the order to stop, so a run never outlives the service.
    """
    os.setsid()
    adopt_orphans()
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    pid = os.fork()
    if pid == 0:
        control.close()
        script()
    os.close(output)
    os.close(reads)
    outcome = _watch(pid, control, limits)
    kill_descendants()
    if outcome is not None:
        with contextlib.suppress(OSError):
            control.send(json.dumps(outcome).encode())
