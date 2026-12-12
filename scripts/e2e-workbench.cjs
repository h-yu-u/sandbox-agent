// Browser test of the web workbench (needs Playwright with Chromium):
//   SANDBOX_API_KEY=sk_... WORKBENCH_URL=http://sandbox.localhost:8000/ node scripts/e2e-workbench.cjs
// Logs in, creates a sandbox, uses the terminal, file tree, editor, preview
// and desktop tabs, reloads to check the terminal reattaches, then deletes
// the sandbox. SCREENSHOTS=dir saves screenshots.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");

const key = process.env.SANDBOX_API_KEY;
const base = process.env.WORKBENCH_URL || "http://sandbox.localhost:8000/";
const shots = process.env.SCREENSHOTS;
if (!key) throw new Error("SANDBOX_API_KEY is required");

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const shot = (name) => shots && page.screenshot({ path: `${shots}/${name}.png` });
  const ok = (msg) => console.log(`  ok  ${msg}`);
  let id;
  try {
    await page.goto(base);
    await page.fill("input[type=password]", key);
    await page.click("button[type=submit]");
    await page.waitForSelector("text=新建沙箱");
    ok("login");
    await shot("1-list");

    await page.click("text=新建沙箱");
    await page.waitForURL(/#\/sb\//, { timeout: 120_000 });
    await page.waitForSelector(".xterm-screen");
    id = page.url().split("/sb/")[1];
    ok(`created and opened ${id}`);

    await page.waitForTimeout(1000);
    await page.click(".xterm-screen");
    await page.keyboard.type("mkdir -p demo && printf '<h1>from terminal</h1>' > demo/index.html && cd demo && python3 -m http.server 5500 &\n");
    await page.waitForSelector('.tree .node:has-text("demo")', { timeout: 15_000 });
    ok("terminal command shows up in the file tree");

    await page.click('.tree .node:has-text("demo")');
    await page.click('.tree .node:has-text("index.html")');
    await page.waitForFunction(() => document.querySelector("textarea").value.includes("from terminal"));
    await page.fill("textarea", "<h1>edited in workbench</h1>");
    await page.keyboard.press("Control+s");
    await page.waitForSelector("text=已保存");
    ok("open, edit and save a file");
    await shot("2-editor");

    await page.click('.tab:has-text("预览")');
    await page.waitForSelector('select option[value="5500"]', { state: "attached", timeout: 15_000 });
    const h1 = page.frameLocator(".pane iframe:not(.vnc)").locator("h1");
    await h1.waitFor({ timeout: 15_000 });
    assert.equal(await h1.textContent(), "edited in workbench");
    ok("preview iframe shows the dev server");
    await shot("3-preview");

    await page.click('.tab:has-text("桌面")');
    await page.frameLocator("iframe.vnc").locator("canvas").waitFor({ timeout: 20_000 });
    ok("desktop (noVNC) connects");
    await page.waitForTimeout(2000);
    await shot("4-desktop");

    await page.click(".xterm-screen");
    await page.keyboard.type("echo marker-$((40+2))\n");
    await page.waitForTimeout(800);
    await page.reload();
    await page.waitForSelector(".xterm-screen");
    await page.waitForTimeout(1500);
    assert.ok((await page.locator(".xterm-rows").innerText()).includes("marker-42"));
    ok("terminal reattaches after reload");

    assert.deepEqual(errors, []);
  } finally {
    if (id) {
      await page.goto(base + "#/");
      await page.evaluate(async ([k, sid]) => fetch(`/v1/sandboxes/${sid}`, { method: "DELETE", headers: { Authorization: `Bearer ${k}` } }), [key, id]);
    }
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
