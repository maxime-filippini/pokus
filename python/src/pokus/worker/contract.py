"""The JSON the service exchanges with its caller, parsed once as it arrives.

A manifest, a payload key, a report and a projection are the JSON forms (``Schema.toCodecJson``)
of ``RunManifest``, ``PayloadKey``, ``RunReport`` and ``Projection`` in ``packages/domain``, whose
maps are lists of pairs and whose sets are lists. ``python/tests/fixtures/contract`` holds examples
that both sides are tested against.
"""

import hashlib
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

from pokus._run import NodeKind, ReadKind
from pokus._text import cut, is_content_hash, is_key, is_lib_path, is_name

type Json = Mapping[str, Any]
type RunLimit = Literal["timeout", "memory", "dataset_size"]

_MESSAGE_MAX = 2_000


class RequestInvalid(Exception):
    """The caller sent something the contract does not allow. The message never quotes a URL."""


@dataclass(frozen=True)
class Limits:
    timeout: float
    """Seconds."""
    memory: int
    """Bytes, for the script and every process it starts together."""


@dataclass(frozen=True)
class Manifest:
    """What a run may read, by name, from its ``RunManifest``."""

    code_hash: str
    limits: Limits
    dataset_size: int
    datasets: Mapping[str, str]
    params: Mapping[str, Any]
    lib: Mapping[str, str]


@dataclass(frozen=True)
class RunRequest:
    id: str
    node_key: str
    node_name: str
    kind: NodeKind
    manifest: Manifest
    source: str = field(repr=False)
    lib: Mapping[str, str] = field(repr=False)
    """The source of every lib module in the manifest, by path."""
    inputs: Mapping[str, str] = field(repr=False)
    """Where to fetch every dataset in the manifest: often a presigned URL, so a secret."""


@dataclass(frozen=True)
class ProjectionRequest:
    dataset: str
    hash: str
    columns: Sequence[str]
    source: str = field(repr=False)


def _object(value: Any, what: str) -> Json:
    if not isinstance(value, dict):
        raise RequestInvalid(f"{what} must be an object")
    return value


def _get(value: Json, key: str, what: str) -> Any:
    if key not in value:
        raise RequestInvalid(f"{what} has no `{key}`")
    return value[key]


def _text(value: Any, what: str, allowed: Callable[[str], bool] = lambda _: True) -> str:
    if not isinstance(value, str) or not allowed(value):
        raise RequestInvalid(f"{what} is not valid")
    return value


def _positive_int(value: Any, what: str) -> int:
    if type(value) is not int or value <= 0:
        raise RequestInvalid(f"{what} must be a whole number above 0")
    return value


def _texts(value: Any, what: str) -> Mapping[str, str]:
    return {key: _text(text, f"{what} `{key}`") for key, text in _object(value, what).items()}


def _entries(value: Any, what: str, allowed: Callable[[str], bool]) -> Mapping[str, Any]:
    """A ``ReadonlyMap``, which the domain encodes as a list of ``[key, value]`` pairs."""
    if not isinstance(value, list) or not all(isinstance(e, list) and len(e) == 2 for e in value):
        raise RequestInvalid(f"{what} must be a list of pairs")
    return {_text(key, f"a name in {what}", allowed): item for key, item in value}


def _hashes(value: Any, what: str, allowed: Callable[[str], bool]) -> Mapping[str, str]:
    return {
        name: _text(item, f"the hash of `{name}`", is_content_hash)
        for name, item in _entries(value, what, allowed).items()
    }


def _seconds(value: Any) -> float:
    """An Effect ``Duration``, which it encodes in milliseconds or nanoseconds."""
    match value:
        case {"_tag": "Millis", "value": int(millis)} if millis > 0:
            return millis / 1_000
        case {"_tag": "Nanos", "value": str(nanos)} if nanos.isdecimal() and int(nanos) > 0:
            return int(nanos) / 1_000_000_000
    raise RequestInvalid("the timeout is not a duration above 0")


