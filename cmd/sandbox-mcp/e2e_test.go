package main

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/h-yu-u/sandbox-agent/pkg/sandbox"
)

// TestPlatformE2E drives the real binary over stdio against a running
// platform: SANDBOX_E2E_API_URL=http://127.0.0.1:8080 SANDBOX_E2E_API_KEY=sk_...
func TestPlatformE2E(t *testing.T) {
	api, key := os.Getenv("SANDBOX_E2E_API_URL"), os.Getenv("SANDBOX_E2E_API_KEY")
	if api == "" || key == "" {
		t.Skip("SANDBOX_E2E_API_URL / SANDBOX_E2E_API_KEY not set")
	}
	bin := t.TempDir() + "/sandbox-mcp"
	if out, err := exec.Command("go", "build", "-o", bin, ".").CombinedOutput(); err != nil {
		t.Fatalf("build: %v\n%s", err, out)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	cmd := exec.Command(bin)
	cmd.Env = append(os.Environ(), "SANDBOX_API_URL="+api, "SANDBOX_API_KEY="+key)
	cmd.Stderr = os.Stderr
	cs, err := mcp.NewClient(&mcp.Implementation{Name: "e2e"}, nil).Connect(ctx, &mcp.CommandTransport{Command: cmd}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer cs.Close()

	out, isErr := call(t, cs, "create_sandbox", map[string]any{"metadata": map[string]any{"suite": "mcp-e2e"}})
	if isErr {
		t.Fatal(out)
	}
	var created struct {
		ID         string `json:"sandbox_id"`
		DesktopURL string `json:"desktop_url"`
	}
	if err := json.Unmarshal([]byte(out), &created); err != nil || created.ID == "" || !strings.Contains(created.DesktopURL, "vnc.html") {
		t.Fatalf("create_sandbox: %v %s", err, out)
	}
	defer sandbox.NewClient(api, key).Delete(context.Background(), created.ID)
	t.Logf("sandbox %s", created.ID)

	if out, isErr := call(t, cs, "run_command", map[string]any{"command": "whoami && pwd"}); isErr || !strings.Contains(out, "agent") || !strings.Contains(out, "/workspace") {
		t.Fatalf("run_command: %s", out)
	}
	call(t, cs, "write_file", map[string]any{"path": "site/index.html", "content": `<title>MCP e2e</title><h1>Hi</h1><button onclick="document.querySelector('h1').textContent='Clicked'">Press me</button><input aria-label="Name">`})
	if out, isErr := call(t, cs, "start_process", map[string]any{"command": "python3 -m http.server 4321", "cwd": "site", "name": "web", "wait_s": 1.5}); isErr {
		t.Fatal(out)
	}
	if out, _ := call(t, cs, "list_ports", nil); !strings.Contains(out, "4321") {
		t.Fatalf("list_ports: %s", out)
	}
	if out, _ := call(t, cs, "browser_navigate", map[string]any{"url": "localhost:4321"}); !strings.Contains(out, "MCP e2e") {
		t.Fatalf("navigate: %s", out)
	}
	snap, _ := call(t, cs, "browser_snapshot", nil)
	ref := ""
	for _, line := range strings.Split(snap, "\n") {
		if strings.Contains(line, `button "Press me"`) {
			if i := strings.Index(line, "[ref="); i >= 0 {
				ref = strings.TrimSuffix(line[i+5:], "]")
			}
		}
	}
	if ref == "" {
		t.Fatalf("no button ref in snapshot:\n%s", snap)
	}
	call(t, cs, "browser_click", map[string]any{"ref": ref})
	if out, _ := call(t, cs, "browser_evaluate", map[string]any{"expression": "document.querySelector('h1').textContent"}); out != `"Clicked"` {
		t.Fatalf("after click: %s", out)
	}
	call(t, cs, "browser_type", map[string]any{"selector": "input", "text": "Ada"})
	if out, _ := call(t, cs, "browser_evaluate", map[string]any{"expression": "document.querySelector('input').value"}); out != `"Ada"` {
		t.Fatalf("after type: %s", out)
	}
	res, err := cs.CallTool(ctx, &mcp.CallToolParams{Name: "browser_screenshot"})
	if err != nil || res.IsError || len(res.Content) != 1 {
		t.Fatalf("screenshot: %v %+v", err, res)
	}
	if img, ok := res.Content[0].(*mcp.ImageContent); !ok || img.MIMEType != "image/png" || len(img.Data) < 1000 {
		t.Fatalf("screenshot content: %T", res.Content[0])
	}

	preview, _ := call(t, cs, "get_preview_url", map[string]any{"port": 4321})
	if !strings.Contains(preview, "4321-"+created.ID) {
		t.Fatalf("preview url: %s", preview)
	}
	resp, err := sandbox.DefaultHTTPClient.Get(preview)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if !strings.Contains(string(body), "MCP e2e") {
		t.Fatalf("preview body: %d %s", resp.StatusCode, body)
	}

	if out, _ := call(t, cs, "list_sandboxes", nil); !strings.Contains(out, created.ID) {
		t.Fatalf("list_sandboxes: %s", out)
	}
	if out, isErr := call(t, cs, "delete_sandbox", map[string]any{"sandbox_id": created.ID}); isErr {
		t.Fatal(out)
	}
}
