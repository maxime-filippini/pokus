"""The jobs of the service: node runs and projections, from the request to stored artifacts."""

import hashlib
import json
import math
import os
import selectors
import shutil
import signal
import socket
import sys
import threading
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal, Protocol

from pokus._run import dataset_file, option_file, preview_file
from pokus.worker import contract, script
from pokus.worker.contract import Json, Limits, ProjectionRequest, Reads, RequestInvalid, RunRequest
from pokus.worker.run_log import RunLog
from pokus.worker.transfer import (
    Cancelled,
    Location,
    TransferFailed,
    fetch,
    parse_location,
    put,
)
from pokus.worker.zygote import Zygote, ZygoteLost

type ArtifactKind = Literal["dataset", "preview", "chart_option", "log", "payload"]

PAYLOAD_MAX_SIZE = 5_000_000
"""``chartPayloadMaxSize`` in ``freshness.ts``: a larger payload is measured, never stored."""
_PROJECTION_LIMITS = Limits(timeout=60, memory=2 * 1024**3)
_KEPT = 60 * 60
"""Seconds a job is kept once its process has ended, for a caller that never deletes it."""
_READ = 64 * 1024


@dataclass(frozen=True)
class Artifact:
    """A file the caller must give a place to, unless its storage has that content already."""

    kind: ArtifactKind
    hash: str
    size: int
    path: Path

    def described(self) -> Json:
        return {"kind": self.kind, "hash": self.hash, "size": self.size}


def _artifact(kind: ArtifactKind, path: Path) -> Artifact:
    # Hashed here, once the script's processes are gone, so nothing can change what was hashed.
    with path.open("rb") as file:
        digest = hashlib.file_digest(file, "sha256").hexdigest()
    return Artifact(kind, digest, path.stat().st_size, path)


@dataclass(frozen=True)
class Ended:
    """How a job's process ended, and what it left behind."""

    outcome: Json
    """``{"exit": code}`` or ``{"limit": limit}``, from its supervisor."""
    result: Json | None
    """What the process concluded, if it got that far."""
    reads: Reads
    log: Json


@dataclass(frozen=True)
class Concluded:
    result: Json
    artifacts: Sequence[Artifact]


class JobFailed(Exception):
    """The service could not do the job, which says nothing about the node's code."""


class Task(Protocol):
    """What a job does. The job itself fetches, runs, watches and stores."""

    limits: Limits

    def inputs(self) -> Mapping[str, tuple[Location, str]]:
        """Where each input dataset is, and the hash its content must have."""
        ...

    def prepare(self, work: Path) -> Json:
        """Writes what the process needs, and answers with its ``job.json``."""
        ...

    def conclude(self, ended: Ended, work: Path) -> Concluded: ...


def _exit_reason(code: int) -> str:
    if code == -signal.SIGKILL:
        return "the script was killed, probably because the machine ran out of memory"
    if code < 0:
        return f"the script was killed by {signal.Signals(-code).name}"
    return f"the script ended its process early, with exit code {code}"


class NodeTask:
    """Runs a node's script. Whatever the script does, the conclusion is a ``RunReport``."""

    def __init__(self, request: RunRequest) -> None:
        self.limits = request.manifest.limits
        self._request = request
        self._sources = {
            name: parse_location(location, f"input `{name}`")
            for name, location in request.inputs.items()
        }

    def inputs(self) -> Mapping[str, tuple[Location, str]]:
        hashes = self._request.manifest.datasets
        return {name: (source, hashes[name]) for name, source in self._sources.items()}

    def prepare(self, work: Path) -> Json:
        request = self._request
        file = f"{request.node_name}.py"
        code = script.code_dir(work)
        code.mkdir()
        (code / file).write_bytes(request.source.encode("utf-8", "surrogatepass"))
        if request.lib:
            script.write_lib(code, request.lib)
        return {
            "_tag": "node",
            "file": file,
            "kind": request.kind,
            "node": request.node_key,
            "inputs": sorted(request.inputs),
            "params": request.manifest.params,
            "lib": sorted(request.lib),
            "dataset_size": request.manifest.dataset_size,
        }

    def conclude(self, ended: Ended, work: Path) -> Concluded:
        out, reads, log = script.out_dir(work), ended.reads, ended.log
        match ended.outcome, ended.result:
            case {"limit": limit}, _:
                return Concluded(contract.limit_exceeded(reads, limit, log), [])
            case _, {"_tag": "dataset_too_large"}:
                return Concluded(contract.limit_exceeded(reads, "dataset_size", log), [])
            case _, {"_tag": "failed", "message": message}:
                return Concluded(contract.failed(reads, message, log), [])
            case _, {"_tag": "chart", "data": data}:
                option = _artifact("chart_option", option_file(out))
                output = {
                    "_tag": "chart",
                    "option": {"hash": option.hash, "size": option.size},
                    "data": [[name, sorted(columns)] for name, columns in sorted(data.items())],
                }
                return Concluded(contract.succeeded(reads, output, log), [option])
            case _, {"_tag": "datasets", "rows": rows}:
                written, artifacts = [], []
                for name, count in sorted(rows.items()):
                    dataset = _artifact("dataset", dataset_file(out, name))
                    preview = _artifact("preview", preview_file(out, name))
                    artifacts += [dataset, preview]
                    version = {
                        "hash": dataset.hash,
                        "size": dataset.size,
                        "rows": count,
                        "preview": preview.hash,
                    }
                    written.append([name, version])
                output = {"_tag": "datasets", "written": written}
                return Concluded(contract.succeeded(reads, output, log), artifacts)
        reason = _exit_reason(ended.outcome["exit"])
        return Concluded(contract.failed(reads, reason, log), [])


