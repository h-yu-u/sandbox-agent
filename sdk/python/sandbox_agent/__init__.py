"""Python SDK for sandbox-agent.

    from sandbox_agent import SandboxClient

    client = SandboxClient()            # $SANDBOX_API_URL, $SANDBOX_API_KEY
    with client.create() as sb:         # deleted on exit
        print(sb.commands.run("python3 --version").stdout)
        sb.files.write("app.py", "print('hi')")
        sb.browser.goto("localhost:3000")
        print(sb.browser.snapshot())
"""

from __future__ import annotations

import json
import os
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Iterator, Optional
from urllib.parse import urlencode, urlsplit, urlunsplit, parse_qsl

import httpx

__all__ = [
    "SandboxClient",
    "Sandbox",
    "SandboxError",
    "RunResult",
    "Process",
    "Terminal",
]
__version__ = "0.1.0"


class SandboxError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(f"sandbox api: {status} {message}")
        self.status = status
        self.message = message


def _check(resp: httpx.Response) -> httpx.Response:
    if resp.is_success:
        return resp
    resp.read()
    msg = resp.text.strip()
    try:
        body = resp.json()
        if isinstance(body, dict) and isinstance(body.get("error"), str):
            msg = body["error"]
    except ValueError:
        pass
    raise SandboxError(resp.status_code, msg)


def _q(**params: Any) -> str:
    out = {}
    for k, v in params.items():
        if v is None or v is False:
            continue
        out[k] = "1" if v is True else str(v)
    return "?" + urlencode(out) if out else ""


class _LocalhostTransport(httpx.HTTPTransport):
    """Resolves *.localhost to 127.0.0.1 (RFC 6761), as browsers do."""

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        host = request.url.host.lower().rstrip(".")
        if host.endswith(".localhost"):
            request.headers["Host"] = request.url.netloc.decode()
            request.extensions["sni_hostname"] = host
            request.url = request.url.copy_with(host="127.0.0.1")
        return super().handle_request(request)


def _ws_connect(url: str, **kwargs: Any) -> Any:
    from websockets.sync.client import connect

    host = (urlsplit(url).hostname or "").lower().rstrip(".")
    if host.endswith(".localhost") or host == "localhost":
        port = urlsplit(url).port or (443 if url.startswith("wss:") else 80)
        import socket

        kwargs["sock"] = socket.create_connection(("127.0.0.1", port), timeout=15)
    return connect(url, open_timeout=15, **kwargs)


def _http_client(timeout: float) -> httpx.Client:
    return httpx.Client(timeout=httpx.Timeout(timeout, connect=10), transport=_LocalhostTransport())


class SandboxClient:
    """Talks to the control plane with an organization API key (sk_...)."""

    def __init__(self, base_url: Optional[str] = None, api_key: Optional[str] = None, timeout: float = 600):
        base_url = base_url or os.environ.get("SANDBOX_API_URL")
        api_key = api_key or os.environ.get("SANDBOX_API_KEY")
        if not base_url or not api_key:
            raise ValueError("SandboxClient needs base_url and api_key (or SANDBOX_API_URL / SANDBOX_API_KEY)")
        self.base_url = base_url.rstrip("/")
        self._key = api_key
        self.http = _http_client(timeout)

    def _request(self, method: str, path: str, body: Any = None) -> Any:
        resp = _check(
            self.http.request(
                method,
                self.base_url + path,
                headers={"Authorization": f"Bearer {self._key}"},
                json=body,
            )
        )
        return resp.json() if resp.content else None

    def create(self, **opts: Any) -> "Sandbox":
        """Options: template, image, runtime, memory_mb, cpus, idle_timeout_s, on_idle, env, metadata."""
        info = self._request("POST", "/v1/sandboxes", {k: v for k, v in opts.items() if v is not None})
        return Sandbox(info, client=self)

    def get(self, sandbox_id: str) -> "Sandbox":
        info = self._request("GET", f"/v1/sandboxes/{sandbox_id}")
        sb = Sandbox(info, client=self)
        sb._refresh_token()
        return sb

    def list(self) -> list[dict]:
        return self._request("GET", "/v1/sandboxes")["sandboxes"]

    def delete(self, sandbox_id: str) -> None:
        self._request("DELETE", f"/v1/sandboxes/{sandbox_id}")

    def close(self) -> None:
        self.http.close()


