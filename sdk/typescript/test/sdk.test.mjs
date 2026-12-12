// Integration test against a running platform:
//   SANDBOX_API_URL=http://127.0.0.1:8080 SANDBOX_API_KEY=sk_... npm test
import dns from "node:dns";
import { test } from "node:test";
import assert from "node:assert/strict";
import { SandboxClient, Sandbox, SandboxError } from "../dist/index.js";

// Node does not resolve *.localhost (browsers do); map it to loopback for local runs.
const lookup = dns.lookup;
dns.lookup = (host, opts, cb) =>
  /(^|\.)localhost\.?$/i.test(host) ? lookup("127.0.0.1", opts, cb) : lookup(host, opts, cb);

const live = process.env.SANDBOX_API_URL && process.env.SANDBOX_API_KEY;

test("sandbox lifecycle, files, commands, terminal, browser, previews", { skip: !live, timeout: 240_000 }, async () => {
  const client = new SandboxClient();
  const sb = await client.create({ metadata: { suite: "ts-sdk" } });
  try {
    assert.equal(sb.info.state, "running");
    assert.ok((await client.list()).some((s) => s.id === sb.id));

    // files
    await sb.files.write("ts/hello.txt", "hello\n");
    await sb.files.write("ts/hello.txt", "again\n", { append: true });
    assert.equal(await sb.files.read("ts/hello.txt"), "hello\nagain\n");
    assert.ok((await sb.files.list("ts")).some((f) => f.name === "hello.txt"));
    assert.equal(await sb.files.exists("ts/nope"), false);
    await sb.files.move("ts/hello.txt", "ts/moved.txt");
    const events = [];
    const stop = await sb.files.watch("ts", (e) => events.push(e));
    await sb.files.write("ts/watched.txt", "x");
    await new Promise((r) => setTimeout(r, 500));
    stop();
    assert.ok(events.some((e) => e.path.endsWith("watched.txt")), JSON.stringify(events));

    // commands
    const r = await sb.commands.run("echo out; echo err >&2; exit 4");
    assert.deepEqual([r.exit_code, r.stdout, r.stderr], [4, "out\n", "err\n"]);
    const seen = [];
    const s = await sb.commands.run("for i in 1 2 3; do echo $i; sleep 0.1; done", { onStdout: (d) => seen.push(d) });
    assert.equal(s.stdout, "1\n2\n3\n");
    assert.ok(seen.length >= 2);

    // background process + preview
    await sb.files.write("ts/site/index.html", "<title>TS SDK</title><h1>ts sdk preview</h1><button onclick=\"this.textContent='done'\">Go</button>");
    const proc = await sb.commands.start("python3 -m http.server 4100", { cwd: "ts/site", name: "web" });
    await sb.ports.waitFor(4100);
    assert.equal((await sb.commands.get("web")).id, proc.id);
    const preview = await sb.previewUrl(4100);
    assert.match(preview, new RegExp(`4100-${sb.id}`));
    const page = await fetch(preview);
    assert.match(await page.text(), /ts sdk preview/);

    // browser
    const info = await sb.browser.goto("localhost:4100");
    assert.equal(info.title, "TS SDK");
    const snap = await sb.browser.snapshot();
    const ref = snap.match(/button "Go" \[ref=(e\d+)\]/)?.[1];
    assert.ok(ref, snap);
    await sb.browser.click({ ref });
    assert.equal(await sb.browser.evaluate("document.querySelector('button').textContent"), "done");
    const png = await sb.browser.screenshot();
    assert.deepEqual([...png.slice(1, 4)], [0x50, 0x4e, 0x47]);
    const cdp = await sb.browser.cdp();
    const version = await fetch(`${cdp.endpoint}/json/version`, { headers: cdp.headers });
    assert.ok((await version.json()).webSocketDebuggerUrl.includes(sb.id));

    await proc.kill();
    assert.notEqual(await proc.wait(), undefined);

    // terminal
    let out = "";
    const term = await sb.terminal.open({ cols: 100, rows: 30, onData: (d) => (out += d) });
    term.write("echo term-$((6*7))\n");
    for (let i = 0; i < 50 && !out.includes("term-42"); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(out.includes("term-42"), out);
    const session = term.sessionId;
    term.close();
    let replay = "";
    const again = await sb.terminal.open({ session, onData: (d) => (replay += d) });
    for (let i = 0; i < 30 && !replay.includes("term-42"); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(replay.includes("term-42"), "reattach replays output");
    again.close();
    await sb.terminal.kill(session);

    // lifecycle: pause, then traffic wakes it
    await sb.pause();
    assert.equal(sb.info.state, "paused");
    assert.equal((await sb.commands.run("echo awake")).stdout, "awake\n");

    // a fresh handle via get() works with a new token
    const again2 = await client.get(sb.id);
    assert.equal(await again2.files.read("ts/moved.txt"), "hello\nagain\n");

    // direct connect with the access token
    const direct = Sandbox.connect((await sb.urls()).api, await sb.accessToken());
    assert.equal((await direct.commands.run("echo direct")).stdout, "direct\n");
  } finally {
    await sb.kill();
  }
  await assert.rejects(client.get(sb.id), (e) => e instanceof SandboxError && e.status === 404);
});