class ProjectionTask:
    """Projects some columns of a dataset version. The conclusion is a ``Projection``."""

    limits = _PROJECTION_LIMITS

    def __init__(self, request: ProjectionRequest) -> None:
        self._request = request
        self._source = parse_location(request.source, "the dataset")

    def inputs(self) -> Mapping[str, tuple[Location, str]]:
        return {self._request.dataset: (self._source, self._request.hash)}

    def prepare(self, work: Path) -> Json:
        script.code_dir(work).mkdir()
        return {
            "_tag": "projection",
            "inputs": [self._request.dataset],
            "columns": list(self._request.columns),
        }

    def conclude(self, ended: Ended, work: Path) -> Concluded:
        match ended.outcome, ended.result:
            case {"limit": limit}, _:
                raise JobFailed(f"the projection passed its {limit} limit")
            case _, {"_tag": "column_missing"}:
                return Concluded(ended.result, [])
            case _, {"_tag": "projected"}:
                payload = _artifact("payload", script.payload_file(script.out_dir(work)))
                result = {"_tag": "projected", "payload": payload.hash, "size": payload.size}
                return Concluded(result, [payload] if payload.size <= PAYLOAD_MAX_SIZE else [])
        raise JobFailed("the dataset could not be projected")


type Status = Json
_RUNNING: Status = {"_tag": "running"}