class Sandbox:
    """A handle to one sandbox. Use as a context manager to delete it on exit."""

    def __init__(self, info: dict, client: Optional[SandboxClient] = None, *, api_url: str = "", token: str = "",
                 http: Optional[httpx.Client] = None):
        self.id: str = info.get("id", "")
        self.info = info
        self._client = client
        self._http = http or (client.http if client else _http_client(600))
        urls = info.get("urls") or {}
        self._api_url = api_url or urls.get("api", "")
        self._token = token or info.get("access_token", "")
        self._urls: dict = urls
        self._expires = _parse_time(info.get("access_token_expires_at"))
        self._lock = threading.Lock()
        self.files = Files(self)
        self.commands = Commands(self)
        self.terminal = Terminals(self)
        self.browser = Browser(self)
        self.ports = Ports(self)

    @classmethod
    def connect(cls, api_url: str, token: str) -> "Sandbox":
        """Connect straight to a sandbox API (sandboxd, the single-host manager or a gateway URL)."""
        return cls({}, api_url=api_url.rstrip("/"), token=token)

    def __enter__(self) -> "Sandbox":
        return self

    def __exit__(self, *exc: Any) -> None:
        if self._client:
            self.kill()

    # ---- auth ----

    def _refresh_token(self) -> None:
        r = self._client._request("POST", f"/v1/sandboxes/{self.id}/access-token", {})
        with self._lock:
            self._token, self._urls, self._api_url = r["access_token"], r["urls"], r["urls"]["api"]
            self._expires = _parse_time(r["expires_at"])

    def _credentials(self) -> tuple[str, str]:
        if self._client and (not self._token or (self._expires and self._expires - time.time() < 120)):
            self._refresh_token()
        with self._lock:
            return self._api_url, self._token

    @property
    def access_token(self) -> str:
        return self._credentials()[1]

    def _request(self, method: str, path: str, *, json_body: Any = None, content: Any = None,
                 stream: bool = False) -> httpx.Response:
        api, tok = self._credentials()
        req = self._http.build_request(method, api + path, headers={"Authorization": f"Bearer {tok}"},
                                       json=json_body, content=content)
        return _check(self._http.send(req, stream=stream))

    def _json(self, method: str, path: str, body: Any = None) -> Any:
        return self._request(method, path, json_body=body).json()

    def _ws_url(self, path: str) -> str:
        api, tok = self._credentials()
        parts = urlsplit(api + path)
        query = dict(parse_qsl(parts.query))
        query["access_token" if tok.startswith("sbx1.") else "token"] = tok
        scheme = "wss" if parts.scheme == "https" else "ws"
        return urlunsplit((scheme, parts.netloc, parts.path, urlencode(query), ""))

    # ---- URLs ----

    def urls(self) -> dict:
        """Gateway URLs: api, vnc (desktop), ide, preview ({port}), cdp."""
        api, tok = self._credentials()
        if self._urls:
            return dict(self._urls)
        q = f"token={tok}"
        return {
            "api": api,
            "vnc": f"{api}/vnc/vnc.html?{q}&autoconnect=1&resize=remote&path=vnc/websockify",
            "ide": f"{api}/ide/?{q}",
            "preview": f"{api}/proxy/{{port}}/?{q}",
            "cdp": f"{api}/cdp",
        }

    def preview_url(self, port: int) -> str:
        """A URL a person can open to see a port served inside the sandbox."""
        return self.urls()["preview"].replace("{port}", str(port))

    # ---- lifecycle ----

    def _lifecycle(self, action: str) -> None:
        if not self._client:
            raise RuntimeError("lifecycle calls need a SandboxClient")
        self.info = self._client._request("POST", f"/v1/sandboxes/{self.id}/{action}", {})

    def pause(self) -> None:
        self._lifecycle("pause")

    def resume(self) -> None:
        self._lifecycle("resume")

    def keepalive(self) -> None:
        self._client._request("POST", f"/v1/sandboxes/{self.id}/keepalive", {})

    def kill(self) -> None:
        if not self._client:
            raise RuntimeError("lifecycle calls need a SandboxClient")
        self._client.delete(self.id)


