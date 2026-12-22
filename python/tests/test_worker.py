"""The service itself: limits, cancelling, logs, transfers and who may call it."""

import os
import select
import signal
import subprocess
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import closing
from dataclasses import replace
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import polars as pl
import pytest
from conftest import StartWorker
from worker_client import COMMAND, MIB, NODE_KEY, Worker, sha256

SIGNATURE = "signature-canary"

WRITE = """
import polars as pl
import pokus as pk

pk.write(pl.DataFrame({"a": [1, 2], "b": ["x", "y"]}), "small")
"""

# Starts a program in a session of its own whose parent then ends, as a daemon does.
DETACH = """
import subprocess, sys, time
import pokus as pk

pk.param("seed")
subprocess.run([sys.executable, "-c", '''
import subprocess
print(subprocess.Popen(["sleep", "300"], start_new_session=True).pid, flush=True)
'''])
print("started")
"""


def wait_until(holds: Callable[[], bool]) -> None:
    deadline = time.monotonic() + 20
    while not holds():
        assert time.monotonic() < deadline
        time.sleep(0.01)


def is_running(pid: int) -> bool:
    return Path(f"/proc/{pid}").exists()


def detached_pid(worker: Worker, id: str) -> int:
    """The process a ``DETACH`` run left, once the run says it started it."""
    path = f"/jobs/{id}/log"
    with closing(HTTPConnection("127.0.0.1", worker.port, timeout=20)) as connection:
        connection.request("GET", path)
        return int(connection.getresponse().readline())


@pytest.fixture(scope="module")
def small(worker: Worker) -> str:
    return worker.run(WRITE).written["small"]["hash"]


def test_a_run_past_its_timeout_keeps_its_reads_and_log(worker: Worker, small: str) -> None:
    started = time.monotonic()
    done = worker.run(
        """
import time
import pokus as pk

pk.read("small")
pk.param("seed")
print("half a li", end="")
try:
    time.sleep(60)
finally:
    pk.param("later")
""",
        kind="transform",
        inputs={"small": small},
        timeout=4_000,
    )
    assert time.monotonic() - started < 30
    assert done.result == {
        "_tag": "limit_exceeded",
        "reads": {"datasets": ["small"], "params": ["seed"], "lib": []},
        "limit": "timeout",
        "log": {"tail": "half a li", "truncated": False},
    }


ALLOCATE = """
import time
held = []
for _ in range(60):
    held.append(bytearray(b"x") * (5 * 1024 * 1024))
    time.sleep(0.01)
time.sleep(300)
"""


@pytest.mark.parametrize("where", ["in the script", "in a program it starts"])
def test_a_run_past_its_memory_cap_is_stopped(worker: Worker, small: str, where: str) -> None:
    allocate = ALLOCATE if where == "in the script" else f"run([executable, '-c', {ALLOCATE!r}])"
    done = worker.run(
        f"""
from subprocess import run
from sys import executable
import pokus as pk

pk.read("small")
{allocate}
""",
        kind="transform",
        inputs={"small": small},
        memory=200 * MIB,
        timeout=300_000,
    )
    assert done.result["_tag"] == "limit_exceeded"
    assert done.result["limit"] == "memory"
    assert done.result["reads"]["datasets"] == ["small"]


@pytest.mark.parametrize("handling", ["", "\nexcept pk.NodeError:\n    pass"])
def test_a_dataset_past_its_size_ends_the_run(worker: Worker, handling: str) -> None:
    """Even if the script catches the error and goes on."""
    write = 'pk.write(pl.DataFrame({"x": pk.rng().random(100_000)}), "large")'
    body = f"try:\n    {write}{handling}" if handling else write
    done = worker.run(
        f"import polars as pl\nimport pokus as pk\n{body}\n",
        dataset_size=100_000,
    )
    assert (done.result["_tag"], done.result["limit"]) == ("limit_exceeded", "dataset_size")
    assert done.result["reads"]["params"] == ["seed"]


def test_cancelling_kills_a_detached_process(worker: Worker) -> None:
    id = worker.start(worker.run_request(DETACH + "time.sleep(300)"))
    pid = detached_pid(worker, id)
    assert is_running(pid)
    assert worker.request("DELETE", f"/jobs/{id}")[0] == 204
    assert not is_running(pid)
    assert worker.request("GET", f"/jobs/{id}")[0] == 404
    assert worker.request("DELETE", f"/jobs/{id}")[0] == 204


