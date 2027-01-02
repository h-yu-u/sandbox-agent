package sandboxd

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestMatchKey(t *testing.T) {
	ign := defaultIgnore
	k1, _ := matchKey("get", "http://localhost:5173/api/items?b=2&a=1&_t=123", nil, ign)
	k2, _ := matchKey("GET", "http://127.0.0.1:9999/api/items?a=1&b=2&_t=999", nil, ign)
	if k1 != k2 || k1 != "GET /api/items?a=1&b=2" {
		t.Fatalf("host, query order and ignored fields must not matter: %q vs %q", k1, k2)
	}
	b1, _ := matchKey("POST", "http://x/api", []byte(`{"name":"a","timestamp":1}`), ign)
	b2, _ := matchKey("POST", "http://x/api", []byte(`{"timestamp":2, "name":"a"}`), ign)
	b3, _ := matchKey("POST", "http://x/api", []byte(`{"name":"b"}`), ign)
	if b1 != b2 || b1 == b3 {
		t.Fatalf("JSON bodies: %q %q %q", b1, b2, b3)
	}
	g1, op := matchKey("POST", "http://x/graphql", []byte(`{"operationName":"ListVMs","query":"q1","variables":{"page":1}}`), ign)
	g2, _ := matchKey("POST", "http://x/graphql", []byte(`{"operationName":"ListVMs","query":"q2 changed","variables":{"page":1}}`), ign)
	g3, _ := matchKey("POST", "http://x/graphql", []byte(`{"operationName":"ListVMs","variables":{"page":2}}`), ign)
	if op != "ListVMs" || g1 != g2 || g1 == g3 || !strings.Contains(g1, "gql:ListVMs:") {
		t.Fatalf("graphql keys: %q %q %q op=%q", g1, g2, g3, op)
	}
}

func TestJudge(t *testing.T) {
	cases := []struct {
		res    string
		strict bool
		ok     bool
	}{
		{`{"ok":true,"steps":[{"ok":true,"result":"added"}]}`, true, true},
		{`{"ok":true,"steps":[{"ok":true,"result":false}]}`, true, false}, // 3.9.1: false return, batch ok
		{`{"ok":true,"steps":[{"ok":true,"result":false}]}`, false, true},
		{`{"ok":false,"error":{"message":"no target"}}`, false, false},
		{`{"ok":true,"steps":[{"ok":true,"waitFor":{"ok":false}}]}`, true, false},
		{`false`, true, false},
		{`null`, true, false},
		{`null`, false, true},
	}
	for _, c := range cases {
		err := judge(json.RawMessage(c.res), c.strict)
		if (err == nil) != c.ok {
			t.Errorf("judge(%s, strict=%v) = %v, want ok=%v", c.res, c.strict, err, c.ok)
		}
	}
}

func TestCheckExpect(t *testing.T) {
	yes, no := true, false
	after := json.RawMessage(`{"ref":"x","label":"计费方式","value":"2"}`)
	if err := checkExpect(&Expect{Value: json.RawMessage(`2`)}, after); err != nil {
		t.Fatal("loose equality:", err)
	}
	if err := checkExpect(&Expect{Value: json.RawMessage(`"3"`)}, after); err == nil {
		t.Fatal("mismatch passed")
	}
	if err := checkExpect(&Expect{Text: "计费"}, after); err != nil {
		t.Fatal(err)
	}
	if err := checkExpect(&Expect{Exists: &no}, after); err == nil {
		t.Fatal("exists=false passed")
	}
	if err := checkExpect(&Expect{Exists: &yes}, nil); err == nil {
		t.Fatal("exists=true passed on nothing")
	}
}

func TestEnvValidate(t *testing.T) {
	bad := []Env{{Clock: "tomorrow"}, {Dialogs: "maybe"}, {Network: NetworkConfig{Mode: "replay"}},
		{Network: NetworkConfig{Mode: "mock", Dir: "x"}}, {Viewport: &Viewport{}}}
	for _, e := range bad {
		if e.validate() == nil {
			t.Errorf("%+v should be invalid", e)
		}
	}
	seed := int64(7)
	off := false
	e := Env{Clock: "2030-01-02T03:04:05Z", Seed: &seed, Animations: &off, Dialogs: "accept"}
	if err := e.validate(); err != nil {
		t.Fatal(err)
	}
	s := envScript(e)
	for _, want := range []string{"FakeDate", "Math.random", "transition-duration", "window.confirm"} {
		if !strings.Contains(s, want) {
			t.Errorf("env script lacks %s", want)
		}
	}
}

