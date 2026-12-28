"""Helper library for pokus nodes, imported as ``pk``.

A node's script reads its inputs with ``read``, ``param`` and ``rng``, and returns datasets with
``write`` or one chart with ``chart``.
"""

from collections.abc import Iterable, Mapping
from typing import Any

import numpy as np
import polars as pl

from pokus._charts import ChartDataset, ChartOption, Column
from pokus._errors import NodeError
from pokus._params import CategoricalWeights, DateRange
from pokus._run import WORKSPACE_SEED, current

__all__ = [
    "CategoricalWeights",
    "ChartDataset",
    "ChartOption",
    "Column",
    "DateRange",
    "NodeError",
    "chart",
    "param",
    "read",
    "rng",
    "write",
]


def read(dataset: str) -> Any:
    """A declared input: a ``polars.DataFrame``, or its columns (``ChartDataset``) in a chart.

    The type is ``Any`` because only the node's kind decides between the two.
    """
    return current().read(dataset)


def param(name: str) -> Any:
    """A param's value, by the param's type.

    Numbers, booleans and text come as themselves, and a date as its ISO text. A date range is a
    ``DateRange``, a distribution a frozen ``scipy.stats`` one, and categorical weights are
    ``CategoricalWeights``.
    """
    return current().param(name)


def rng(param: str = WORKSPACE_SEED) -> np.random.Generator:
    """This node's random generator, from the workspace seed or another seed param.

    The same seed gives a node the same numbers in every run, even after the node is renamed,
    and gives every other node different ones. Within a run, each call continues the same
    generator.
    """
    return current().rng(param)


def write(df: pl.DataFrame | pl.LazyFrame, name: str) -> None:
    """Writes a dataset. A run may write several, each once."""
    current().write(df, name)


def chart(option: ChartOption, *, data: Mapping[str, Iterable[str]]) -> None:
    """Returns the chart: its ECharts option, and the columns it shows of each input.

    The option refers to those columns by name and never holds rows, so it stays under 256 KiB.
    """
    current().chart(option, data)