@pytest.mark.parametrize("ending", ["time.sleep(300)", ""])
def test_no_process_outlives_its_run(worker: Worker, ending: str) -> None:
    """Whether the run is stopped by its timeout or its script simply ends."""
    id = worker.start(worker.run_request(DETACH + ending, timeout=5_000))
    pid = detached_pid(worker, id)
    result = worker.finish(id).result
    assert result["_tag"] == ("limit_exceeded" if ending else "failed")
    assert not is_running(pid)


def test_a_script_that_kills_its_process_group_is_still_reported(worker: Worker) -> None:
    done = worker.run("""
import os, signal
import pokus as pk
pk.param("seed")
os.killpg(os.getpgrp(), signal.SIGTERM)
""")
    assert done.message == "the script was killed by SIGTERM"
    assert done.result["reads"]["params"] == ["seed"]


def test_a_waiting_caller_learns_of_a_cancellation(worker: Worker) -> None:
    id = worker.start(worker.run_request("import time; print('up'); time.sleep(300)"))
    logs: list[Any] = []
    reader = threading.Thread(target=lambda: logs.append(worker.request("GET", f"/jobs/{id}/log")))
    reader.start()
    wait_until(lambda: worker.request("GET", f"/jobs/{id}")[1] == {"_tag": "running"})
    worker.request("DELETE", f"/jobs/{id}")
    reader.join(timeout=20)
    assert not reader.is_alive()


def test_a_run_ends_with_the_service(start: StartWorker) -> None:
    """Even when the service is killed and cannot clean up."""
    worker, process = start()
    pid = detached_pid(worker, worker.start(worker.run_request(DETACH + "time.sleep(300)")))
    process.kill()
    wait_until(lambda: not is_running(pid))


def test_the_warm_process_is_started_again(start: StartWorker) -> None:
    worker, process = start()
    found = subprocess.run(
        ["pgrep", "-P", str(process.pid)], capture_output=True, text=True, check=True
    )
    [warm] = found.stdout.split()
    exited = select.poll()
    exited.register(os.pidfd_open(int(warm)), select.POLLIN)
    os.kill(int(warm), signal.SIGKILL)
    assert exited.poll(20_000)
    assert "small" in worker.run(WRITE).written


def test_a_script_sees_no_secret_of_the_service(worker: Worker) -> None:
    done = worker.run(f"""
import os
from pathlib import Path

print(sorted(os.environ))
for source in ["/proc/self/environ", "/proc/{worker.pid}/environ", "/proc/{worker.pid}/mem"]:
    try:
        with open(source, "rb") as file:
            print(source, b"canary" in file.read(100_000))
    except OSError as error:
        print(source, type(error).__name__)
""")
    tail = done.result["log"]["tail"]
    assert "POKUS_CANARY" not in tail
    assert "/proc/self/environ False" in tail
    assert tail.count("PermissionError") == 2


def test_runs_do_not_share_state(worker: Worker) -> None:
    first = worker.run("import polars, os\npolars.leak = 1\nos.environ['LEAK'] = '1'\n")
    second = worker.run("import polars, os\nprint(hasattr(polars, 'leak'), 'LEAK' in os.environ)\n")
    assert first.message == second.message
    assert second.result["log"]["tail"] == "False False\n"


def test_runs_go_on_side_by_side(worker: Worker) -> None:
    ids = [worker.start(worker.run_request(WRITE)) for _ in range(6)]
    hashes = {worker.finish(id).written["small"]["hash"] for id in ids}
    assert len(hashes) == 1


def test_the_log_streams_while_the_script_runs(worker: Worker, tmp_path: Path) -> None:
    gate = tmp_path / "gate"
    id = worker.start(
        worker.run_request(f"""
import os, sys, time
print("first")
while not os.path.exists({str(gate)!r}):
    time.sleep(0.01)
print("second", file=sys.stderr)
""")
    )
    with closing(HTTPConnection("127.0.0.1", worker.port, timeout=20)) as connection:
        connection.request("GET", f"/jobs/{id}/log")
        response = connection.getresponse()
        assert response.readline() == b"first\n"
        assert worker.request("GET", f"/jobs/{id}")[1] == {"_tag": "running"}
        gate.touch()
        assert response.read() == b"second\n"
    assert worker.request("GET", f"/jobs/{id}/log?from=6") == (200, b"second\n")
    worker.finish(id)


