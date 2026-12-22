"""A run's processes, read from ``/proc`` (Linux only)."""

import contextlib
import ctypes
import os
import signal
import time
from collections import defaultdict
from collections.abc import Collection

_PR_SET_DUMPABLE = 4
_PR_SET_CHILD_SUBREAPER = 36
_KIB = 1024


def _prctl(option: int, value: int) -> None:
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(option, value, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "prctl failed")


def adopt_orphans() -> None:
    """Makes this process the parent of any descendant whose own parent ends, so a script cannot
    detach a process from its run."""
    _prctl(_PR_SET_CHILD_SUBREAPER, 1)


def hide_from_same_user() -> None:
    """Stops other processes of this user from reading this one's memory and environment."""
    _prctl(_PR_SET_DUMPABLE, 0)


def descendants(root: int) -> set[int]:
    """Every process below ``root``, without it."""
    children: defaultdict[int, list[int]] = defaultdict(list)
    for entry in os.listdir("/proc"):
        if not entry.isdecimal():
            continue
        # A process may end between the listing and the read.
        with contextlib.suppress(OSError), open(f"/proc/{entry}/stat", "rb") as file:
            # The name, in parentheses, may itself hold spaces and parentheses.
            parent = int(file.read().rpartition(b")")[2].split()[1])
            children[parent].append(int(entry))
    found: set[int] = set()
    unvisited = [root]
    while unvisited:
        below = children[unvisited.pop()]
        found.update(below)
        unvisited.extend(below)
    return found


def memory_used(pids: Collection[int]) -> int:
    """The bytes these processes hold that cannot be dropped, swapped out or not.

    Pages shared after a fork count once per process, so a run may count more than it holds and
    never less. File pages are left out: the kernel takes them back when it needs memory.
    """
    total = 0
    for pid in pids:
        with contextlib.suppress(OSError), open(f"/proc/{pid}/status", "rb") as file:
            for line in file:
                if line.startswith((b"RssAnon:", b"RssShmem:", b"VmSwap:")):
                    total += int(line.split()[1]) * _KIB
    return total


def kill_descendants() -> None:
    """Kills and reaps every process below this one, however it was started."""
    while True:
        for pid in descendants(os.getpid()):
            with contextlib.suppress(ProcessLookupError):
                os.kill(pid, signal.SIGKILL)
        try:
            while os.waitpid(-1, os.WNOHANG)[0] != 0:
                pass
        except ChildProcessError:
            return
        time.sleep(0.002)
