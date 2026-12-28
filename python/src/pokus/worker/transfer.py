"""Fetching and storing artifacts, at an HTTP(S) URL or a local path.

A presigned URL is a credential. It stays in this process, and no error here repeats one.
"""

import hashlib
import http.client
import os
import shutil
import urllib.error
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import BinaryIO, Protocol
from urllib.parse import urlsplit

from pokus.worker.contract import RequestInvalid

_CHUNK = 1024 * 1024
_SOCKET_TIMEOUT = 30


class TransferFailed(Exception):
    """An artifact could not be fetched or stored. The message is safe to show and log."""


class Cancelled(Exception):
    """The job was cancelled while it was fetching."""


class Location(Protocol):
    """Somewhere one artifact can be read from or written to."""

    def open(self) -> BinaryIO: ...

    def put(self, content: BinaryIO, size: int) -> None: ...


@dataclass(frozen=True)
class HttpLocation:
    url: str = field(repr=False)

    def open(self) -> BinaryIO:
        return self._send(urllib.request.Request(self.url))

    def put(self, content: BinaryIO, size: int) -> None:
        headers = {"Content-Length": str(size), "Content-Type": "application/octet-stream"}
        self._send(
            urllib.request.Request(self.url, data=content, headers=headers, method="PUT")
        ).close()

    def _send(self, request: urllib.request.Request) -> BinaryIO:
        try:
            return urllib.request.urlopen(request, timeout=_SOCKET_TIMEOUT)
        except urllib.error.HTTPError as error:
            error.close()
            raise TransferFailed(f"HTTP {error.code}") from None


@dataclass(frozen=True)
class FileLocation:
    path: Path

    def open(self) -> BinaryIO:
        return self.path.open("rb")

    def put(self, content: BinaryIO, size: int) -> None:
        partial = self.path.with_name(f"{self.path.name}.{os.getpid()}.partial")
        with partial.open("wb") as file:
            shutil.copyfileobj(content, file, _CHUNK)
        partial.replace(self.path)


def parse_location(text: str, what: str) -> Location:
    if text.startswith("/"):
        return FileLocation(Path(text))
    try:
        parts = urlsplit(text)
        valid = parts.scheme in ("http", "https") and parts.hostname is not None
    except ValueError:
        valid = False
    if not valid or not text.isascii() or not text.isprintable() or " " in text:
        raise RequestInvalid(f"the location of {what} is not an http(s) URL or an absolute path")
    return HttpLocation(text)


def _reason(error: Exception) -> str:
    """What went wrong, by kind: the text of a network error can hold the URL."""
    cause = error.reason if isinstance(error, urllib.error.URLError) else error
    return type(cause).__name__ if isinstance(cause, Exception) else "the connection failed"


def fetch(
    source: Location, destination: Path, expected: str, what: str, cancelled: Callable[[], bool]
) -> None:
    """Downloads an artifact, and refuses it unless its content has the expected hash."""
    digest = hashlib.sha256()
    try:
        with source.open() as content, destination.open("wb") as file:
            while chunk := content.read(_CHUNK):
                if cancelled():
                    raise Cancelled
                digest.update(chunk)
                file.write(chunk)
    except TransferFailed as error:
        raise TransferFailed(f"could not fetch {what}: {error}") from None
    except (OSError, http.client.HTTPException) as error:
        raise TransferFailed(f"could not fetch {what}: {_reason(error)}") from None
    if digest.hexdigest() != expected:
        raise TransferFailed(f"could not fetch {what}: its content does not have the expected hash")


def put(artifact: Path, target: Location, what: str) -> None:
    try:
        with artifact.open("rb") as content:
            target.put(content, artifact.stat().st_size)
    except TransferFailed as error:
        raise TransferFailed(f"could not store {what}: {error}") from None
    except (OSError, http.client.HTTPException) as error:
        raise TransferFailed(f"could not store {what}: {_reason(error)}") from None