// ---- end-to-end against a real Chromium and a mock kpc bridge ----

// mockBridgePage imitates the kpc 3.9.1 agent plugin: a registry exposed as
// window.__AGENT_BRIDGE__ with snapshot / query / act, where an action
// that returns false is recorded in the step but the batch stays ok.
const mockBridgePage = `<!doctype html><html><head><title>bridge demo</title></head><body>
<input data-agent-ref="assets.search" id="search" placeholder="请输入名称关键词">
<button data-agent-ref="save" id="save">保存</button>
<button data-agent-ref="loader" id="loader">加载</button>
<div id="out"></div>
<script>
const st = {
  "assets.search": {kind: "input", label: "搜索", value: ""},
  "save": {kind: "button", label: "保存", value: null, disabled: true},
  "bill-types": {kind: "select", label: "计费方式", value: "",
    items: [{value: "prepaid", label: "包年包月"}, {value: "postpaid", label: "按量付费"}]},
  "loader": {kind: "button", label: "加载", value: null},
};
const search = document.getElementById("search");
search.addEventListener("input", () => { st["assets.search"].value = search.value; });
function load() {
  document.body.setAttribute("data-agent-busy", "");
  return fetch("/api/items?_t=" + Date.now()).then(r => r.json()).then(j => {
    st.loader.value = j.n; document.getElementById("out").textContent = "n=" + j.n;
    document.body.removeAttribute("data-agent-busy");
  });
}
document.getElementById("loader").addEventListener("click", () => { load(); });
const actions = {
  "assets.search": {setValue: v => { search.value = v; st["assets.search"].value = v; }, clear: () => { search.value = ""; st["assets.search"].value = ""; }},
  "save": {press: () => st.save.disabled ? false : true},
  "bill-types": {setValue: v => { if (!st["bill-types"].items.some(i => i.value === v)) throw new Error("no option " + v); st["bill-types"].value = v; }},
  "loader": {press: () => { load(); }},
};
const find = r => st[r] ? r : Object.keys(st).find(k => st[k].label === r);
const view = r => ({ref: r, kind: st[r].kind, label: st[r].label, value: st[r].value, items: st[r].items,
  actions: Object.keys(actions[r] || {})});
window.__AGENT_BRIDGE__ = {
  snapshot: async () => Object.keys(st).map(view),
  query: async q => Object.keys(st).filter(r => (!q.kind || st[r].kind === q.kind) && (!q.within || r === q.within || st[r].label === q.within)).map(view),
  act: async ({steps}) => {
    const out = [];
    for (const s of steps) {
      const r = find(s.ref);
      if (!r) return {ok: false, steps: out, error: {message: "no target " + s.ref}};
      const fn = (actions[r] || {})[s.action];
      if (!fn) return {ok: false, steps: out, error: {message: "no action " + s.action}};
      let result;
      try { result = await fn(...(s.args || [])); }
      catch (e) { return {ok: false, steps: out, error: {message: e.message}}; }
      out.push({ref: r, action: s.action, ok: true, result});
    }
    return {ok: true, steps: out};
  },
};
</script></body></html>`

func findChrome() string {
	if p := os.Getenv("SANDBOXD_TEST_CHROME"); p != "" {
		return p
	}
	for _, n := range []string{"google-chrome", "chromium", "chromium-browser", "/opt/pw-browsers/chromium"} {
		if p, err := exec.LookPath(n); err == nil {
			return p
		}
	}
	return ""
}