def _parse_time(s: Optional[str]) -> float:
    if not s:
        return 0.0
    from datetime import datetime

    s = s.replace("Z", "+00:00")
    # Python < 3.11 accepts at most 6 fractional digits.
    if "." in s:
        head, rest = s.split(".", 1)
        frac = "".join(ch for ch in rest if ch.isdigit())
        tz = rest[len(frac):]
        s = f"{head}.{frac[:6]}{tz}"
    return datetime.fromisoformat(s).timestamp()


# ---- files ----


class Files:
    def __init__(self, sb: Sandbox):
        self._sb = sb

    def read(self, path: str) -> str:
        return self._sb._request("GET", "/files/read" + _q(path=path)).text

    def read_bytes(self, path: str) -> bytes:
        return self._sb._request("GET", "/files/read" + _q(path=path)).content

    def write(self, path: str, data: str | bytes, *, append: bool = False, mode: Optional[str] = None) -> None:
        if isinstance(data, str):
            data = data.encode()
        self._sb._request("POST", "/files/write" + _q(path=path, append=append, mode=mode), content=data)

    def list(self, path: str = ".", *, recursive: bool = False, max_depth: Optional[int] = None,
             hidden: bool = False) -> list[dict]:
        return self._sb._json("GET", "/files/list" + _q(path=path, recursive=recursive, max_depth=max_depth,
                                                        hidden=hidden))["entries"]

    def stat(self, path: str) -> dict:
        return self._sb._json("GET", "/files/stat" + _q(path=path))

    def exists(self, path: str) -> bool:
        try:
            self.stat(path)
            return True
        except SandboxError as e:
            if e.status == 404:
                return False
            raise

    def mkdir(self, path: str) -> None:
        self._sb._json("POST", "/files/mkdir", {"path": path})

    def move(self, src: str, dst: str) -> None:
        self._sb._json("POST", "/files/move", {"from": src, "to": dst})

    def remove(self, path: str, *, recursive: bool = False) -> None:
        self._sb._request("DELETE", "/files" + _q(path=path, recursive=recursive))

    def watch(self, path: str = ".", *, recursive: bool = False) -> Iterator[dict]:
        """Yields {"op", "path", "time"} events until the iterator is closed."""
        with _ws_connect(self._sb._ws_url("/files/watch" + _q(path=path, recursive=recursive))) as ws:
            for msg in ws:
                if isinstance(msg, str):
                    yield json.loads(msg)


# ---- commands ----


@dataclass
class RunResult:
    exit_code: int
    stdout: str
    stderr: str
    duration_ms: int = 0
    timed_out: bool = False
    truncated: bool = False

    @property
    def ok(self) -> bool:
        return self.exit_code == 0


@dataclass
class Process:
    _sb: Sandbox = field(repr=False)
    info: dict

    @property
    def id(self) -> str:
        return self.info["id"]

    def refresh(self) -> dict:
        self.info = self._sb._json("GET", f"/process/{self.id}")
        return self.info

    def logs(self, offset: int = 0) -> dict:
        """{"chunks": [{"stream","data","offset"}], "next_offset", "status", "exit_code"}"""
        return self._sb._json("GET", f"/process/{self.id}/logs" + _q(offset=offset))

    def output(self) -> str:
        return "".join(c["data"] for c in self.logs()["chunks"])

    def follow(self, offset: int = 0) -> Iterator[dict]:
        """Yields {"stream","data","offset"} chunks until the process exits."""
        resp = self._sb._request("GET", f"/process/{self.id}/logs" + _q(offset=offset, follow=True), stream=True)
        try:
            for line in resp.iter_lines():
                if not line.strip():
                    continue
                ev = json.loads(line)
                if ev.get("type") == "exit":
                    self.info["exit_code"] = ev.get("exit_code")
                    return
                if "data" in ev:
                    yield {"stream": ev["type"], "data": ev["data"], "offset": ev.get("offset")}
        finally:
            resp.close()

    def wait(self) -> Optional[int]:
        for _ in self.follow(offset=1 << 62):
            pass
        return self.info.get("exit_code")

    def send_stdin(self, data: str | bytes, *, close: bool = False) -> None:
        if isinstance(data, str):
            data = data.encode()
        self._sb._request("POST", f"/process/{self.id}/stdin" + _q(close=close), content=data)

    def kill(self, signal: str = "TERM") -> None:
        self._sb._request("POST", f"/process/{self.id}/kill" + _q(signal=signal))


