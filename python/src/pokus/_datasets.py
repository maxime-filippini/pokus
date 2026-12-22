"""Writing a dataset: its Parquet file, and the preview the app shows of it."""

import json
import math
import resource
from collections.abc import Generator
from contextlib import contextmanager
from datetime import date, datetime, time
from pathlib import Path
from typing import Any

import polars as pl

from pokus._errors import NodeError
from pokus._text import COLUMN_NAME_MAX, cut, utf16_length

# `PreviewTable` in packages/contracts/src/views.ts sets these.
PREVIEW_ROWS = 200
_PREVIEW_COLUMNS = 1_000
_PREVIEW_TEXT = 1_000
_PREVIEW_TYPE = 64

_EXACT_INTEGER = 2**53 - 1


class DatasetTooLarge(NodeError):
    """A dataset passed the size its run allows, which ends the run."""


@contextmanager
def _file_size_limit(size: int) -> Generator[None]:
    """Makes any write past ``size`` fail, so an oversized file never fills the disk."""
    soft, hard = resource.getrlimit(resource.RLIMIT_FSIZE)
    resource.setrlimit(resource.RLIMIT_FSIZE, (size, hard))
    try:
        yield
    finally:
        resource.setrlimit(resource.RLIMIT_FSIZE, (soft, hard))


def check_columns(name: str, frame: pl.DataFrame) -> None:
    for column in frame.columns:
        if not 1 <= utf16_length(column) <= COLUMN_NAME_MAX:
            raise NodeError(
                f"dataset `{name}` has a column whose name is empty "
                f"or over {COLUMN_NAME_MAX} characters"
            )


def write_parquet(name: str, frame: pl.DataFrame, path: Path, size_limit: int) -> None:
    too_large = DatasetTooLarge(f"dataset `{name}` is over the limit of {size_limit:,} bytes")
    try:
        # One byte over, so a file stopped by the operating system is seen to be too large.
        with _file_size_limit(size_limit + 1):
            frame.write_parquet(path)
    except Exception:
        if path.exists() and path.stat().st_size > size_limit:
            raise too_large from None
        raise
    if path.stat().st_size > size_limit:
        raise too_large


def _cell(value: Any) -> str | int | float | bool | None:
    match value:
        case None | bool():
            return value
        case int():
            return value if abs(value) <= _EXACT_INTEGER else str(value)
        case float():
            return value if math.isfinite(value) else str(value)
        case datetime() | date() | time():
            return value.isoformat()
    return cut(str(value), _PREVIEW_TEXT)


def preview_json(frame: pl.DataFrame) -> bytes:
    """The first rows and the schema, as the JSON of the API's ``PreviewTable``.

    What JSON or JavaScript cannot hold exactly, such as large integers, is given as text.
    """
    shown = frame.select(frame.columns[:_PREVIEW_COLUMNS]).head(PREVIEW_ROWS)
    table = {
        "columns": [
            {"name": name, "type": cut(str(dtype), _PREVIEW_TYPE)}
            for name, dtype in shown.schema.items()
        ],
        "rows": [[_cell(value) for value in row] for row in shown.iter_rows()],
    }
    return json.dumps(table, ensure_ascii=False, separators=(",", ":")).encode()
