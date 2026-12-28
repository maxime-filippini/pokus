"""Rules that are easier to see without a run."""

from pathlib import Path

import pytest
from worker_client import Worker

from pokus._text import cut, is_lib_path, utf16_length
from pokus.worker.contract import RequestInvalid, parse_manifest, parse_run_request
from pokus.worker.jobs import Jobs, NodeTask
from pokus.worker.run_log import RunLog
from pokus.worker.transfer import FileLocation, HttpLocation, parse_location
from pokus.worker.zygote import Zygote


def test_text_is_cut_where_javascript_counts() -> None:
    assert cut("a😀b", 2) == "a"
    assert cut("a😀b", 3) == "a😀"
    assert utf16_length("a😀b") == 4
    assert cut("a\ud800", 5) == "a?"


@pytest.mark.parametrize(
    ("path", "allowed"),
    [("stats", True), ("a.b_1", True), ("a.class", False), ("a..b", False), ("../a", False)],
)
def test_lib_paths(path: str, allowed: bool) -> None:
    assert is_lib_path(path) is allowed


def test_a_log_past_its_file_size_keeps_its_tail(tmp_path: Path) -> None:
    log = RunLog(tmp_path / "log", file_max=10)
    for part in (b"12345", b"6789012", b"last"):
        log.append(part)
    log.close()
    kept = log.path.read_bytes()
    assert kept.startswith(b"1234567890\n[pokus: ")
    assert kept.count(b"[pokus: ") == 1
    assert log.report() == {"tail": "123456789012last", "truncated": False}


def test_a_tail_never_starts_inside_a_character(tmp_path: Path) -> None:
    log = RunLog(tmp_path / "log")
    log.append("é".encode() * 40_000 + b"x")
    log.close()
    assert log.report() == {"tail": "é" * 32_767 + "x", "truncated": True}


def test_a_job_nobody_collects_is_dropped_in_time(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    zygote = Zygote()
    zygote.start()
    try:
        jobs = Jobs(tmp_path, zygote)
        node = parse_run_request(Worker(0, tmp_path, 0).run_request("print('left behind')"))
        left = jobs.start("left", NodeTask(node))
        assert left.status(wait=30)["_tag"] == "storing"
        jobs.start("early", NodeTask(node))
        assert jobs.find("left") is left
        monkeypatch.setattr("pokus.worker.jobs._KEPT", 0)
        jobs.start("late", NodeTask(node))
        assert jobs.find("left") is None
        assert not (tmp_path / "left").exists()
        jobs.stop()
    finally:
        zygote.stop()


def _manifest(timeout: object) -> dict[str, object]:
    limits = {"timeout": timeout, "memory": 1, "datasetSize": 1}
    code = {"revision": 1, "hash": "0" * 64}
    return {"code": code, "limits": limits, "datasets": [], "params": [], "lib": []}


@pytest.mark.parametrize(
    ("duration", "seconds"),
    [({"_tag": "Millis", "value": 1_500}, 1.5), ({"_tag": "Nanos", "value": "2500000000"}, 2.5)],
)
def test_both_forms_of_a_duration_are_read(duration: object, seconds: float) -> None:
    assert parse_manifest(_manifest(duration)).limits.timeout == seconds


@pytest.mark.parametrize(
    "duration", [{"_tag": "Infinity"}, {"_tag": "Millis", "value": 0}, 300_000, None]
)
def test_a_run_always_has_a_timeout(duration: object) -> None:
    with pytest.raises(RequestInvalid, match="the timeout is not a duration above 0"):
        parse_manifest(_manifest(duration))


def test_a_location_is_a_url_or_an_absolute_path() -> None:
    assert parse_location("/a/b", "it") == FileLocation(Path("/a/b"))
    presigned = parse_location("https://store.example/a?sig=canary", "it")
    assert isinstance(presigned, HttpLocation)
    assert "canary" not in repr(presigned)
    for text in ("a/b", "file:///a", "https:///a", "http://a/b c", "http://[a", ""):
        with pytest.raises(RequestInvalid):
            parse_location(text, "it")
