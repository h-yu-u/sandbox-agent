"""Integration test against a running platform:
    SANDBOX_API_URL=http://127.0.0.1:8080 SANDBOX_API_KEY=sk_... pytest tests/
"""
import os
import re
import threading
import time

import httpx
import pytest

from sandbox_agent import Sandbox, SandboxClient, SandboxError
from sandbox_agent import _LocalhostTransport

pytestmark = pytest.mark.skipif(
    not (os.environ.get("SANDBOX_API_URL") and os.environ.get("SANDBOX_API_KEY")),
    reason="SANDBOX_API_URL / SANDBOX_API_KEY not set",
)


def wait_until(fn, timeout=5.0):
    end = time.time() + timeout
    while time.time() < end:
        if fn():
            return True
        time.sleep(0.1)
    return False


def test_end_to_end():
    client = SandboxClient()
    with client.create(metadata={"suite": "py-sdk"}) as sb:
        assert sb.info["state"] == "running"
        assert any(s["id"] == sb.id for s in client.list())

        # files
        sb.files.write("py/hello.txt", "hello\n")
        sb.files.write("py/hello.txt", "again\n", append=True)
        assert sb.files.read("py/hello.txt") == "hello\nagain\n"
        assert any(f["name"] == "hello.txt" for f in sb.files.list("py"))
        assert not sb.files.exists("py/nope")
        sb.files.move("py/hello.txt", "py/moved.txt")
        sb.files.mkdir("py/dir")
        sb.files.remove("py/dir", recursive=True)

        events = []

        def watch():
            for ev in sb.files.watch("py"):
                events.append(ev)
                if ev["path"].endswith("watched.txt"):
                    return

        t = threading.Thread(target=watch, daemon=True)
        t.start()
        time.sleep(0.5)
        sb.files.write("py/watched.txt", "x")
        t.join(5)
        assert any(e["path"].endswith("watched.txt") for e in events)

        # commands
        r = sb.commands.run("echo out; echo err >&2; exit 4")
        assert (r.exit_code, r.stdout, r.stderr) == (4, "out\n", "err\n")
        chunks = []
        r = sb.commands.run("for i in 1 2 3; do echo $i; sleep 0.1; done", on_stdout=chunks.append)
        assert r.stdout == "1\n2\n3\n" and r.ok and len(chunks) >= 2

        # background process, preview, browser
        sb.files.write("py/site/index.html",
                       "<title>PY SDK</title><h1>py preview</h1><button onclick=\"this.textContent='done'\">Go</button>")
        web = sb.commands.start("python3 -m http.server 4200", cwd="py/site", name="web")
        sb.ports.wait_for(4200)
        assert sb.commands.get("web").id == web.id
        preview = sb.preview_url(4200)
        assert f"4200-{sb.id}" in preview
        with httpx.Client(transport=_LocalhostTransport()) as h:
            assert "py preview" in h.get(preview).text

        assert sb.browser.goto("localhost:4200")["title"] == "PY SDK"
        ref = re.search(r'button "Go" \[ref=(e\d+)\]', sb.browser.snapshot()).group(1)
        sb.browser.click(ref=ref)
        assert sb.browser.evaluate("document.querySelector('button').textContent") == "done"
        assert sb.browser.screenshot()[1:4] == b"PNG"
        endpoint, headers = sb.browser.cdp()
        with httpx.Client(transport=_LocalhostTransport()) as h:
            assert sb.id in h.get(endpoint + "/json/version", headers=headers).json()["webSocketDebuggerUrl"]

        web.kill()
        assert web.wait() is not None

        # terminal
        out = []
        term = sb.terminal.open(out.append, cols=100, rows=30)
        term.write("echo term-$((6*7))\n")
        assert wait_until(lambda: "term-42" in "".join(out)), "".join(out)
        session = term.session_id
        term.close()
        replay = []
        again = sb.terminal.open(replay.append, session=session)
        assert wait_until(lambda: "term-42" in "".join(replay))
        again.close()
        sb.terminal.kill(session)

        # pause, then traffic wakes it
        sb.pause()
        assert sb.info["state"] == "paused"
        assert sb.commands.run("echo awake").stdout == "awake\n"

        assert client.get(sb.id).files.read("py/moved.txt") == "hello\nagain\n"
        direct = Sandbox.connect(sb.urls()["api"], sb.access_token)
        assert direct.commands.run("echo direct").stdout == "direct\n"
        sb_id = sb.id

    with pytest.raises(SandboxError) as e:
        client.get(sb_id)
    assert e.value.status == 404