class Commands:
    def __init__(self, sb: Sandbox):
        self._sb = sb

    @staticmethod
    def _spec(cmd: str | list[str], cwd, env, timeout, stdin, name) -> dict:
        spec: dict[str, Any] = {"args": cmd} if isinstance(cmd, list) else {"cmd": cmd}
        for k, v in (("cwd", cwd), ("env", env), ("stdin", stdin), ("name", name)):
            if v is not None:
                spec[k] = v
        if timeout is not None:
            spec["timeout_ms"] = int(timeout * 1000)
        return spec

    def run(self, cmd: str | list[str], *, cwd: Optional[str] = None, env: Optional[dict] = None,
            timeout: Optional[float] = None, stdin: Optional[str] = None,
            on_stdout: Optional[Callable[[str], None]] = None,
            on_stderr: Optional[Callable[[str], None]] = None) -> RunResult:
        """Run to completion (bash -lc). With on_stdout/on_stderr, output streams as it arrives."""
        spec = self._spec(cmd, cwd, env, timeout, stdin, None)
        if not on_stdout and not on_stderr:
            r = self._sb._json("POST", "/process/run", spec)
            return RunResult(**{k: r.get(k) for k in RunResult.__dataclass_fields__ if k in r})
        res = RunResult(exit_code=-1, stdout="", stderr="")
        resp = self._sb._request("POST", "/process/run?stream=1", json_body=spec, stream=True)
        try:
            for line in resp.iter_lines():
                if not line.strip():
                    continue
                ev = json.loads(line)
                t = ev.get("type")
                if t == "stdout":
                    res.stdout += ev["data"]
                    if on_stdout:
                        on_stdout(ev["data"])
                elif t == "stderr":
                    res.stderr += ev["data"]
                    if on_stderr:
                        on_stderr(ev["data"])
                elif t == "exit":
                    res.exit_code = ev["exit_code"]
                    res.duration_ms = ev.get("duration_ms", 0)
                    res.timed_out = bool(ev.get("timed_out"))
                elif t == "error":
                    raise SandboxError(500, ev.get("error", "unknown error"))
        finally:
            resp.close()
        return res

    def start(self, cmd: str | list[str], *, cwd: Optional[str] = None, env: Optional[dict] = None,
              name: Optional[str] = None) -> Process:
        """Start a background process (dev server, watcher)."""
        return Process(self._sb, self._sb._json("POST", "/process/start", self._spec(cmd, cwd, env, None, None, name)))

    def list(self) -> list[dict]:
        return self._sb._json("GET", "/process")["processes"]

    def get(self, id_or_name: str) -> Process:
        return Process(self._sb, self._sb._json("GET", f"/process/{id_or_name}"))


# ---- terminal ----


class Terminal:
    """An interactive PTY. Output is delivered to on_data from a reader thread."""

    def __init__(self, ws: Any, on_data: Callable[[str], None]):
        self._ws = ws
        self.session_id = ""
        self.exited = threading.Event()
        first = json.loads(ws.recv(timeout=15))
        self.session_id = first.get("id", "")
        self._thread = threading.Thread(target=self._read, args=(on_data,), daemon=True)
        self._thread.start()

    def _read(self, on_data: Callable[[str], None]) -> None:
        import codecs

        dec = codecs.getincrementaldecoder("utf-8")("replace")
        try:
            for msg in self._ws:
                if isinstance(msg, bytes):
                    on_data(dec.decode(msg))
                elif json.loads(msg).get("type") == "exit":
                    self.exited.set()
        except Exception:
            pass
        finally:
            self.exited.set()

    def write(self, data: str | bytes) -> None:
        self._ws.send(data.encode() if isinstance(data, str) else data)

    def resize(self, cols: int, rows: int) -> None:
        self._ws.send(json.dumps({"type": "resize", "cols": cols, "rows": rows}))

    def close(self) -> None:
        """Disconnect; the session keeps running and can be reattached."""
        self._ws.close()


