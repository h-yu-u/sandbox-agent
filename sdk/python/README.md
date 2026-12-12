# sandbox-agent (Python)

```bash
pip install ./sdk/python
export SANDBOX_API_URL=http://localhost:8080 SANDBOX_API_KEY=sk_...
```

```python
from sandbox_agent import SandboxClient

client = SandboxClient()
with client.create(metadata={"task": "demo"}) as sb:      # deleted on exit
    print(sb.commands.run("python3 --version").stdout)
    sb.files.write("site/index.html", "<h1>hi</h1>")
    web = sb.commands.start("python3 -m http.server 3000", cwd="site")
    sb.ports.wait_for(3000)
    print("open:", sb.preview_url(3000))
    sb.browser.goto("localhost:3000")
    print(sb.browser.snapshot())                           # [ref=eN] for click/type
    open("page.png", "wb").write(sb.browser.screenshot())
    print("desktop:", sb.urls()["vnc"])
```

See `docs/sdk.md` in the repository for the full API.
