import subprocess
from collections.abc import Callable, Iterator, Mapping
from pathlib import Path

import pytest
from worker_client import Worker, listening_port, start_worker

SECRET = "canary-of-the-service-environment"


def pytest_addoption(parser: pytest.Parser) -> None:
    parser.addoption(
        "--update-contract",
        action="store_true",
        help="rewrite the golden files in tests/fixtures/contract from what the worker does now",
    )


@pytest.fixture(scope="session")
def worker(tmp_path_factory: pytest.TempPathFactory) -> Iterator[Worker]:
    """One warm service for all tests, as in use. Its work directory must end up empty."""
    work: Path = tmp_path_factory.mktemp("work")
    process = start_worker(work, {"POKUS_CANARY": SECRET})
    try:
        yield Worker(listening_port(process), tmp_path_factory.mktemp("store"), process.pid)
    finally:
        process.terminate()
        _, errors = process.communicate(timeout=20)
    assert errors == ""
    assert process.returncode == 0
    assert list(work.iterdir()) == []


type StartWorker = Callable[..., tuple[Worker, subprocess.Popen[str]]]


@pytest.fixture
def start(tmp_path: Path) -> Iterator[StartWorker]:
    """Starts a service of the test's own, which never outlives the test."""
    started: list[subprocess.Popen[str]] = []

    def start(environment: Mapping[str, str] | None = None) -> tuple[Worker, subprocess.Popen[str]]:
        store = tmp_path / "store"
        store.mkdir()
        process = start_worker(tmp_path, environment)
        started.append(process)
        return Worker(listening_port(process), store, process.pid), process

    yield start
    for process in started:
        process.kill()
        process.communicate(timeout=20)
