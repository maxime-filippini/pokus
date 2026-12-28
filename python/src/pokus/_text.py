"""The rules the domain sets for names and texts, shared by ``pk`` and the worker service.

They mirror ``packages/domain/src/workspace/names.ts`` and ``runs.ts``, which own them.
"""

import re
from keyword import iskeyword

_SNAKE_CASE = re.compile(r"[a-z][a-z0-9_]{0,63}")
_GENERATED_KEY = re.compile(r"[a-z]_[0-9a-hjkmnp-tv-z]{26}")
_CONTENT_HASH = re.compile(r"[0-9a-f]{64}")

COLUMN_NAME_MAX = 255
LIB_PATH_MAX = 255


def is_name(text: str) -> bool:
    """Whether a dataset, param or node may have this name."""
    return _SNAKE_CASE.fullmatch(text) is not None


def is_lib_path(text: str) -> bool:
    """Whether a lib module may have this path, such as ``stats.distributions``."""
    return len(text) <= LIB_PATH_MAX and all(
        is_name(segment) and not iskeyword(segment) for segment in text.split(".")
    )


def is_key(text: str, prefix: str) -> bool:
    """Whether this is a generated key, such as a node's (``n``) or a run's (``r``)."""
    return _GENERATED_KEY.fullmatch(text) is not None and text.startswith(prefix)


def is_content_hash(text: str) -> bool:
    return _CONTENT_HASH.fullmatch(text) is not None


def utf16_length(text: str) -> int:
    """The length JavaScript gives this text, which the domain's length limits count in."""
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def cut(text: str, limit: int) -> str:
    """The start of a text, at most ``limit`` UTF-16 units and never half a character."""
    return text.encode("utf-16-le", "replace")[: 2 * limit].decode("utf-16-le", "ignore")
