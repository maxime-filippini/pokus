"""One node run, as its script sees it through ``pk``."""

import hashlib
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

import numpy as np
import polars as pl

from pokus._charts import ChartDataset, ChartOption, missing_columns, option_json
from pokus._datasets import DatasetTooLarge, check_columns, preview_json, write_parquet
from pokus._errors import NodeError
from pokus._params import param_value
from pokus._text import is_name

type NodeKind = Literal["generator", "transform", "chart"]
type ReadKind = Literal["datasets", "params", "lib"]

WORKSPACE_SEED = "seed"
_SEED_MAX = 2**32 - 1


def dataset_file(out: Path, name: str) -> Path:
    return out / f"{name}.parquet"


def preview_file(out: Path, name: str) -> Path:
    return out / f"{name}.preview.json"


def option_file(out: Path) -> Path:
    return out / "option.json"


@dataclass(kw_only=True)
class NodeRun:
    """What a run was given, and what its script has done so far."""

    kind: NodeKind
    node_key: str
    inputs: Mapping[str, Path]
    """The Parquet file of each declared input."""
    params: Mapping[str, Any]
    dataset_size: int
    out: Path
    announce: Callable[[ReadKind, str], None]
    """Reports a read outside this process, before it happens."""
    rows: dict[str, int] = field(default_factory=dict)
    """The rows of each dataset written so far."""
    shown: dict[str, list[str]] | None = None
    """The columns of each dataset the chart shows, once there is a chart."""
    dataset_too_large: bool = False
    _rngs: dict[str, np.random.Generator] = field(default_factory=dict)

    def read(self, dataset: str) -> pl.DataFrame | ChartDataset:
        self.announce("datasets", dataset)
        path = self.inputs.get(dataset)
        if path is None:
            raise NodeError(f"read dataset `{dataset}`, which is not a declared input")
        if self.kind == "chart":
            return ChartDataset(dataset, pl.read_parquet_schema(path))
        return pl.read_parquet(path)

    def _param(self, name: str) -> Any:
        self.announce("params", name)
        if name not in self.params:
            raise NodeError(f"read param `{name}`, which does not exist")
        return self.params[name]

    def param(self, name: str) -> Any:
        return param_value(self._param(name))

    def rng(self, param: str) -> np.random.Generator:
        if param not in self._rngs:
            seed = self._param(param)
            if type(seed) is not int or not 0 <= seed <= _SEED_MAX:
                raise NodeError(f"param `{param}` is not a seed")
            node = int.from_bytes(hashlib.sha256(self.node_key.encode()).digest())
            self._rngs[param] = np.random.default_rng([seed, node])
        return self._rngs[param]

    def write(self, frame: pl.DataFrame | pl.LazyFrame, name: str) -> None:
        if self.kind == "chart":
            raise NodeError("a chart writes no datasets: return its option with `pk.chart`")
        if not is_name(name):
            raise NodeError(
                f"{name!r} is not a dataset name: use snake_case, at most 64 characters"
            )
        if name in self.rows:
            raise NodeError(f"dataset `{name}` was already written by this run")
        if isinstance(frame, pl.LazyFrame):
            frame = frame.collect()
        if not isinstance(frame, pl.DataFrame):
            raise NodeError(
                f"dataset `{name}` must be a polars DataFrame, not a {type(frame).__name__}"
            )
        check_columns(name, frame)
        try:
            write_parquet(name, frame, dataset_file(self.out, name), self.dataset_size)
        except DatasetTooLarge:
            # Kept, so a script that catches the error is still stopped by the limit.
            self.dataset_too_large = True
            raise
        preview_file(self.out, name).write_bytes(preview_json(frame))
        self.rows[name] = frame.height

    def chart(self, option: ChartOption, data: Mapping[str, Iterable[str]]) -> None:
        if self.kind != "chart":
            raise NodeError(f"a {self.kind} returns no chart: write a dataset with `pk.write`")
        if self.shown is not None:
            raise NodeError("a chart returns one option, and this one already did")
        if not data:
            raise NodeError(
                'a chart names the columns it shows: `pk.chart(option, data={"dataset": [...]})`'
            )
        shown = {
            dataset: self._shown_columns(dataset, columns) for dataset, columns in data.items()
        }
        option_file(self.out).write_bytes(option_json(option))
        self.shown = shown

    def _shown_columns(self, dataset: str, columns: Iterable[str]) -> list[str]:
        path = self.inputs.get(dataset)
        if path is None:
            raise NodeError(f"the chart shows dataset `{dataset}`, which is not a declared input")
        if isinstance(columns, str):
            raise NodeError(f"the columns of `{dataset}` are a list, such as [{columns!r}]")
        named = list(dict.fromkeys(str(column) for column in columns))
        if not named:
            raise NodeError(f"the chart shows dataset `{dataset}` but none of its columns")
        schema = pl.read_parquet_schema(path)
        missing = [column for column in named if column not in schema]
        if missing:
            raise NodeError(missing_columns(dataset, missing, schema))
        return named

    def unfinished(self) -> str | None:
        """Why the run cannot succeed now that its script has ended, if it cannot."""
        if self.kind == "chart":
            return (
                None
                if self.shown is not None
                else "the script returned no chart: end it with `pk.chart(option, data=...)`"
            )
        return None if self.rows else 'the script wrote no dataset: call `pk.write(df, "name")`'


# A script is one run in a process of its own, so `pk`'s functions can find that run here
# without every script passing it around.
_current: NodeRun | None = None


def activate(run: NodeRun | None) -> None:
    """Makes ``pk`` act on this run. Only what starts a script calls it."""
    global _current
    _current = run


def current() -> NodeRun:
    if _current is None:
        raise NodeError("pk works only in the main process of a node run")
    return _current
