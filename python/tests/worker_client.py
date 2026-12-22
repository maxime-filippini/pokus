"""Drives a real ``pokus-worker`` process over HTTP, as the TypeScript runner will."""

import hashlib
import http.client
import json
import os
import subprocess
import sys
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

MIB = 1024 * 1024
COMMAND = Path(sys.executable).parent / "pokus-worker"
NODE_KEY = "n_00000000000000000000000001"
OTHER_NODE_KEY = "n_00000000000000000000000002"


def sha256(content: str | bytes) -> str:
    return hashlib.sha256(content.encode() if isinstance(content, str) else content).hexdigest()


def run_id(name: str) -> str:
    return f"r_{sha256(name)[:26]}"


@dataclass
class Done:
    """A finished job, its artifacts stored under their hashes in ``store``."""

    result: Any
    artifacts: list[Any]
    store: Path

    @property
    def message(self) -> str:
        assert self.result["_tag"] == "failed", self.result
        return self.result["message"]

    @property
    def written(self) -> dict[str, Any]:
        assert self.result["_tag"] == "succeeded", self.result
        return dict(self.result["output"]["written"])

    def content(self, hash: str) -> bytes:
        return (self.store / hash).read_bytes()


@dataclass
class Worker:
    port: int
    store: Path
    pid: int
    token: str | None = None
    _runs: int = field(default=0)

    def request(
        self, method: str, path: str, body: Any = None, headers: Mapping[str, str] | None = None
    ) -> tuple[int, Any]:
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=60)
        sent = {"Content-Type": "application/json"} if body is not None else {}
        if self.token is not None:
            sent["Authorization"] = f"Bearer {self.token}"
        content = None if body is None else json.dumps(body)
        try:
            connection.request(method, path, content, sent | dict(headers or {}))
            response = connection.getresponse()
            received = response.read()
        finally:
            connection.close()
        is_json = response.headers.get_content_type() == "application/json"
        return response.status, json.loads(received) if is_json else received

    def run_request(
        self,
        source: str,
        *,
        kind: str = "generator",
        node: str = NODE_KEY,
        name: str = "node",
        inputs: Mapping[str, str] | None = None,
        params: Mapping[str, Any] | None = None,
        lib: Mapping[str, str] | None = None,
        timeout: int = 30_000,
        memory: int = 1024 * MIB,
        dataset_size: int = 50 * MIB,
        locations: Mapping[str, str] | None = None,
    ) -> dict[str, Any]:
        """A request for a run whose inputs, given by hash, are in the store."""
        self._runs += 1
        inputs, lib = inputs or {}, lib or {}
        manifest = {
            "code": {"revision": 1, "hash": sha256(source)},
            "environment": {"lockfile": sha256("lockfile"), "runtime": "test"},
            "limits": {
                "timeout": {"_tag": "Millis", "value": timeout},
                "memory": memory,
                "datasetSize": dataset_size,
            },
            "datasets": [[dataset, hash] for dataset, hash in inputs.items()],
            "params": [[name, value] for name, value in ({"seed": 1} | dict(params or {})).items()],
            "lib": [[path, sha256(module)] for path, module in lib.items()],
        }
        return {
            "id": run_id(f"{os.getpid()} {self._runs}"),
            "node": {"key": node, "name": name, "kind": kind},
            "manifest": manifest,
            "source": source,
            "lib": dict(lib),
            "inputs": {name: str(self.store / hash) for name, hash in inputs.items()}
            | dict(locations or {}),
        }

    def start(self, request: Mapping[str, Any], path: str = "/runs") -> str:
        status, started = self.request("POST", path, request)
        assert status == 202, started
        return started["id"]

    def settle(self, id: str) -> Any:
        """The job's status once it is no longer running."""
        status, job = self.request("GET", f"/jobs/{id}?wait=60")
        assert status == 200, job
        return job

    def finish(self, id: str) -> Done:
        """Stores whatever the job made, and answers with how it finished."""
        job = self.settle(id)
        artifacts = job.get("artifacts", [])
        if job["_tag"] == "storing":
            targets = {a["hash"]: str(self.store / a["hash"]) for a in artifacts}
            status, job = self.request("POST", f"/jobs/{id}/targets", {"targets": targets})
            assert status == 200, job
        assert job["_tag"] == "finished", job
        self.request("DELETE", f"/jobs/{id}")
        return Done(job["result"], artifacts, self.store)

    def run(self, source: str, **options: Any) -> Done:
        return self.finish(self.start(self.run_request(source, **options)))


def start_worker(work: Path, environment: Mapping[str, str] | None = None) -> subprocess.Popen[str]:
    """Starts the service on a free port, which its first line of output names."""
    return subprocess.Popen(
        [str(COMMAND), "--port", "0", "--work-dir", str(work)],
        env=os.environ | dict(environment or {}),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )


def listening_port(process: subprocess.Popen[str]) -> int:
    assert process.stdout is not None
    line = process.stdout.readline()
    assert "listens on" in line, line
    return int(line.rpartition(":")[2])