func startChrome(t *testing.T) string {
	t.Helper()
	bin := findChrome()
	if bin == "" || testing.Short() {
		t.Skip("no Chrome/Chromium found (set SANDBOXD_TEST_CHROME)")
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := l.Addr().(*net.TCPAddr).Port
	l.Close()
	profile, err := os.MkdirTemp("", "sandboxd-chrome-")
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bin, "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run",
		"--disable-dev-shm-usage", "--disable-background-networking", "--disable-component-update",
		fmt.Sprintf("--remote-debugging-port=%d", port), "--user-data-dir="+profile, "about:blank")
	if err := cmd.Start(); err != nil {
		t.Skip("cannot start Chrome:", err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		_ = os.RemoveAll(profile) // Chrome may still be flushing; best effort
	})
	addr := fmt.Sprintf("127.0.0.1:%d", port)
	b := NewBrowser(addr)
	for i := 0; i < 150; i++ {
		if b.Reachable(context.Background()) {
			return addr
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatal("Chrome did not open its debugging port")
	return ""
}

func TestAgentBridgeEndToEnd(t *testing.T) {
	addr := startChrome(t)
	var hits atomic.Int64
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprint(w, mockBridgePage)
	})
	mux.HandleFunc("/api/items", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"n":%d}`, hits.Add(1))
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	ws := t.TempDir()
	b := NewBrowser(addr)
	b.SetWorkspace(ws)
	defer b.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	if _, _, err := b.Goto(ctx, srv.URL+"/", 15*time.Second); err != nil {
		t.Fatal(err)
	}
	st, err := b.AgentStatus(ctx)
	if err != nil || st["present"] != true {
		t.Fatalf("status: %v %v", st, err)
	}
	strict := ActOptions{Strict: true}
	arg := func(v any) json.RawMessage { b, _ := json.Marshal(v); return b }

	t.Run("semantic setValue with waitFor", func(t *testing.T) {
		rep, err := b.AgentAct(ctx, []AgentStep{{Ref: "assets.search", Action: "setValue",
			Args: []json.RawMessage{arg("mock_catalog")}, WaitFor: arg(map[string]any{"ref": "assets.search", "value": "mock_catalog"})}}, strict)
		if err != nil || !rep.OK {
			t.Fatalf("%+v %v", rep, err)
		}
		if !strings.Contains(string(rep.Steps[0].After), "mock_catalog") {
			t.Fatalf("after: %s", rep.Steps[0].After)
		}
	})
	t.Run("false return fails only in strict mode", func(t *testing.T) {
		step := []AgentStep{{Ref: "save", Action: "press"}}
		rep, _ := b.AgentAct(ctx, step, strict)
		if rep.OK || !strings.Contains(rep.Error, "returned false") {
			t.Fatalf("strict: %+v", rep)
		}
		rep, _ = b.AgentAct(ctx, step, ActOptions{Strict: false})
		if !rep.OK {
			t.Fatalf("lenient: %+v", rep)
		}
	})
	t.Run("thrown error and expect mismatch fail", func(t *testing.T) {
		rep, _ := b.AgentAct(ctx, []AgentStep{{Ref: "计费方式", Action: "setValue", Args: []json.RawMessage{arg("nope")}}}, strict)
		if rep.OK || !strings.Contains(rep.Error, "no option") {
			t.Fatalf("%+v", rep)
		}
		rep, _ = b.AgentAct(ctx, []AgentStep{{Ref: "bill-types", Action: "setValue", Args: []json.RawMessage{arg("postpaid")},
			Expect: &Expect{Value: arg("prepaid")}}}, strict)
		if rep.OK || !strings.Contains(rep.Error, "expected value") {
			t.Fatalf("%+v", rep)
		}
	})
	t.Run("interactive mode types with real key events", func(t *testing.T) {
		rep, err := b.AgentAct(ctx, []AgentStep{{Ref: "assets.search", Action: "setValue", Args: []json.RawMessage{arg("typed")},
			WaitFor: arg(map[string]any{"value": "typed"})}}, ActOptions{Strict: true, Mode: "interactive"})
		if err != nil || !rep.OK || rep.Steps[0].Mode != "interactive" {
			t.Fatalf("%+v %v", rep, err)
		}
	})

	// Record a session with the network, then replay it after the server's
	// data has moved on: the fixtures must make every replay identical.
	seed := int64(42)
	recEnv := Env{Clock: "2030-06-01T08:00:00+08:00", Seed: &seed, Dialogs: "accept",
		Network: NetworkConfig{Mode: "record", Dir: "fixtures/load", URLFilter: "/api/"}}
	if err := b.SetEnv(ctx, recEnv, false); err != nil {
		t.Fatal(err)
	}
	search := Target{Selector: "#search"}
	if err := b.Type(ctx, search, "s3cret", true, false, true); err != nil {
		t.Fatal(err)
	}
	if v, _ := b.Eval(ctx, `document.querySelector("#search").value`); string(v) != `"s3cret"` {
		t.Fatalf("private text not typed: %s", v)
	}
	if err := b.StartRecording(ctx, "load-items"); err != nil {
		t.Fatal(err)
	}
	// A case file would keep what the user gave in confidence.
	if err := b.Type(ctx, search, "s3cret", true, false, true); !errors.Is(err, errPrivateWhileRecording) {
		t.Fatalf("private text while recording: %v", err)
	}
	if _, _, err := b.Goto(ctx, srv.URL+"/", 15*time.Second); err != nil {
		t.Fatal(err)
	}
	if v, _ := b.Eval(ctx, `new Date().getFullYear() + ":" + confirm("ok?")`); string(v) != `"2030:true"` {
		t.Fatalf("clock/dialogs not applied: %s", v)
	}
	rep, err := b.AgentAct(ctx, []AgentStep{{Ref: "loader", Action: "press"}}, strict)
	if err != nil || !rep.OK {
		t.Fatalf("record act: %+v %v", rep, err)
	}
	if _, err := b.Click(ctx, Target{Selector: "#save"}, "", 1); err != nil {
		t.Fatal(err)
	}
	cs, err := b.StopRecording()
	if err != nil {
		t.Fatal(err)
	}
	if cs.Env.Network.Mode != "replay" || len(cs.Steps) != 2 || cs.App.URL != srv.URL+"/" {
		t.Fatalf("case: %+v", cs)
	}
	if e := cs.Steps[0].Expect; e == nil || string(e.Value) != "1" || cs.Steps[0].Kind != "button" {
		t.Fatalf("recorded expect: %+v", cs.Steps[0])
	}
	if fb := cs.Steps[1].Fallback; cs.Steps[1].Action != "dom.click" || fb == nil || fb.AgentRef != "save" {
		t.Fatalf("recorded click: %+v", cs.Steps[1])
	}
	if _, err := os.Stat(filepath.Join(ws, "fixtures/load/index.json")); err != nil {
		t.Fatal("fixtures not written:", err)
	}
	path, err := SaveCase(ws, cs)
	if err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadCase(path)
	if err != nil {
		t.Fatal(err)
	}

	for run := 1; run <= 3; run++ {
		r := b.RunCase(ctx, loaded, run, ReplayOptions{Act: strict})
		if !r.OK || r.Network.Served == 0 {
			t.Fatalf("replay run %d: %+v", run, r)
		}
	}
	if hits.Load() != 1 {
		t.Fatalf("replays reached the server: %d hits", hits.Load())
	}

	t.Run("live network makes the same case fail", func(t *testing.T) {
		live := loaded
		live.Env.Network = NetworkConfig{}
		r := b.RunCase(ctx, live, 1, ReplayOptions{Act: strict})
		if r.OK || !strings.Contains(r.Error, "expected value") {
			t.Fatalf("%+v", r)
		}
	})
	t.Run("a request without fixture fails the step", func(t *testing.T) {
		empty := filepath.Join(ws, "fixtures/empty")
		_ = os.MkdirAll(empty, 0o755)
		_ = os.WriteFile(filepath.Join(empty, "index.json"), []byte(`{"version":1,"fixtures":[]}`), 0o644)
		miss := loaded
		miss.Env.Network.Dir = "fixtures/empty"
		r := b.RunCase(ctx, miss, 1, ReplayOptions{Act: strict})
		if r.OK || len(r.Network.Misses) == 0 || !strings.Contains(r.Error, "no fixture") {
			t.Fatalf("%+v", r)
		}
	})
}
