// Sandbox workbench: sandbox list, file tree + editor, terminal, desktop and previews.
// Served by the control plane; the API key stays in this browser (localStorage).
import { Terminal } from "./vendor/xterm.mjs";
import { FitAddon } from "./vendor/addon-fit.mjs";

const app = document.getElementById("app");
const KEY = "sbx.apiKey";

// ---------- tiny DOM helper (text only, never innerHTML) ----------
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "class") el.className = v;
    else if (k === "style") el.style.cssText = v;
    else if (k in el && typeof v !== "string") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

let toastTimer;
function toast(msg, err = false) {
  document.querySelector(".toast")?.remove();
  const t = h("div", { class: "toast" + (err ? " err" : "") }, msg);
  document.body.append(t);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove(), err ? 6000 : 2500);
}

// ---------- control plane API (same origin) ----------
async function api(method, path, body) {
  const resp = await fetch(path, {
    method,
    headers: { Authorization: `Bearer ${localStorage.getItem(KEY)}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await resp.text();
  let data;
  try { data = text ? JSON.parse(text) : undefined; } catch { data = text; }
  if (!resp.ok) {
    if (resp.status === 401 && path === "/v1/me") localStorage.removeItem(KEY);
    throw new Error(data?.error || `${resp.status} ${text}`);
  }
  return data;
}

// ---------- sandbox API (gateway, access token) ----------
class SandboxConn {
  constructor(id) { this.id = id; this.token = ""; this.urls = null; this.expires = 0; }
  async refresh() {
    const r = await api("POST", `/v1/sandboxes/${this.id}/access-token`, {});
    this.token = r.access_token; this.urls = r.urls; this.expires = Date.parse(r.expires_at);
  }
  async ensure() { if (!this.token || this.expires - Date.now() < 120_000) await this.refresh(); }
  async fetch(method, path, { body, json } = {}) {
    await this.ensure();
    const headers = { Authorization: `Bearer ${this.token}` };
    if (json !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(json); }
    const resp = await fetch(this.urls.api + path, { method, headers, body });
    if (!resp.ok) {
      const t = await resp.text();
      let msg = t;
      try { msg = JSON.parse(t).error || t; } catch {}
      const e = new Error(msg); e.status = resp.status; throw e;
    }
    return resp;
  }
  async json(method, path, json) { return (await this.fetch(method, path, { json })).json(); }
  async ws(path) {
    await this.ensure();
    const u = new URL(this.urls.api + path);
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    u.searchParams.set("access_token", this.token);
    return new WebSocket(u);
  }
  preview(port) { return this.urls.preview.replaceAll("{port}", String(port)); }
}

// ---------- routing ----------
let cleanup = [];
function onLeave(fn) { cleanup.push(fn); }
async function route() {
  for (const fn of cleanup.splice(0)) { try { fn(); } catch {} }
  app.replaceChildren();
  if (!localStorage.getItem(KEY)) return loginView();
  const m = location.hash.match(/^#\/sb\/([a-z0-9]+)$/);
  try {
    if (m) await workspaceView(m[1]);
    else await listView();
  } catch (e) {
    if (!localStorage.getItem(KEY)) return loginView();
    app.replaceChildren(h("div", { class: "center" }, h("div", { class: "card" },
      h("h1", {}, "出错了"), h("p", { class: "error" }, e.message), h("a", { href: "#/" }, "返回列表"))));
  }
}
window.addEventListener("hashchange", route);

// ---------- login ----------
function loginView() {
  const input = h("input", { type: "password", placeholder: "sk_…", autocomplete: "off", required: true });
  const err = h("div", { class: "error" });
  const form = h("form", {
    onsubmit: async (ev) => {
      ev.preventDefault();
      localStorage.setItem(KEY, input.value.trim());
      try { await api("GET", "/v1/me"); location.hash = "#/"; route(); }
      catch (e) { localStorage.removeItem(KEY); err.textContent = e.message; }
    },
  }, input, h("button", { class: "primary", type: "submit" }, "登录"), err);
  app.append(h("div", { class: "center" }, h("div", { class: "card" },
    h("h1", {}, "Sandbox Workbench"),
    h("div", { class: "muted" }, "用组织的 API Key 登录。Key 只保存在这个浏览器里。"),
    form)));
  input.focus();
}

function topbar(...right) {
  return h("div", { class: "topbar" },
    h("a", { href: "#/", class: "title" }, "Sandbox Workbench"),
    h("span", { class: "spacer" }), ...right,
    h("button", { onclick: () => { localStorage.removeItem(KEY); location.hash = ""; route(); } }, "退出"));
}

// ---------- sandbox list ----------
async function listView() {
  const [me, tpl] = await Promise.all([api("GET", "/v1/me"), api("GET", "/v1/templates")]);
  const tplSel = h("select", {}, tpl.templates.map((t) => h("option", { value: t.name, selected: t.name === tpl.default }, t.name)));
  const body = h("tbody");
  const createBtn = h("button", {
    class: "primary",
    onclick: async () => {
      createBtn.disabled = true; createBtn.textContent = "创建中…";
      try {
        const sb = await api("POST", "/v1/sandboxes", { template: tplSel.value });
        location.hash = `#/sb/${sb.id}`;
      } catch (e) { toast(e.message, true); }
      finally { createBtn.disabled = false; createBtn.textContent = "新建沙箱"; }
    },
  }, "新建沙箱");

  async function load() {
    const { sandboxes } = await api("GET", "/v1/sandboxes");
    body.replaceChildren(...sandboxes.map((s) => {
      const act = (label, fn, cls) => h("button", { class: cls, onclick: async (ev) => {
        ev.stopPropagation();
        try { await fn(); await load(); } catch (e) { toast(e.message, true); }
      } }, label);
      return h("tr", {},
        h("td", {}, h("a", { href: `#/sb/${s.id}`, class: "mono" }, s.id)),
        h("td", {}, h("span", { class: `state ${s.state}` }, s.state)),
        h("td", {}, s.template || s.image),
        h("td", { class: "muted" }, Object.entries(s.metadata || {}).map(([k, v]) => `${k}=${v}`).join(" ")),
        h("td", { class: "muted" }, new Date(s.created_at).toLocaleString()),
        h("td", {}, h("div", { class: "row" },
          ["paused", "hibernated", "stopped"].includes(s.state) ? act("恢复", () => api("POST", `/v1/sandboxes/${s.id}/resume`, {}))
            : s.state === "running" ? act("暂停", () => api("POST", `/v1/sandboxes/${s.id}/pause`, {})) : null,
          act("删除", async () => { if (confirm(`删除沙箱 ${s.id} 和它的工作区？`)) await api("DELETE", `/v1/sandboxes/${s.id}`); }, "danger"))));
    }));
    if (!sandboxes.length) body.append(h("tr", {}, h("td", { colspan: 6, class: "empty" }, "还没有沙箱。")));
  }
  app.append(topbar(h("span", { class: "muted" }, me.org.name)),
    h("div", { class: "page" },
      h("div", { class: "row" }, h("h2", { style: "margin:0;flex:1" }, "沙箱"), h("span", { class: "muted" }, `上限 ${me.org.max_sandboxes}`), tplSel, createBtn),
      h("table", {}, h("thead", {}, h("tr", {}, ["ID", "状态", "模板", "元数据", "创建时间", ""].map((t) => h("th", {}, t)))), body)));
  await load();
  const timer = setInterval(() => load().catch(() => {}), 10_000);
  onLeave(() => clearInterval(timer));
}