def parse_manifest(value: Any) -> Manifest:
    manifest = _object(value, "the manifest")
    code = _object(_get(manifest, "code", "the manifest"), "code")
    limits = _object(_get(manifest, "limits", "the manifest"), "limits")
    return Manifest(
        code_hash=_text(_get(code, "hash", "code"), "the code hash", is_content_hash),
        limits=Limits(
            timeout=_seconds(_get(limits, "timeout", "limits")),
            memory=_positive_int(_get(limits, "memory", "limits"), "the memory limit"),
        ),
        dataset_size=_positive_int(_get(limits, "datasetSize", "limits"), "the dataset size limit"),
        datasets=_hashes(_get(manifest, "datasets", "the manifest"), "datasets", is_name),
        params=_entries(_get(manifest, "params", "the manifest"), "params", is_name),
        lib=_hashes(_get(manifest, "lib", "the manifest"), "lib", is_lib_path),
    )


def _kind(value: Any) -> NodeKind:
    match value:
        case "generator" | "transform" | "chart":
            return value
    raise RequestInvalid("the node's kind is not valid")


def _sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", "surrogatepass")).hexdigest()


def _same_names(given: Mapping[str, str], expected: Mapping[str, str], what: str) -> None:
    if given.keys() != expected.keys():
        raise RequestInvalid(f"{what} must name exactly what the manifest does")


def parse_run_request(value: Any) -> RunRequest:
    body = _object(value, "the request")
    node = _object(_get(body, "node", "the request"), "node")
    manifest = parse_manifest(_get(body, "manifest", "the request"))
    source = _text(_get(body, "source", "the request"), "the source")
    lib = _texts(_get(body, "lib", "the request"), "lib")
    inputs = _texts(_get(body, "inputs", "the request"), "inputs")
    _same_names(lib, manifest.lib, "lib")
    _same_names(inputs, manifest.datasets, "inputs")
    if _sha256(source) != manifest.code_hash:
        raise RequestInvalid("the source is not the code the manifest names")
    for path, module in lib.items():
        if _sha256(module) != manifest.lib[path]:
            raise RequestInvalid(f"lib module `{path}` is not the one the manifest names")
    return RunRequest(
        id=_text(_get(body, "id", "the request"), "the run id", lambda key: is_key(key, "r")),
        node_key=_text(_get(node, "key", "node"), "the node's key", lambda key: is_key(key, "n")),
        node_name=_text(_get(node, "name", "node"), "the node's name", is_name),
        kind=_kind(_get(node, "kind", "node")),
        manifest=manifest,
        source=source,
        lib=lib,
        inputs=inputs,
    )


def parse_projection_request(value: Any) -> ProjectionRequest:
    body = _object(value, "the request")
    key = _object(_get(body, "key", "the request"), "key")
    columns = _get(key, "columns", "key")
    if not isinstance(columns, list) or not columns:
        raise RequestInvalid("columns must be a list with at least one column")
    return ProjectionRequest(
        dataset=_text(_get(key, "dataset", "key"), "the dataset", is_name),
        hash=_text(_get(key, "hash", "key"), "the hash", is_content_hash),
        columns=[_text(column, "a column", lambda text: text != "") for column in columns],
        source=_text(_get(body, "source", "the request"), "the source"),
    )


def parse_targets(value: Any) -> Mapping[str, str]:
    return _texts(
        _get(_object(value, "the request"), "targets", "the request"),
        "targets",
    )


@dataclass
class Reads:
    """What a run has read so far, as it announced it."""

    datasets: set[str] = field(default_factory=set)
    params: set[str] = field(default_factory=set)
    lib: set[str] = field(default_factory=set)

    def add(self, kind: ReadKind, name: str) -> None:
        """Records a read, unless nothing could have that name, which no report may hold."""
        if is_lib_path(name) if kind == "lib" else is_name(name):
            getattr(self, kind).add(name)

    def report(self) -> Json:
        return {
            "datasets": sorted(self.datasets),
            "params": sorted(self.params),
            "lib": sorted(self.lib),
        }


def succeeded(reads: Reads, output: Json, log: Json) -> Json:
    return {"_tag": "succeeded", "reads": reads.report(), "output": output, "log": log}


def failed(reads: Reads, message: str, log: Json) -> Json:
    text = cut(message, _MESSAGE_MAX) or "the script failed without a message"
    return {"_tag": "failed", "reads": reads.report(), "message": text, "log": log}


def limit_exceeded(reads: Reads, limit: RunLimit, log: Json) -> Json:
    return {"_tag": "limit_exceeded", "reads": reads.report(), "limit": limit, "log": log}
