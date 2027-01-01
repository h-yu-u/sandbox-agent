package main

import (
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/h-yu-u/sandbox-agent/internal/sandboxd"
	"github.com/h-yu-u/sandbox-agent/pkg/sandbox"
)

const bridgePage = `<!doctype html><title>t</title><input data-agent-ref="name"><script>
const st = {name: {kind: "input", label: "名称", value: ""}};
window.__AGENT_BRIDGE__ = {
  snapshot: async () => Object.keys(st).map(r => ({ref: r, ...st[r], actions: ["setValue"]})),
  query: async () => [],
  act: async ({steps}) => { for (const s of steps) st[s.ref].value = s.args[0]; return {ok: true, steps: steps.map(s => ({ok: true}))}; },
};
</script>`

func chromeForTest(t *testing.T) string {
	t.Helper()
	bin := os.Getenv("SANDBOXD_TEST_CHROME")
	for _, n := range []string{"google-chrome", "chromium", "chromium-browser"} {
		if bin != "" {
			break
		}
		bin, _ = exec.LookPath(n)
	}
	if bin == "" || testing.Short() {
		t.Skip("no Chrome/Chromium found (set SANDBOXD_TEST_CHROME)")
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := l.Addr().(*net.TCPAddr).Port
	l.Close()
	profile, _ := os.MkdirTemp("", "mcp-chrome-")
	cmd := exec.Command(bin, "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run",
		"--disable-background-networking", "--disable-component-update",
		fmt.Sprintf("--remote-debugging-port=%d", port), "--user-data-dir="+profile, "about:blank")
	if err := cmd.Start(); err != nil {
		t.Skip("cannot start Chrome:", err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait(); _ = os.RemoveAll(profile) })
	addr := fmt.Sprintf("127.0.0.1:%d", port)
	for i := 0; i < 150; i++ {
		if resp, err := http.Get("http://" + addr + "/json/version"); err == nil {
			resp.Body.Close()
			return addr
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatal("Chrome did not start")
	return ""
}

func TestTestingTools(t *testing.T) {
	addr := chromeForTest(t)
	page := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprint(w, bridgePage)
	}))
	defer page.Close()
	ws := t.TempDir()
	srv := sandboxd.New(sandboxd.Config{Token: "tok", Workspace: ws, CDPAddr: addr, VNCAddr: "127.0.0.1:1"}, nil)
	ts := httptest.NewServer(srv)
	defer ts.Close()
	defer srv.Close()
	cs := connect(t, &backend{direct: sandbox.Connect(ts.URL, "tok"), handles: map[string]*sandbox.Sandbox{}})

	mustOK := func(name string, args map[string]any, want string) string {
		t.Helper()
		out, isErr := call(t, cs, name, args)
		if isErr || !strings.Contains(out, want) {
			t.Fatalf("%s: error=%v %s", name, isErr, out)
		}
		return out
	}
	mustOK("browser_set_env", map[string]any{"env": map[string]any{"dialogs": "accept", "seed": 1}}, `"dialogs":"accept"`)
	mustOK("recording_start", map[string]any{"name": "fill-name"}, "recording")
	mustOK("browser_navigate", map[string]any{"url": page.URL}, "page:")
	mustOK("browser_agent_status", nil, `"present":true`)
	mustOK("browser_agent_act", map[string]any{"steps": []map[string]any{
		{"ref": "name", "action": "setValue", "args": []any{"张三"}, "expect": map[string]any{"value": "张三"}}}}, `"ok":true`)
	out, isErr := call(t, cs, "browser_agent_act", map[string]any{"steps": []map[string]any{
		{"ref": "name", "action": "setValue", "args": []any{"a"}, "expect": map[string]any{"value": "b"}}}})
	if isErr || !strings.Contains(out, `"ok":false`) {
		t.Fatalf("expect mismatch should report ok=false: %s", out)
	}
	mustOK("recording_stop", nil, "fill-name.json")
	b, err := os.ReadFile(filepath.Join(ws, ".sandbox/replay/cases/fill-name.json"))
	if err != nil || !strings.Contains(string(b), `"setValue"`) || !strings.Contains(string(b), page.URL) {
		t.Fatalf("saved case: %s %v", b, err)
	}
	mustOK("network_status", nil, `"inflight"`)
}
