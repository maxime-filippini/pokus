"""What a chart node reads and returns: columns by reference, and one ECharts option."""

import json
from collections.abc import Iterable, Mapping
from datetime import date
from typing import Any

import numpy as np
import polars as pl

from pokus._errors import NodeError

type ChartOption = Mapping[str, Any]
"""An ECharts option. The typed option SDK replaces this alias and ``option_json``'s checks."""

OPTION_MAX_SIZE = 256 * 1024
"""``chartOptionMaxSize`` in ``runs.ts``."""


class Column(str):
    """A dataset's column, usable in an option or in ``data`` wherever its name is."""

    __slots__ = ("dataset", "dtype")

    dataset: str
    dtype: pl.DataType

    def __new__(cls, name: str, dataset: str, dtype: pl.DataType) -> Column:
        column = super().__new__(cls, name)
        column.dataset = dataset
        column.dtype = dtype
        return column


class ChartDataset:
    """What ``pk.read`` gives a chart: a dataset's columns, never its rows.

    The rows reach the browser by reference, so a chart shows new data without rerunning.
    """

    def __init__(self, name: str, schema: Mapping[str, pl.DataType]) -> None:
        self.name = name
        self.schema = pl.Schema(schema)

    @property
    def columns(self) -> list[Column]:
        return [Column(name, self.name, dtype) for name, dtype in self.schema.items()]

    def __getitem__(self, column: str) -> Column:
        if column not in self.schema:
            raise NodeError(missing_columns(self.name, [column], self.schema))
        return Column(column, self.name, self.schema[column])

    def __getattr__(self, attribute: str) -> Any:
        raise AttributeError(
            f"a chart reads the columns of `{self.name}`, not its rows, so it has no "
            f"`{attribute}`: prepare the data in a transform, then name the columns to show in "
            f'`pk.chart(option, data={{"{self.name}": [...]}})`'
        )


def missing_columns(dataset: str, missing: Iterable[str], schema: Iterable[str]) -> str:
    named = ", ".join(f"`{column}`" for column in missing)
    return f"dataset `{dataset}` has no column {named}; it has {', '.join(schema) or 'none'}"


def _plain(value: Any) -> Any:
    """The JSON value of the scalars that reach an option from numpy and param values."""
    match value:
        case np.generic():
            return value.item()
        case date():
            return value.isoformat()
    raise TypeError(f"a {type(value).__name__} is not JSON")


def option_json(option: ChartOption) -> bytes:
    """An option as the browser receives it, once it is known to be one."""
    if not isinstance(option, Mapping):
        raise NodeError(f"an ECharts option is a dict, not a {type(option).__name__}")
    try:
        encoded = json.dumps(
            option, default=_plain, ensure_ascii=False, allow_nan=False, separators=(",", ":")
        ).encode()
    except (TypeError, ValueError) as error:
        where = "".join(f", {note}" for note in getattr(error, "__notes__", []))
        raise NodeError(f"the chart option is not valid JSON: {error}{where}") from None
    if len(encoded) > OPTION_MAX_SIZE:
        raise NodeError(
            "the option is over 256 KiB, so it carries data: "
            "put the data in a dataset and show it by reference"
        )
    return encoded
