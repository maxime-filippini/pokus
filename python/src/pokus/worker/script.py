"""What runs inside a run's own process: the node's script, or a projection.

``job.json`` in the work directory says what to do, and ``result.json`` what came of it. Nothing
else crosses back but the output on stdout and stderr, and the reads on file descriptor 3.
"""

import importlib.abc
import json
import os
import resource
import signal
import sys
import tempfile
import threading
import traceback
from collections.abc import Collection, Mapping
from pathlib import Path
from types import ModuleType
from typing import Any, Never

import polars as pl

import pokus
from pokus._errors import NodeError
from pokus._run import NodeRun, ReadKind, activate

READS_FD = 3
_LIB = "lib"
_POKUS = str(Path(pokus.__file__).parent)


def code_dir(work: Path) -> Path:
    return work / "code"


def out_dir(work: Path) -> Path:
    return work / "out"


def input_file(work: Path, dataset: str) -> Path:
    return work / "inputs" / f"{dataset}.parquet"


def job_file(work: Path) -> Path:
    return work / "job.json"


def result_file(work: Path) -> Path:
    return work / "result.json"


def payload_file(out: Path) -> Path:
    return out / "payload.arrow"


def write_lib(code: Path, lib: Mapping[str, str]) -> None:
    """Writes the ``lib`` package. A module that also holds others becomes a package's
    ``__init__``, so ``stats`` and ``stats.distributions`` can both exist."""
    root = code / _LIB
    packages = {root}
    for path in lib:
        module = root.joinpath(*path.split("."))
        packages.update(parent for parent in module.parents if parent.is_relative_to(root))
    for package in packages:
        package.mkdir(parents=True, exist_ok=True)
        (package / "__init__.py").touch()
    for path, source in lib.items():
        module = root.joinpath(*path.split("."))
        file = module / "__init__.py" if module in packages else module.with_suffix(".py")
        file.write_text(source, encoding="utf-8")


def _announce(kind: ReadKind, name: str) -> None:
    """Writes one line per read, whole or not at all: a name fits in the pipe's atomic write."""
    os.write(READS_FD, json.dumps({kind: name}).encode() + b"\n")


class _LibImports(importlib.abc.MetaPathFinder):
    """Announces each import of a lib module, and leaves finding it to Python."""

    def __init__(self, modules: Collection[str]) -> None:
        self._modules = modules

    def find_spec(self, fullname: str, path: object, target: object = None) -> None:
        package, _, module = fullname.partition(".")
        if package != _LIB or not module:
            return
        only_holds_others = module not in self._modules and any(
            other.startswith(f"{module}.") for other in self._modules
        )
        if not only_holds_others:
            _announce("lib", module)


def _without_pokus(error: traceback.TracebackException) -> traceback.TracebackException:
    """Drops the frames of pokus itself, which a node's author can do nothing about."""
    error.stack = traceback.StackSummary.from_list(
        [frame for frame in error.stack if not frame.filename.startswith(_POKUS)]
    )
    for chained in (error.__cause__, error.__context__):
        if chained is not None:
            _without_pokus(chained)
    return error


def _execute(file: Path) -> str | None:
    """Runs a script as Python would run it, and says why it failed, if it did."""
    main = ModuleType("__main__")
    main.__file__ = str(file)
    sys.modules["__main__"] = main
    sys.argv = [str(file)]
    sys.path.insert(0, str(file.parent))
    try:
        code = compile(file.read_bytes(), str(file), "exec", dont_inherit=True)
        exec(code, main.__dict__)
    except SystemExit as exit:
        return None if exit.code in (None, 0) else f"the script exited with {exit.code}"
    except BaseException as error:
        text = "".join(_without_pokus(traceback.TracebackException.from_exception(error)).format())
        sys.stderr.write(text.replace(f"{file.parent}/", ""))
        return str(error) if isinstance(error, NodeError) else f"{type(error).__name__}: {error}"
    return None


def _run_node(work: Path, job: Mapping[str, Any]) -> Mapping[str, Any]:
    run = NodeRun(
        kind=job["kind"],
        node_key=job["node"],
        inputs={name: input_file(work, name) for name in job["inputs"]},
        params=job["params"],
        dataset_size=job["dataset_size"],
        out=out_dir(work),
        announce=_announce,
    )
    activate(run)
    sys.meta_path.insert(0, _LibImports(job["lib"]))
    failure = _execute(code_dir(work) / job["file"])
    for thread in threading.enumerate():
        if thread is not threading.main_thread() and not thread.daemon:
            thread.join()
    if run.dataset_too_large:
        return {"_tag": "dataset_too_large"}
    failure = failure or run.unfinished()
    if failure is not None:
        return {"_tag": "failed", "message": failure}
    if run.shown is not None:
        return {"_tag": "chart", "data": run.shown}
    return {"_tag": "datasets", "rows": run.rows}


def _project(work: Path, job: Mapping[str, Any]) -> Mapping[str, Any]:
    """Writes some columns of a dataset as an uncompressed Arrow stream, which is what a browser
    can read without a codec."""
    [dataset] = job["inputs"]
    source, columns = input_file(work, dataset), job["columns"]
    schema = pl.read_parquet_schema(source)
    missing = [column for column in columns if column not in schema]
    if missing:
        return {"_tag": "column_missing", "columns": missing}
    pl.read_parquet(source, columns=columns).select(columns).rechunk().write_ipc_stream(
        payload_file(out_dir(work)),
        compression="uncompressed",
        # Text in the original layout, which every Arrow reader knows.
        compat_level=pl.CompatLevel.oldest(),
    )
    return {"_tag": "projected"}


def _contain(work: Path, output: int, reads: int) -> None:
    """Gives this process its own output, reads channel, home and temporary directory."""
    # Its own process group, so a script that signals its group does not reach its supervisor.
    os.setsid()
    os.dup2(output, 1)
    os.dup2(output, 2)
    # Not inherited by programs the script starts, which could not use it.
    os.dup2(reads, READS_FD, inheritable=False)
    for fd in {output, reads} - {1, 2, READS_FD}:
        os.close(fd)
    signal.signal(signal.SIGINT, signal.default_int_handler)
    # If the machine itself runs out of memory, the kernel ends scripts before anything else.
    Path("/proc/self/oom_score_adj").write_text("1000")
    # No core dump when it crashes. The kernel ignores 0 when a program collects them, not 1.
    resource.setrlimit(resource.RLIMIT_CORE, (1, 1))
    temporary = work / "tmp"
    temporary.mkdir()
    os.environ |= {"HOME": str(work), "TMPDIR": str(temporary)}
    tempfile.tempdir = None
    sys.dont_write_bytecode = True
    os.chdir(code_dir(work))


def run_job(work: Path, output: int, reads: int) -> Never:
    """Does the job in ``work`` in this process, and ends it."""
    status = 1
    try:
        _contain(work, output, reads)
        job = json.loads(job_file(work).read_text())
        result = _run_node(work, job) if job["_tag"] == "node" else _project(work, job)
        partial = result_file(work).with_suffix(".partial")
        partial.write_text(json.dumps(result))
        partial.replace(result_file(work))
        status = 0
    except BaseException:
        traceback.print_exc()
    finally:
        # Not a normal exit: this process is a copy of the warm one, whose exit handlers and
        # library threads are not its own.
        os._exit(status)
