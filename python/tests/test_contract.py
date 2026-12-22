"""The golden files in ``python/contract``, which ``packages/domain`` decodes with its own schemas.

Each case is a manifest, the script it names, and the report the worker gives for them. They are
real runs in a chain: the later ones read the ``orders`` that the first one writes. After a change
that moves them on purpose, such as an upgrade of polars, rewrite them with
``uv run pytest --update-contract`` and review the difference.
"""

import json
from pathlib import Path
from typing import Any

import pytest
from worker_client import NODE_KEY, Worker, run_id, sha256

CONTRACT = Path(__file__).parent.parent / "contract"
KINDS = {
    "succeeded-datasets": "generator",
    "succeeded-chart": "chart",
    "failed": "transform",
    "limit-exceeded": "transform",
}


def _read(path: Path) -> Any:
    return json.loads(path.read_text())


def _check(path: Path, value: Any, update: bool) -> None:
    if update:
        path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n")
    assert value == _read(path)


def _lib(case: Path) -> dict[str, str]:
    root = case / "lib"
    return {
        ".".join(file.relative_to(root).with_suffix("").parts): file.read_text()
        for file in sorted(root.rglob("*.py"))
    }


def test_the_worker_gives_the_golden_reports(worker: Worker, pytestconfig: pytest.Config) -> None:
    update = pytestconfig.getoption("--update-contract")
    orders = ""
    for name, kind in KINDS.items():
        case = CONTRACT / name
        source, lib = (case / "node.py").read_text(), _lib(case)
        manifest = _read(case / "manifest.json")
        if update:
            manifest["code"]["hash"] = sha256(source)
            manifest["lib"] = [[path, sha256(module)] for path, module in lib.items()]
            manifest["datasets"] = [["orders", orders]] if orders else []
        _check(case / "manifest.json", manifest, update)

        request = {
            "id": run_id(name),
            "node": {"key": NODE_KEY, "name": "node", "kind": kind},
            "manifest": manifest,
            "source": source,
            "lib": lib,
            "inputs": {dataset: str(worker.store / hash) for dataset, hash in manifest["datasets"]},
        }
        done = worker.finish(worker.start(request))
        _check(case / "report.json", done.result, update)
        if name == "succeeded-datasets":
            orders = done.written["orders"]["hash"]
            _check(
                CONTRACT / "preview.json",
                json.loads(done.content(done.written["orders"]["preview"])),
                update,
            )

    for name in ("projected", "column-missing"):
        case = CONTRACT / "projections" / name
        key = _read(case / "key.json")
        if update:
            key["hash"] = orders
        _check(case / "key.json", key, update)
        request = {"key": key, "source": str(worker.store / orders)}
        done = worker.finish(worker.start(request, "/projections"))
        _check(case / "projection.json", done.result, update)