def test_a_long_log_is_stored_whole_and_reported_by_its_tail(worker: Worker) -> None:
    done = worker.run("for i in range(20_000): print(f'é{i:08}')")
    [log] = [artifact for artifact in done.artifacts if artifact["kind"] == "log"]
    whole = done.content(log["hash"]).decode()
    report = done.result["log"]
    assert whole.count("\n") == 20_000
    assert report["truncated"]
    assert whole.endswith(report["tail"])
    assert 65_000 < len(report["tail"].encode()) <= 64 * 1024


def test_a_run_started_twice_runs_once(worker: Worker) -> None:
    request = worker.run_request(WRITE)
    assert worker.start(request) == worker.start(request)
    assert "small" in worker.finish(request["id"]).written


@pytest.fixture
def storage() -> Iterator[tuple[str, dict[str, bytes], list[str]]]:
    """An HTTP store that wants a signature, as presigned URLs have, and logs what it is asked."""
    content: dict[str, bytes] = {}
    asked: list[str] = []

    class Store(BaseHTTPRequestHandler):
        def _answer(self, status: int, body: bytes = b"") -> None:
            self.send_response(status)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _key(self) -> str | None:
            path, _, query = self.path.partition("?")
            asked.append(f"{self.command} {path}")
            return path.strip("/") if query == f"sig={SIGNATURE}" else None

        def do_GET(self) -> None:
            key = self._key()
            if key in content:
                self._answer(200, content[key])
            else:
                self._answer(403)

        def do_PUT(self) -> None:
            body = self.rfile.read(int(self.headers["Content-Length"]))
            key = self._key()
            if key is not None:
                content[key] = body
            self._answer(403 if key is None else 200)

        def log_message(self, format: str, *args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Store)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_address[1]}", content, asked
    server.shutdown()
    server.server_close()


def test_artifacts_move_over_http(
    worker: Worker, small: str, storage: tuple[str, dict[str, bytes], list[str]]
) -> None:
    url, content, asked = storage
    content[small] = (worker.store / small).read_bytes()
    request = worker.run_request(
        'import pokus as pk\npk.write(pk.read("small").head(1), "first")\nprint("done")',
        kind="transform",
        inputs={"small": small},
        locations={"small": f"{url}/{small}?sig={SIGNATURE}"},
    )
    id = worker.start(request)
    artifacts = worker.settle(id)["artifacts"]
    assert [artifact["kind"] for artifact in artifacts] == ["dataset", "preview", "log"]

    # A refused target keeps the job, so new URLs can be tried.
    def targets(signature: str) -> dict[str, dict[str, str]]:
        return {"targets": {a["hash"]: f"{url}/{a['hash']}?sig={signature}" for a in artifacts}}

    status, refused = worker.request("POST", f"/jobs/{id}/targets", targets("expired"))
    assert (status, refused["error"].rpartition(": ")[2]) == (502, "HTTP 403")
    assert "expired" not in refused["error"]
    status, job = worker.request("POST", f"/jobs/{id}/targets", targets(SIGNATURE))
    assert (status, job["_tag"]) == (200, "finished")
    assert worker.request("POST", f"/jobs/{id}/targets", targets(SIGNATURE)) == (200, job)

    assert asked[0] == f"GET /{small}"
    for artifact in artifacts:
        assert sha256(content[artifact["hash"]]) == artifact["hash"]
        assert len(content[artifact["hash"]]) == artifact["size"]
    worker.request("DELETE", f"/jobs/{id}")


def test_what_is_already_stored_needs_no_target(worker: Worker) -> None:
    id = worker.start(worker.run_request(WRITE))
    assert worker.settle(id)["_tag"] == "storing"
    status, job = worker.request("POST", f"/jobs/{id}/targets", {"targets": {}})
    assert (status, job["result"]["_tag"]) == (200, "succeeded")
    worker.request("DELETE", f"/jobs/{id}")


@pytest.mark.parametrize("problem", ["refused", "unreachable", "other content"])
def test_an_input_that_cannot_be_fetched_is_not_the_script_s_failure(
    worker: Worker,
    small: str,
    storage: tuple[str, dict[str, bytes], list[str]],
    problem: str,
) -> None:
    url, content, _ = storage
    content[small] = b"tampered"
    signature = "wrong" if problem == "refused" else SIGNATURE
    base = "http://127.0.0.1:1" if problem == "unreachable" else url
    id = worker.start(
        worker.run_request(
            WRITE,
            kind="transform",
            inputs={"small": small},
            locations={"small": f"{base}/{small}?sig={signature}"},
        )
    )
    job = worker.settle(id)
    worker.request("DELETE", f"/jobs/{id}")
    reason = {
        "refused": "HTTP 403",
        "unreachable": "ConnectionRefusedError",
        "other content": "its content does not have the expected hash",
    }[problem]
    assert job == {
        "_tag": "unavailable",
        "reason": f"could not fetch dataset `small`: {reason}",
    }