class Job:
    """One job, on a thread of its own.

    It is ``running`` until its process ends, then ``storing`` until the caller has said where its
    artifacts go, then ``finished``. It is ``unavailable`` when the service could not do it.
    """

    def __init__(self, id: str, task: Task, work: Path, zygote: Zygote) -> None:
        self.id = id
        self.ended_at = math.inf
        """When it stopped running, by the monotonic clock."""
        self._task = task
        self._work = work
        self._zygote = zygote
        self._changed = threading.Condition()
        self._status = _RUNNING
        self._concluded = Concluded({}, [])
        self._cancelled = False
        self._control: socket.socket | None = None
        self._storing = threading.Lock()
        work.mkdir(mode=0o700)
        self._log = RunLog(work / "log")
        self._thread = threading.Thread(target=self._run, name=f"job {id}", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def status(self, wait: float) -> Status:
        """Where the job stands, once it is no longer running or ``wait`` seconds have passed."""
        with self._changed:
            self._changed.wait_for(lambda: self._status is not _RUNNING, wait)
            return self._status

    def read_log(self, offset: int) -> bytes | None:
        """The log from ``offset`` on, as soon as there is any, or none once it has ended."""
        while True:
            with self._changed:
                if self._cancelled:
                    return None
                with self._log.path.open("rb") as file:
                    file.seek(offset)
                    if output := file.read(_READ):
                        return output
                if self._status is not _RUNNING:
                    return None
                self._changed.wait()

    def store(self, targets: Mapping[str, Location]) -> Status:
        """Stores the artifacts at the places given, by hash, and finishes the job.

        One without a place is taken to be stored already. If any fails, the job keeps them all,
        so the caller can try again with new URLs.
        """
        with self._storing:
            status = self.status(wait=0)
            if status["_tag"] == "finished":
                return status
            if status["_tag"] != "storing":
                raise RequestInvalid("the job has nothing to store")
            artifacts = {artifact.hash: artifact for artifact in self._concluded.artifacts}
            if not targets.keys() <= artifacts.keys():
                raise RequestInvalid("a target names a hash the job did not produce")
            for hash, target in targets.items():
                put(artifacts[hash].path, target, f"the {artifacts[hash].kind} {hash}")
            return self._finish()

    def cancel(self) -> None:
        """Stops the job, and returns once none of its processes or files are left."""
        with self._changed:
            self._cancelled = True
            if self._control is not None:
                # Its supervisor closes the other direction once it has killed everything.
                self._control.shutdown(socket.SHUT_WR)
            self._changed.notify_all()
        self._thread.join()
        with self._storing:
            shutil.rmtree(self._work, ignore_errors=True)

    def _become(self, status: Status) -> Status:
        with self._changed:
            if self._status is _RUNNING:
                self.ended_at = time.monotonic()
            self._status = status
            self._changed.notify_all()
        return status

    def _finish(self) -> Status:
        # The log stays readable; the rest is stored, and can be large.
        shutil.rmtree(script.out_dir(self._work), ignore_errors=True)
        return self._become({"_tag": "finished", "result": self._concluded.result})

    def _run(self) -> None:
        try:
            self._concluded = self._conclude()
        except Cancelled:
            return
        except (TransferFailed, JobFailed, ZygoteLost) as error:
            self._become({"_tag": "unavailable", "reason": str(error)})
        except Exception as error:
            # Its text may name what must not be logged, so only its kind is.
            print(f"job {self.id} failed: {type(error).__name__}", file=sys.stderr)
            reason = f"the worker service failed ({type(error).__name__})"
            self._become({"_tag": "unavailable", "reason": reason})
        else:
            if self._concluded.artifacts:
                described = [artifact.described() for artifact in self._concluded.artifacts]
                self._become({"_tag": "storing", "artifacts": described})
            else:
                self._finish()

    def _conclude(self) -> Concluded:
        inputs = self._task.inputs()
        script.input_file(self._work, "").parent.mkdir()
        script.out_dir(self._work).mkdir()
        for name, (source, hash) in inputs.items():
            destination = script.input_file(self._work, name)
            fetch(source, destination, hash, f"dataset `{name}`", lambda: self._cancelled)
        job = self._task.prepare(self._work)
        script.job_file(self._work).write_text(json.dumps(job))
        reads = Reads()
        try:
            outcome = self._watch(reads)
        finally:
            self._log.close()
        # Only the outputs and the log are still needed.
        shutil.rmtree(script.input_file(self._work, "").parent, ignore_errors=True)
        ended = Ended(outcome, self._result(), reads, self._log.report())
        concluded = self._task.conclude(ended, self._work)
        artifacts = {artifact.hash: artifact for artifact in concluded.artifacts}
        if self._log.path.stat().st_size > 0:
            log = _artifact("log", self._log.path)
            artifacts.setdefault(log.hash, log)
        return Concluded(concluded.result, list(artifacts.values()))

    def _result(self) -> Json | None:
        file = script.result_file(self._work)
        return json.loads(file.read_bytes()) if file.exists() else None

    def _watch(self, reads: Reads) -> Json:
        """Starts the process and collects what it says until all of its processes are gone."""
        control, theirs = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        output, output_end = os.pipe()
        announced, announced_end = os.pipe()
        try:
            try:
                with self._changed:
                    if self._cancelled:
                        raise Cancelled
                    self._control = control
                self._zygote.spawn(
                    self._work, self._task.limits, (theirs.fileno(), output_end, announced_end)
                )
            finally:
                # The copies the process holds are then the only ones, so its end closes them.
                theirs.close()
                os.close(output_end)
                os.close(announced_end)
            outcome = self._collect(control, output, announced, reads)
        finally:
            with self._changed:
                self._control = None
            control.close()
            os.close(output)
            os.close(announced)
        if self._cancelled:
            raise Cancelled
        if outcome is None:
            raise JobFailed("the process that ran the script was lost")
        return outcome

    def _collect(
        self, control: socket.socket, output: int, announced: int, reads: Reads
    ) -> Json | None:
        outcome: Json | None = None
        partial = b""
        with selectors.DefaultSelector() as selector:
            for source in (control.fileno(), output, announced):
                selector.register(source, selectors.EVENT_READ)
            while selector.get_map():
                for key, _ in selector.select():
                    chunk = os.read(key.fd, _READ)
                    if not chunk:
                        selector.unregister(key.fd)
                    elif key.fd == control.fileno():
                        outcome = json.loads(chunk)
                    elif key.fd == output:
                        with self._changed:
                            self._log.append(chunk)
                            self._changed.notify_all()
                    else:
                        *lines, partial = (partial + chunk).split(b"\n")
                        for line in lines:
                            _record(reads, line)
        return outcome


def _record(reads: Reads, line: bytes) -> None:
    """Records an announced read. A script can write to the channel too, so a line that is not one
    is ignored."""
    try:
        announced: Any = json.loads(line)
    except ValueError:
        return
    match announced:
        case {"datasets": str(name)}:
            reads.add("datasets", name)
        case {"params": str(name)}:
            reads.add("params", name)
        case {"lib": str(name)}:
            reads.add("lib", name)


class Jobs:
    """Every job the service holds, by id."""

    def __init__(self, root: Path, zygote: Zygote) -> None:
        self._root = root
        self._zygote = zygote
        self._lock = threading.Lock()
        self._jobs: dict[str, Job] = {}

    def start(self, id: str, task: Task) -> Job:
        """Starts a job, or finds the one that has this id, so a repeated request is harmless."""
        self._drop_old()
        with self._lock:
            if id in self._jobs:
                return self._jobs[id]
            job = Job(id, task, self._root / id, self._zygote)
            job.start()
            self._jobs[id] = job
            return job

    def find(self, id: str) -> Job | None:
        with self._lock:
            return self._jobs.get(id)

    def remove(self, id: str) -> None:
        """Cancels a job if it is still going, and forgets it."""
        job = self.find(id)
        if job is not None:
            job.cancel()
            with self._lock:
                self._jobs.pop(id, None)

    def stop(self) -> None:
        for id in list(self._jobs):
            self.remove(id)

    def _drop_old(self) -> None:
        kept_since = time.monotonic() - _KEPT
        with self._lock:
            old = [id for id, job in self._jobs.items() if job.ended_at < kept_since]
        for id in old:
            self.remove(id)