class Terminals:
    def __init__(self, sb: Sandbox):
        self._sb = sb

    def open(self, on_data: Callable[[str], None], *, cols: int = 120, rows: int = 32,
             cwd: Optional[str] = None, cmd: Optional[str] = None, session: Optional[str] = None) -> Terminal:
        url = self._sb._ws_url("/pty" + _q(cols=cols, rows=rows, cwd=cwd, cmd=cmd, session=session))
        # __enter__ opens the connection on every websockets version (13+);
        # Terminal.close() closes it.
        return Terminal(_ws_connect(url, max_size=None).__enter__(), on_data)

    def list(self) -> list[dict]:
        return self._sb._json("GET", "/pty/sessions")["sessions"]

    def kill(self, session_id: str) -> None:
        self._sb._request("DELETE", f"/pty/sessions/{session_id}")


# ---- browser ----


class Browser:
    """The sandbox's Chromium (the one visible on the desktop).

    Targets: selector="css", ref="e12" (from snapshot()), or x=, y=.
    """

    def __init__(self, sb: Sandbox):
        self._sb = sb

    def goto(self, url: str, *, timeout: Optional[float] = None) -> dict:
        body: dict[str, Any] = {"url": url}
        if timeout:
            body["timeout_ms"] = int(timeout * 1000)
        return self._sb._json("POST", "/browser/goto", body)

    def snapshot(self, *, max_lines: Optional[int] = None) -> str:
        return self._sb._request("GET", "/browser/snapshot" + _q(format="text", max_lines=max_lines)).text

    @staticmethod
    def _target(selector, ref, x, y) -> dict:
        return {k: v for k, v in (("selector", selector), ("ref", ref), ("x", x), ("y", y)) if v is not None}

    def click(self, selector: Optional[str] = None, *, ref: Optional[str] = None, x: Optional[float] = None,
              y: Optional[float] = None, button: str = "left", clicks: int = 1) -> dict:
        return self._sb._json("POST", "/browser/click",
                              {**self._target(selector, ref, x, y), "button": button, "clicks": clicks})

    def type(self, text: str, selector: Optional[str] = None, *, ref: Optional[str] = None,
             clear: bool = False, submit: bool = False) -> dict:
        return self._sb._json("POST", "/browser/type",
                              {**self._target(selector, ref, None, None), "text": text, "clear": clear,
                               "submit": submit})

    def press(self, *keys: str) -> dict:
        return self._sb._json("POST", "/browser/press", {"keys": list(keys)})

    def scroll(self, dy: float = 600, dx: float = 0, selector: Optional[str] = None, *,
               ref: Optional[str] = None) -> dict:
        return self._sb._json("POST", "/browser/scroll", {**self._target(selector, ref, None, None), "dx": dx, "dy": dy})

    def evaluate(self, expression: str) -> Any:
        return self._sb._json("POST", "/browser/eval", {"expression": expression}).get("value")

    def screenshot(self, *, full_page: bool = False, jpeg_quality: Optional[int] = None) -> bytes:
        params: dict[str, Any] = {"full_page": full_page}
        if jpeg_quality:
            params.update(format="jpeg", quality=jpeg_quality)
        return self._sb._request("GET", "/browser/screenshot" + _q(**params)).content

    def cdp(self) -> tuple[str, dict]:
        """(endpoint, headers) for Playwright: chromium.connect_over_cdp(endpoint, headers=headers)."""
        api, tok = self._sb._credentials()
        return f"{api}/cdp", {"Authorization": f"Bearer {tok}"}


class Ports:
    def __init__(self, sb: Sandbox):
        self._sb = sb

    def list(self, *, all: bool = False) -> list[dict]:
        return self._sb._json("GET", "/ports" + _q(all=all))["ports"]

    def wait_for(self, port: int, timeout: float = 30) -> None:
        end = time.time() + timeout
        while time.time() < end:
            if any(p["port"] == port for p in self.list(all=True)):
                return
            time.sleep(0.25)
        raise TimeoutError(f"port {port} not listening after {timeout}s")