def test_a_projection_is_arrow_of_the_columns_asked_for(worker: Worker, small: str) -> None:
    key = {"dataset": "small", "hash": small, "columns": ["b", "a"]}
    request = {"key": key, "source": str(worker.store / small)}
    done = worker.finish(worker.start(request, "/projections"))
    assert done.result["_tag"] == "projected"
    payload = done.content(done.result["payload"])
    assert len(payload) == done.result["size"]
    assert pl.read_ipc_stream(payload).rows() == [("x", 1), ("y", 2)]
    assert worker.finish(worker.start(request, "/projections")).result == done.result


def test_a_projection_over_5_mb_is_measured_and_not_stored(worker: Worker) -> None:
    source = """
import polars as pl
import pokus as pk

pk.write(pl.DataFrame({"a": pl.zeros(700_000, pl.Int64, eager=True)}), "wide")
"""
    hash = worker.run(source).written["wide"]["hash"]
    key = {"dataset": "wide", "hash": hash, "columns": ["a"]}
    done = worker.finish(
        worker.start({"key": key, "source": str(worker.store / hash)}, "/projections")
    )
    assert done.result["size"] > 5_000_000
    assert done.artifacts == []


@pytest.mark.parametrize(
    ("change", "reason"),
    [
        ({"id": "../r_1"}, "the run id is not valid"),
        ({"source": "print()"}, "the source is not the code the manifest names"),
        ({"lib": {"extra": ""}}, "lib must name exactly what the manifest does"),
        ({"inputs": {"extra": "/x"}}, "inputs must name exactly what the manifest does"),
        ({"manifest": {}}, "the manifest has no `code`"),
        ({"node": {"key": NODE_KEY, "name": "../x", "kind": "generator"}}, "the node's name"),
        ({"node": {"key": NODE_KEY, "name": "x", "kind": "table"}}, "the node's kind is not valid"),
    ],
)
def test_a_request_outside_the_contract_is_refused(
    worker: Worker, change: dict[str, Any], reason: str
) -> None:
    status, answer = worker.request("POST", "/runs", worker.run_request(WRITE) | change)
    assert status == 400
    assert reason in answer["error"]


def test_a_refused_location_is_not_repeated(worker: Worker, small: str) -> None:
    request = worker.run_request(
        WRITE, inputs={"small": small}, locations={"small": f"ftp://store/?sig={SIGNATURE}"}
    )
    status, answer = worker.request("POST", "/runs", request)
    assert status == 400
    assert SIGNATURE not in answer["error"]


@pytest.mark.parametrize(
    ("headers", "status"),
    [
        ({"Origin": "https://example.com"}, 403),
        ({"Origin": "null"}, 403),
        ({"Host": "rebound.example.com"}, 403),
        ({"Content-Type": "text/plain"}, 415),
    ],
)
def test_a_web_page_cannot_start_a_run(
    worker: Worker, headers: dict[str, str], status: int
) -> None:
    request = worker.run_request(WRITE)
    assert worker.request("POST", "/runs", request, headers)[0] == status
    assert worker.request("GET", f"/jobs/{request['id']}")[0] == 404


def test_a_token_is_checked_when_there_is_one(start: StartWorker) -> None:
    worker, _ = start({"POKUS_WORKER_TOKEN": "token-canary"})
    assert worker.request("GET", "/health")[0] == 401
    assert replace(worker, token="wrong").request("GET", "/health")[0] == 401
    answer = replace(worker, token="token-canary").request("GET", "/health")
    assert answer == (200, {"status": "ok"})


def test_the_service_needs_a_token_beyond_loopback() -> None:
    environment = {name: v for name, v in os.environ.items() if name != "POKUS_WORKER_TOKEN"}
    command = [str(COMMAND), "--host", "0.0.0.0"]
    refused = subprocess.run(command, env=environment, capture_output=True, text=True, timeout=30)
    assert refused.returncode == 2
    assert "set POKUS_WORKER_TOKEN" in refused.stderr