// ---------- workspace ----------
async function workspaceView(id) {
  const info = await api("GET", `/v1/sandboxes/${id}`);
  const sb = new SandboxConn(id);
  await sb.refresh();

  // --- file tree ---
  const tree = h("div", { class: "tree" });
  const expanded = new Set(["/workspace"]);
  let activePath = "";

  async function renderDir(path, depth) {
    let entries;
    try { entries = (await sb.json("GET", `/files/list?path=${encodeURIComponent(path)}`)).entries; }
    catch (e) { return [h("div", { class: "node muted", style: `padding-left:${depth * 12 + 6}px` }, e.message)]; }
    entries.sort((a, b) => (a.type === "dir") === (b.type === "dir") ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1);
    const out = [];
    for (const e of entries) {
      const isDir = e.type === "dir";
      const open = isDir && expanded.has(e.path);
      out.push(h("div", {
        class: "node" + (e.path === activePath ? " active" : ""), title: e.path,
        style: `padding-left:${depth * 12 + 6}px`,
        onclick: () => {
          if (isDir) { open ? expanded.delete(e.path) : expanded.add(e.path); refreshTree(); }
          else openFile(e.path);
        },
      }, h("span", { class: "twisty" }, isDir ? (open ? "▾" : "▸") : ""), e.name));
      if (open) out.push(...await renderDir(e.path, depth + 1));
    }
    return out;
  }
  let treeBusy = false, treeAgain = false;
  async function refreshTree() {
    if (treeBusy) { treeAgain = true; return; }
    treeBusy = true;
    try { tree.replaceChildren(...await renderDir("/workspace", 0)); }
    finally { treeBusy = false; if (treeAgain) { treeAgain = false; refreshTree(); } }
  }

  // Refresh the tree when files change (debounced).
  let watchTimer, watchWs;
  (async () => {
    try {
      watchWs = await sb.ws("/files/watch?path=/workspace&recursive=1");
      watchWs.onmessage = () => { clearTimeout(watchTimer); watchTimer = setTimeout(refreshTree, 400); };
    } catch {}
  })();
  onLeave(() => watchWs?.close());

  // --- processes ---
  const procList = h("div");
  async function refreshProcs() {
    try {
      const { processes } = await sb.json("GET", "/process");
      const running = processes.filter((p) => p.status === "running");
      procList.replaceChildren(...(running.length ? running.map((p) => h("div", { class: "p" },
        h("span", { class: "cmd", title: p.spec.cmd || (p.spec.args || []).join(" ") }, p.name || p.spec.cmd || (p.spec.args || []).join(" ")),
        h("button", { class: "danger", onclick: async () => { await sb.fetch("POST", `/process/${p.id}/kill`); refreshProcs(); } }, "停止"))) :
        [h("div", { class: "p muted" }, "没有后台进程")]));
    } catch {}
  }

  // --- editor ---
  const pathLabel = h("span", { class: "path" }, "");
  const textarea = h("textarea", { spellcheck: false, disabled: true });
  const saveBtn = h("button", { disabled: true, onclick: () => save() }, "保存");
  let loadedText = "";
  const markDirty = () => {
    const dirty = textarea.value !== loadedText;
    pathLabel.classList.toggle("dirty", dirty); saveBtn.disabled = !dirty;
  };
  textarea.addEventListener("input", markDirty);
  textarea.addEventListener("keydown", (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key === "s") { ev.preventDefault(); save(); }
    if (ev.key === "Tab" && !ev.shiftKey) { ev.preventDefault(); textarea.setRangeText("  ", textarea.selectionStart, textarea.selectionEnd, "end"); markDirty(); }
  });
  async function openFile(path) {
    if (textarea.value !== loadedText && !confirm("当前文件有未保存的修改，放弃？")) return;
    try {
      const resp = await sb.fetch("GET", `/files/read?path=${encodeURIComponent(path)}`);
      const buf = new Uint8Array(await resp.arrayBuffer());
      if (buf.length > 2_000_000 || buf.subarray(0, 8000).includes(0)) { toast("二进制或过大的文件，不在编辑器中打开", true); return; }
      loadedText = new TextDecoder().decode(buf);
      textarea.value = loadedText; textarea.disabled = false;
      activePath = path; pathLabel.textContent = path; markDirty();
      selectTab("editor"); refreshTree();
    } catch (e) { toast(e.message, true); }
  }
  async function save() {
    if (!activePath || textarea.value === loadedText) return;
    try {
      await sb.fetch("POST", `/files/write?path=${encodeURIComponent(activePath)}`, { body: textarea.value });
      loadedText = textarea.value; markDirty(); toast(`已保存 ${activePath}`);
    } catch (e) { toast(e.message, true); }
  }
  async function newFile() {
    const p = prompt("新文件路径（相对 /workspace）", "src/index.js");
    if (!p) return;
    try {
      const resp = await sb.fetch("GET", `/files/stat?path=${encodeURIComponent(p)}`).catch((e) => e);
      if (!(resp instanceof Error)) { openFile((await resp.json()).path); return; }
      await sb.fetch("POST", `/files/write?path=${encodeURIComponent(p)}`, { body: "" });
      const st = await sb.json("GET", `/files/stat?path=${encodeURIComponent(p)}`);
      for (let d = st.path; (d = d.slice(0, d.lastIndexOf("/"))) && d !== "/workspace";) expanded.add(d);
      await openFile(st.path);
    } catch (e) { toast(e.message, true); }
  }
  const editor = h("div", { class: "editor" },
    h("div", { class: "bar" }, pathLabel, h("span", { class: "muted" }, "Ctrl+S 保存"), saveBtn),
    textarea);
  const editorEmpty = h("div", { class: "placeholder" }, "从左侧选择一个文件，或在下方终端里工作。");

  // --- desktop / preview ---
  const vnc = h("iframe", { class: "vnc", title: "Desktop", allow: "clipboard-read; clipboard-write" });
  const portSel = h("select", { onchange: () => showPreview() });
  const previewFrame = h("iframe", { title: "Preview", sandbox: "allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads" });
  const previewEmpty = h("div", { class: "placeholder" }, "沙箱里还没有程序在监听端口。启动一个 dev server，例如：python3 -m http.server 3000");
  const openPreview = h("a", { target: "_blank", rel: "noopener" }, "新窗口打开");
  async function refreshPorts() {
    try {
      const { ports } = await sb.json("GET", "/ports");
      const cur = portSel.value;
      portSel.replaceChildren(...ports.map((p) => h("option", { value: p.port, selected: String(p.port) === cur }, `:${p.port}`)));
      if (currentTab === "preview") showPreview();
    } catch {}
  }
  function showPreview() {
    const port = portSel.value;
    previewEmpty.hidden = !!port; previewFrame.hidden = !port; openPreview.hidden = !port;
    if (!port) return;
    const url = sb.preview(port);
    openPreview.href = url;
    if (previewFrame.dataset.port !== port) { previewFrame.dataset.port = port; previewFrame.src = url; }
  }

  // --- tabs ---
  const panes = {
    editor: h("div", {}, editor, editorEmpty),
    desktop: h("div", {}, vnc),
    preview: h("div", {}, previewFrame, previewEmpty),
  };
  const tabBtns = {};
  let currentTab = "";
  const tools = {
    editor: [h("button", { onclick: newFile }, "新建文件")],
    desktop: [h("a", { target: "_blank", rel: "noopener", href: sb.urls.vnc }, "新窗口打开")],
    preview: [portSel, h("button", { onclick: () => { previewFrame.dataset.port = ""; showPreview(); } }, "刷新"), openPreview],
  };
  const toolbox = h("div", { class: "tools" });
  function selectTab(name) {
    currentTab = name;
    for (const [k, b] of Object.entries(tabBtns)) b.classList.toggle("active", k === name);
    for (const [k, p] of Object.entries(panes)) p.hidden = k !== name;
    toolbox.replaceChildren(...tools[name]);
    if (name === "editor") { editor.hidden = !activePath; editorEmpty.hidden = !!activePath; }
    if (name === "desktop" && !vnc.src) vnc.src = sb.urls.vnc;
    if (name === "preview") refreshPorts();
  }
  for (const [k, label] of [["editor", "编辑器"], ["desktop", "桌面"], ["preview", "预览"]]) {
    tabBtns[k] = h("button", { class: "tab", onclick: () => selectTab(k) }, label);
  }

  // --- terminal ---
  const termEl = h("div", { class: "term" });
  const term = new Terminal({ cursorBlink: true, fontSize: 13, fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    theme: { background: "#000000" }, scrollback: 5000 });
  const fit = new FitAddon();
  term.loadAddon(fit);
  let termWs, termClosed = false;
  const sessKey = `sbx.pty.${id}`;
  async function connectTerm() {
    const sess = sessionStorage.getItem(sessKey);
    const q = sess ? `session=${encodeURIComponent(sess)}` : `cols=${term.cols}&rows=${term.rows}`;
    const ws = await sb.ws(`/pty?${q}`);
    ws.binaryType = "arraybuffer";
    termWs = ws;
    let gotSession = false;
    ws.onmessage = (m) => {
      if (typeof m.data === "string") {
        const ev = JSON.parse(m.data);
        if (ev.type === "session") {
          gotSession = true;
          if (ev.id !== sess) term.reset();
          sessionStorage.setItem(sessKey, ev.id);
          ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
        }
        if (ev.type === "exit") { sessionStorage.removeItem(sessKey); term.write("\r\n[进程已退出，按任意键重新打开]\r\n"); }
        return;
      }
      term.write(new Uint8Array(m.data));
    };
    ws.onclose = () => {
      if (termClosed) return;
      if (!gotSession && sess) { sessionStorage.removeItem(sessKey); setTimeout(connectTerm, 200); return; }
      setTimeout(() => { if (!termClosed && termWs === ws) connectTerm().catch(() => {}); }, 2000);
    };
  }
  const enc = new TextEncoder();
  term.onData((d) => {
    if (termWs?.readyState === WebSocket.OPEN) termWs.send(enc.encode(d));
    else if (!sessionStorage.getItem(sessKey)) connectTerm().catch(() => {});
  });
  term.onResize(({ cols, rows }) => {
    if (termWs?.readyState === WebSocket.OPEN) termWs.send(JSON.stringify({ type: "resize", cols, rows }));
  });
  onLeave(() => { termClosed = true; termWs?.close(); term.dispose(); });

  // --- splitter ---
  const main = h("div", { class: "main" });
  const splitter = h("div", { class: "splitter", onmousedown: (ev) => {
    ev.preventDefault();
    for (const f of [vnc, previewFrame]) f.style.pointerEvents = "none";
    const move = (e) => {
      const r = main.getBoundingClientRect();
      const hpx = Math.min(Math.max(r.bottom - e.clientY, 80), r.height - 120);
      main.style.setProperty("--term-h", `${hpx}px`); fit.fit();
    };
    const up = () => {
      for (const f of [vnc, previewFrame]) f.style.pointerEvents = "";
      removeEventListener("mousemove", move); removeEventListener("mouseup", up);
    };
    addEventListener("mousemove", move); addEventListener("mouseup", up);
  } });

  // --- header ---
  const stateEl = h("span", { class: `state ${info.state}` }, info.state);
  const header = topbar(
    h("span", { class: "mono" }, id), stateEl,
    h("a", { href: sb.urls.ide, target: "_blank", rel: "noopener" }, "VS Code"),
    h("button", { onclick: async () => {
      try { const r = await api("POST", `/v1/sandboxes/${id}/keepalive`, {}); toast("已延长空闲时间"); } catch (e) { toast(e.message, true); }
    } }, "保活"));

  main.append(
    h("div", { class: "tabs" }, Object.values(tabBtns), h("span", { class: "spacer" }), toolbox),
    h("div", { class: "pane" }, Object.values(panes)),
    splitter, termEl);
  const side = h("div", { class: "side" },
    h("h3", {}, "文件", h("span", { class: "spacer" }), h("button", { onclick: refreshTree, title: "刷新" }, "↻")),
    tree,
    h("h3", {}, "后台进程", h("span", { class: "spacer" }), h("button", { onclick: refreshProcs, title: "刷新" }, "↻")),
    h("div", { class: "procs" }, procList));
  app.append(h("div", { class: "ws" }, header, h("div", { class: "ws-body" }, side, main)));

  term.open(termEl);
  fit.fit();
  const ro = new ResizeObserver(() => fit.fit());
  ro.observe(termEl);
  onLeave(() => ro.disconnect());
  selectTab("editor");
  await Promise.all([refreshTree(), refreshProcs(), connectTerm().catch((e) => term.write(`\r\n${e.message}\r\n`))]);
  term.focus();

  const poll = setInterval(async () => {
    refreshProcs();
    if (currentTab === "preview") refreshPorts();
    try {
      const s = await api("GET", `/v1/sandboxes/${id}`);
      stateEl.className = `state ${s.state}`; stateEl.textContent = s.state;
    } catch {}
  }, 5000);
  onLeave(() => clearInterval(poll));
  const beforeUnload = (ev) => { if (textarea.value !== loadedText) ev.preventDefault(); };
  addEventListener("beforeunload", beforeUnload);
  onLeave(() => removeEventListener("beforeunload", beforeUnload));
}

route();
