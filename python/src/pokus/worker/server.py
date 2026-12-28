"""``pokus-worker``: the HTTP service in front of the jobs.

It runs whatever Python it is sent, so it listens on loopback, refuses what a web page in the
owner's browser could send there, and needs a token to listen anywhere else.
"""

import argparse
import hmac
import ipaddress
import json
import os
import signal
import socket
import sys
import tempfile
import threading
import traceback
import uuid
from collections.abc import Sequence
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

from pokus.worker.contract import (
    Json,
    RequestInvalid,
    parse_projection_request,
    parse_run_request,
    parse_targets,
)
from pokus.worker.jobs import Job, Jobs, NodeTask, ProjectionTask
from pokus.worker.processes import hide_from_same_user
from pokus.worker.transfer import TransferFailed, parse_location
from pokus.worker.zygote import Zygote

DEFAULT_PORT = 4747
TOKEN_VARIABLE = "POKUS_WORKER_TOKEN"
_BODY_MAX = 64 * 1024 * 1024
_WAIT_MAX = 60


class _Refused(Exception):
    def __init__(self, status: HTTPStatus, reason: str) -> None:
        super().__init__(reason)
        self.status = status


def _is_loopback(host: str) -> bool:
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return host == "localhost"


class WorkerServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, host: str, port: int, jobs: Jobs, token: str | None) -> None:
        self.address_family = socket.AF_INET6 if ":" in host else socket.AF_INET
        self.jobs = jobs
        self.token = token
        self.loopback = _is_loopback(host)
        super().__init__((host, port), _Handler)

    def handle_error(self, request: Any, client_address: Any) -> None:
        # Mostly a caller that hung up, which is how it gives up waiting.
        if not isinstance(sys.exception(), ConnectionError):
            super().handle_error(request, client_address)


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    @property
    def _service(self) -> WorkerServer:
        assert isinstance(self.server, WorkerServer)
        return self.server

    def do_GET(self) -> None:
        self._answer()

    def do_POST(self) -> None:
        self._answer()

    def do_DELETE(self) -> None:
        self._answer()

    def log_message(self, format: str, *args: Any) -> None:
        """Logs nothing per request. A request's URLs are credentials, and jobs log themselves."""

    def _answer(self) -> None:
        try:
            self._admit()
            url = urlsplit(self.path)
            self._route([part for part in url.path.split("/") if part], parse_qs(url.query))
        except _Refused as error:
            self._error(error.status, str(error))
        except RequestInvalid as error:
            self._error(HTTPStatus.BAD_REQUEST, str(error))
        except TransferFailed as error:
            self._error(HTTPStatus.BAD_GATEWAY, str(error))
        except ConnectionError:
            raise
        except Exception as error:
            # The stack says where; the error's text could hold what it was given.
            traceback.print_tb(error.__traceback__)
            print(f"{self.command} failed: {type(error).__name__}", file=sys.stderr)
            self._error(HTTPStatus.INTERNAL_SERVER_ERROR, "the worker service failed")

    def _admit(self) -> None:
        """Refuses a caller that is not the one this service is for."""
        # Browsers send Origin with every cross-site write, and the caller is never a browser.
        if self.headers.get("Origin") is not None:
            raise _Refused(HTTPStatus.FORBIDDEN, "browsers may not use this service")
        # A site can point its own name at this machine, but not change the name a browser sends.
        host = urlsplit(f"//{self.headers.get('Host', '')}").hostname
        if self._service.loopback and (host is None or not _is_loopback(host)):
            raise _Refused(HTTPStatus.FORBIDDEN, "this service answers only on this machine")
        if self._service.token is not None and not hmac.compare_digest(
            self.headers.get("Authorization", "").encode(), f"Bearer {self._service.token}".encode()
        ):
            raise _Refused(HTTPStatus.UNAUTHORIZED, "the token is missing or wrong")

    def _route(self, path: Sequence[str], query: Json) -> None:
        jobs = self._service.jobs
        match self.command, path:
            case "GET", ["health"]:
                self._json(HTTPStatus.OK, {"status": "ok"})
            case "POST", ["runs"]:
                run = parse_run_request(self._body())
                self._started(jobs.start(run.id, NodeTask(run)))
            case "POST", ["projections"]:
                projection = ProjectionTask(parse_projection_request(self._body()))
                self._started(jobs.start(f"j_{uuid.uuid4().hex}", projection))
            case "GET", ["jobs", id]:
                wait = min(self._number(query, "wait"), _WAIT_MAX)
                self._json(HTTPStatus.OK, self._job(id).status(wait))
            case "GET", ["jobs", id, "log"]:
                self._stream_log(self._job(id), self._number(query, "from"))
            case "POST", ["jobs", id, "targets"]:
                targets = {
                    hash: parse_location(target, f"artifact {hash}")
                    for hash, target in parse_targets(self._body()).items()
                }
                self._json(HTTPStatus.OK, self._job(id).store(targets))
            case "DELETE", ["jobs", id]:
                jobs.remove(id)
                self._send(HTTPStatus.NO_CONTENT, b"")
            case _:
                raise _Refused(HTTPStatus.NOT_FOUND, "there is no such endpoint")

    def _job(self, id: str) -> Job:
        job = self._service.jobs.find(id)
        if job is None:
            raise _Refused(HTTPStatus.NOT_FOUND, "there is no such job")
        return job

    def _number(self, query: Json, name: str) -> int:
        [text] = query.get(name, ["0"])[:1]
        if not text.isdecimal():
            raise RequestInvalid(f"`{name}` must be a whole number")
        return int(text)

    def _body(self) -> Any:
        # A page can send a form or plain text without asking, but not JSON.
        if self.headers.get_content_type() != "application/json":
            raise _Refused(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, "the body must be application/json")
        length = self.headers.get("Content-Length", "")
        if not length.isdecimal():
            raise _Refused(HTTPStatus.LENGTH_REQUIRED, "the body must have a Content-Length")
        if int(length) > _BODY_MAX:
            raise _Refused(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, "the body is over 64 MiB")
        try:
            return json.loads(self.rfile.read(int(length)))
        except ValueError:
            raise RequestInvalid("the body is not JSON") from None

    def _started(self, job: Job) -> None:
        self._json(HTTPStatus.ACCEPTED, {"id": job.id})

    def _error(self, status: HTTPStatus, reason: str) -> None:
        # What is left of the body was not read, so the connection cannot carry another request.
        self.close_connection = True
        self._json(status, {"error": reason})

    def _json(self, status: HTTPStatus, value: Json) -> None:
        self._send(status, json.dumps(value).encode(), "application/json")

    def _send(self, status: HTTPStatus, body: bytes, content_type: str | None = None) -> None:
        self.send_response(status)
        if content_type is not None:
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def _stream_log(self, job: Job, offset: int) -> None:
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        while output := job.read_log(offset):
            offset += len(output)
            self.wfile.write(b"%x\r\n%b\r\n" % (len(output), output))
        self.wfile.write(b"0\r\n\r\n")


