package main

import (
	"context"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/h-yu-u/sandbox-agent/internal/sandboxd"
	"github.com/h-yu-u/sandbox-agent/pkg/sandbox"
)

func connect(t *testing.T, b *backend) *mcp.ClientSession {
	t.Helper()
	ctx := context.Background()
	st, ct := mcp.NewInMemoryTransports()
	ss, err := NewServer(b).Connect(ctx, st, nil)
	if err != nil {
		t.Fatal(err)
	}
	cs, err := mcp.NewClient(&mcp.Implementation{Name: "test"}, nil).Connect(ctx, ct, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cs.Close(); ss.Close() })
	return cs
}

func call(t *testing.T, cs *mcp.ClientSession, name string, args map[string]any) (string, bool) {
	t.Helper()
	res, err := cs.CallTool(context.Background(), &mcp.CallToolParams{Name: name, Arguments: args})
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	var b strings.Builder
	for _, c := range res.Content {
		if tc, ok := c.(*mcp.TextContent); ok {
			b.WriteString(tc.Text)
		}
	}
	return b.String(), res.IsError
}

func TestDirectMode(t *testing.T) {
	ws := t.TempDir()
	srv := sandboxd.New(sandboxd.Config{Token: "tok", Workspace: ws, CDPAddr: "127.0.0.1:1", VNCAddr: "127.0.0.1:1"}, nil)
	ts := httptest.NewServer(srv)
	defer ts.Close()
	defer srv.Close()

	cs := connect(t, &backend{direct: sandbox.Connect(ts.URL, "tok"), handles: map[string]*sandbox.Sandbox{}})

	tl, err := cs.ListTools(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	names := map[string]bool{}
	for _, tool := range tl.Tools {
		names[tool.Name] = true
	}
	for _, n := range []string{"run_command", "browser_snapshot", "edit_file", "get_preview_url",
		"browser_agent_act", "browser_set_env", "recording_start", "recording_stop", "replay_run"} {
		if !names[n] {
			t.Errorf("missing tool %s", n)
		}
	}
	if names["create_sandbox"] {
		t.Error("create_sandbox should only exist in platform mode")
	}

	if out, isErr := call(t, cs, "write_file", map[string]any{"path": "a/hello.txt", "content": "hello world\n"}); isErr {
		t.Fatal(out)
	}
	if out, _ := call(t, cs, "edit_file", map[string]any{"path": "a/hello.txt", "old_text": "world", "new_text": "mcp"}); !strings.Contains(out, "edited") {
		t.Fatal(out)
	}
	if out, _ := call(t, cs, "read_file", map[string]any{"path": "a/hello.txt"}); out != "hello mcp\n" {
		t.Fatalf("read_file = %q", out)
	}
	if b, _ := os.ReadFile(ws + "/a/hello.txt"); string(b) != "hello mcp\n" {
		t.Fatalf("on disk = %q", b)
	}
	if out, _ := call(t, cs, "list_files", map[string]any{"path": ws, "recursive": true}); !strings.Contains(out, "hello.txt") {
		t.Fatal(out)
	}
	if out, isErr := call(t, cs, "edit_file", map[string]any{"path": "a/hello.txt", "old_text": "nope", "new_text": "x"}); !isErr {
		t.Fatalf("edit of missing text should fail: %s", out)
	}

	out, isErr := call(t, cs, "run_command", map[string]any{"command": "echo out; echo err >&2; exit 3"})
	if !isErr || !strings.Contains(out, "exit_code: 3") || !strings.Contains(out, "out") || !strings.Contains(out, "err") {
		t.Fatalf("run_command: %v %s", isErr, out)
	}

	out, _ = call(t, cs, "start_process", map[string]any{"command": "for i in 1 2 3; do echo tick$i; sleep 0.1; done; sleep 30", "name": "ticker", "wait_s": 0.3})
	if !strings.Contains(out, "running") {
		t.Fatalf("start_process: %s", out)
	}
	// Output arrives over time (a login shell can be slow to start on CI).
	for deadline := time.Now().Add(10 * time.Second); ; {
		out, _ = call(t, cs, "process_logs", map[string]any{"id": "ticker"})
		if strings.Contains(out, "tick3") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("process_logs never showed tick3: %s", out)
		}
		time.Sleep(100 * time.Millisecond)
	}
	if out, _ := call(t, cs, "list_processes", nil); !strings.Contains(out, "ticker") {
		t.Fatal(out)
	}
	if out, _ := call(t, cs, "process_logs", map[string]any{"id": "ticker"}); !strings.Contains(out, "tick1") || !strings.Contains(out, "running") {
		t.Fatal(out)
	}
	call(t, cs, "kill_process", map[string]any{"id": "ticker"})
	deadline := time.Now().Add(10 * time.Second)
	for {
		out, _ := call(t, cs, "process_logs", map[string]any{"id": "ticker", "offset": 1 << 20})
		if strings.Contains(out, "exited") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("not killed: %s", out)
		}
		time.Sleep(100 * time.Millisecond)
	}
	if out, _ := call(t, cs, "get_preview_url", map[string]any{"port": 3000}); !strings.HasPrefix(out, ts.URL+"/proxy/3000/?token=") {
		t.Fatal(out)
	}
	// No browser in this test: the error must come back as a tool error.
	if _, isErr := call(t, cs, "browser_snapshot", nil); !isErr {
		t.Fatal("browser_snapshot without Chromium should be a tool error")
	}
}