def main() -> None:
    parser = argparse.ArgumentParser(
        prog="pokus-worker", description="Runs node scripts, one per process, and reports on them."
    )
    parser.add_argument("--host", default="127.0.0.1", help="default: %(default)s")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="0 picks a free port")
    parser.add_argument(
        "--work-dir",
        type=Path,
        # Not /tmp, which is often held in memory, where datasets would crowd out the runs.
        default=Path("/var/tmp"),
        help="where runs keep their files while they last (default: %(default)s)",
    )
    options = parser.parse_args()
    token = os.environ.get(TOKEN_VARIABLE) or None
    if token is None and not _is_loopback(options.host):
        parser.error(f"set {TOKEN_VARIABLE} to listen on anything but loopback")
    hide_from_same_user()

    zygote = Zygote()
    with tempfile.TemporaryDirectory(prefix="pokus-worker-", dir=options.work_dir) as root:
        jobs = Jobs(Path(root), zygote)
        with WorkerServer(options.host, options.port, jobs, token) as server:
            stop = threading.Event()
            for ending in (signal.SIGINT, signal.SIGTERM):
                signal.signal(ending, lambda *_: stop.set())
            try:
                zygote.start()
                threading.Thread(target=server.serve_forever, daemon=True).start()
                host = f"[{options.host}]" if ":" in options.host else options.host
                print(f"pokus-worker listens on http://{host}:{server.server_port}", flush=True)
                stop.wait()
                server.shutdown()
            finally:
                jobs.stop()
                zygote.stop()


if __name__ == "__main__":
    main()
