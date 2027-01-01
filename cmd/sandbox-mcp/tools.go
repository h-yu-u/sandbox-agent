package main

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/h-yu-u/sandbox-agent/pkg/sandbox"
)

const instructions = `This server gives you a Linux sandbox (Ubuntu, user "agent" with sudo, workspace /workspace)
with a real Chromium browser. Use run_command for builds and tests, start_process for dev servers,
then browser_navigate to http://localhost:<port> and browser_snapshot to see the page; act on
elements with the [ref=eN] values from the snapshot. get_preview_url gives a link a human can open.
In platform mode a sandbox is created on first use; sandbox_id is optional on every tool.

Pages built with the kpc agent plugin expose window.__AGENT_BRIDGE__ (browser_agent_status says so).
On those pages prefer browser_agent_snapshot / browser_agent_query / browser_agent_act: they address
components by stable ref or label instead of eN refs. To turn a session into a replayable test:
browser_set_env (clock, seed, dialogs, network record), recording_start, do the flow,
recording_stop, then replay_run.`

// NewServer builds the MCP server with all sandbox tools.
func NewServer(b *backend) *mcp.Server {
	s := mcp.NewServer(&mcp.Implementation{Name: "sandbox-agent", Title: "Agent sandbox", Version: version},
		&mcp.ServerOptions{Instructions: instructions})
	t := &tools{b: b}

	if b.client != nil {
		mcp.AddTool(s, &mcp.Tool{Name: "create_sandbox", Description: "Create a new sandbox and make it the default for later calls. Returns its id and the URLs a human can open (desktop/VNC, IDE)."}, t.createSandbox)
		mcp.AddTool(s, &mcp.Tool{Name: "list_sandboxes", Description: "List this organization's sandboxes."}, t.listSandboxes)
		mcp.AddTool(s, &mcp.Tool{Name: "delete_sandbox", Description: "Delete a sandbox and its workspace. Cannot be undone."}, t.deleteSandbox)
	}
	mcp.AddTool(s, &mcp.Tool{Name: "run_command", Description: "Run a shell command (bash -lc) to completion and return exit code, stdout and stderr. Use start_process for servers and other long-running commands."}, t.runCommand)
	mcp.AddTool(s, &mcp.Tool{Name: "start_process", Description: "Start a long-running background process (dev server, watcher). Returns its id; read output with process_logs."}, t.startProcess)
	mcp.AddTool(s, &mcp.Tool{Name: "process_logs", Description: "Read a background process's output since offset (0 = everything kept), plus its status and exit code."}, t.processLogs)
	mcp.AddTool(s, &mcp.Tool{Name: "list_processes", Description: "List background processes."}, t.listProcesses)
	mcp.AddTool(s, &mcp.Tool{Name: "kill_process", Description: "Stop a background process and its children."}, t.killProcess)
	mcp.AddTool(s, &mcp.Tool{Name: "read_file", Description: "Read a text file. Relative paths are under /workspace."}, t.readFile)
	mcp.AddTool(s, &mcp.Tool{Name: "write_file", Description: "Write a file (parents are created, existing content is replaced)."}, t.writeFile)
	mcp.AddTool(s, &mcp.Tool{Name: "edit_file", Description: "Replace exactly one occurrence of old_text with new_text in a file."}, t.editFile)
	mcp.AddTool(s, &mcp.Tool{Name: "list_files", Description: "List a directory (recursive skips node_modules, .git, .venv)."}, t.listFiles)
	mcp.AddTool(s, &mcp.Tool{Name: "list_ports", Description: "List TCP ports that programs in the sandbox listen on."}, t.listPorts)
	mcp.AddTool(s, &mcp.Tool{Name: "get_preview_url", Description: "Get a URL a human can open in their own browser to see a port served in the sandbox."}, t.previewURL)
	mcp.AddTool(s, &mcp.Tool{Name: "browser_navigate", Description: "Open a URL in the sandbox's Chromium and wait for it to load. localhost URLs reach servers in the sandbox."}, t.navigate)
	mcp.AddTool(s, &mcp.Tool{Name: "browser_snapshot", Description: "Get the current page's accessibility tree as text. Elements carry [ref=eN] markers to pass to other browser tools."}, t.snapshot)
	mcp.AddTool(s, &mcp.Tool{Name: "browser_click", Description: "Click an element by ref (from browser_snapshot), CSS selector, or x/y viewport coordinates."}, t.click)
	mcp.AddTool(s, &mcp.Tool{Name: "browser_type", Description: "Type text into an element (or the focused one). clear empties it first, submit presses Enter."}, t.typeText)
	mcp.AddTool(s, &mcp.Tool{Name: "browser_press", Description: "Press keys, e.g. [\"Control+a\", \"Backspace\", \"Enter\", \"Tab\", \"ArrowDown\"]."}, t.press)
	mcp.AddTool(s, &mcp.Tool{Name: "browser_scroll", Description: "Scroll the page (or an element) by dy pixels (default 600 down)."}, t.scroll)
	mcp.AddTool(s, &mcp.Tool{Name: "browser_evaluate", Description: "Evaluate a JavaScript expression in the page and return its JSON value (promises are awaited)."}, t.evaluate)
	mcp.AddTool(s, &mcp.Tool{Name: "browser_screenshot", Description: "Take a screenshot of the page."}, t.screenshot)
	addTestingTools(s, t)
	return s
}

type tools struct{ b *backend }

// ---- inputs ----

type SandboxRef struct {
	SandboxID string `json:"sandbox_id,omitempty" jsonschema:"sandbox to use; defaults to the last created or used one"`
}

type CreateIn struct {
	Template    string            `json:"template,omitempty" jsonschema:"template name; see the platform's templates"`
	IdleTimeout int               `json:"idle_timeout_s,omitempty" jsonschema:"pause the sandbox after this many idle seconds"`
	Env         map[string]string `json:"env,omitempty" jsonschema:"environment variables"`
	Metadata    map[string]string `json:"metadata,omitempty"`
}

type DeleteIn struct {
	SandboxID string `json:"sandbox_id" jsonschema:"sandbox to delete"`
}

type RunIn struct {
	SandboxRef
	Command   string            `json:"command" jsonschema:"shell command, run with bash -lc"`
	Cwd       string            `json:"cwd,omitempty" jsonschema:"working directory (default /workspace)"`
	Env       map[string]string `json:"env,omitempty"`
	TimeoutS  int               `json:"timeout_s,omitempty" jsonschema:"kill after this many seconds (default 600)"`
	Stdin     string            `json:"stdin,omitempty"`
	MaxOutput int               `json:"max_output_chars,omitempty" jsonschema:"truncate stdout and stderr to this many characters each (default 20000)"`
}

type StartIn struct {
	SandboxRef
	Command string            `json:"command" jsonschema:"shell command, run with bash -lc"`
	Name    string            `json:"name,omitempty" jsonschema:"optional name to refer to the process by"`
	Cwd     string            `json:"cwd,omitempty"`
	Env     map[string]string `json:"env,omitempty"`
	WaitS   float64           `json:"wait_s,omitempty" jsonschema:"seconds to wait before returning the first output (default 2)"`
}

type ProcIn struct {
	SandboxRef
	ID string `json:"id" jsonschema:"process id or name"`
}

type LogsIn struct {
	SandboxRef
	ID       string `json:"id" jsonschema:"process id or name"`
	Offset   int64  `json:"offset,omitempty" jsonschema:"byte offset to read from (use next_offset from the last call)"`
	MaxChars int    `json:"max_chars,omitempty" jsonschema:"return at most the last this many characters (default 20000)"`
}

type KillIn struct {
	SandboxRef
	ID     string `json:"id" jsonschema:"process id or name"`
	Signal string `json:"signal,omitempty" jsonschema:"TERM (default), KILL, INT or HUP"`
}

type PathIn struct {
	SandboxRef
	Path string `json:"path"`
}

type ReadIn struct {
	SandboxRef
	Path     string `json:"path"`
	MaxChars int    `json:"max_chars,omitempty" jsonschema:"truncate to this many characters (default 100000)"`
}

type WriteIn struct {
	SandboxRef
	Path    string `json:"path"`
	Content string `json:"content"`
}

type EditIn struct {
	SandboxRef
	Path    string `json:"path"`
	OldText string `json:"old_text" jsonschema:"text to replace; must occur exactly once"`
	NewText string `json:"new_text"`
}

type ListIn struct {
	SandboxRef
	Path      string `json:"path,omitempty" jsonschema:"directory (default /workspace)"`
	Recursive bool   `json:"recursive,omitempty"`
	MaxDepth  int    `json:"max_depth,omitempty"`
}

type PortIn struct {
	SandboxRef
	Port int `json:"port"`
}

type NavIn struct {
	SandboxRef
	URL string `json:"url"`
}

type TargetIn struct {
	SandboxRef
	Ref      string   `json:"ref,omitempty" jsonschema:"element ref from browser_snapshot, e.g. e12"`
	Selector string   `json:"selector,omitempty" jsonschema:"CSS selector"`
	X        *float64 `json:"x,omitempty"`
	Y        *float64 `json:"y,omitempty"`
}

func (t TargetIn) target() sandbox.Target {
	return sandbox.Target{Ref: t.Ref, Selector: t.Selector, X: t.X, Y: t.Y}
}

type TypeIn struct {
	TargetIn
	Text   string `json:"text"`
	Clear  bool   `json:"clear,omitempty"`
	Submit bool   `json:"submit,omitempty"`
}

type PressIn struct {
	SandboxRef
	Keys []string `json:"keys"`
}

type ScrollIn struct {
	TargetIn
	DX float64 `json:"dx,omitempty"`
	DY float64 `json:"dy,omitempty"`
}

type EvalIn struct {
	SandboxRef
	Expression string `json:"expression"`
}

type ShotIn struct {
	SandboxRef
	FullPage bool `json:"full_page,omitempty"`
}

// ---- helpers ----

func text(s string) *mcp.CallToolResult {
	return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: s}}}
}

func textf(format string, args ...any) *mcp.CallToolResult { return text(fmt.Sprintf(format, args...)) }

func jsonText(v any) *mcp.CallToolResult {
	b, _ := json.MarshalIndent(v, "", "  ")
	return text(string(b))
}

func clip(s string, max int) string {
	if max <= 0 || len(s) <= max {
		return s
	}
	return fmt.Sprintf("[... %d characters cut ...]\n", len(s)-max) + s[len(s)-max:]
}

func pageLine(p sandbox.PageInfo) string { return fmt.Sprintf("page: %s (%s)", p.URL, p.Title) }

// ---- lifecycle ----

func (t *tools) createSandbox(ctx context.Context, _ *mcp.CallToolRequest, in CreateIn) (*mcp.CallToolResult, any, error) {
	info, urls, err := t.b.createSandbox(ctx, sandbox.CreateOptions{Template: in.Template, IdleTimeout: in.IdleTimeout, Env: in.Env, Metadata: in.Metadata})
	if err != nil {
		return nil, nil, err
	}
	return jsonText(map[string]any{"sandbox_id": info.ID, "state": info.State, "image": info.Image,
		"desktop_url": urls.VNC, "ide_url": urls.IDE}), nil, nil
}

func (t *tools) listSandboxes(ctx context.Context, _ *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, any, error) {
	list, err := t.b.client.List(ctx)
	if err != nil {
		return nil, nil, err
	}
	out := make([]map[string]any, 0, len(list))
	for _, s := range list {
		out = append(out, map[string]any{"sandbox_id": s.ID, "state": s.State, "template": s.Template,
			"created_at": s.CreatedAt.Format(time.RFC3339), "metadata": s.Metadata})
	}
	return jsonText(out), nil, nil
}

func (t *tools) deleteSandbox(ctx context.Context, _ *mcp.CallToolRequest, in DeleteIn) (*mcp.CallToolResult, any, error) {
	if in.SandboxID == "" {
		return nil, nil, fmt.Errorf("sandbox_id is required")
	}
	if err := t.b.client.Delete(ctx, in.SandboxID); err != nil {
		return nil, nil, err
	}
	t.b.forget(in.SandboxID)
	return textf("deleted %s", in.SandboxID), nil, nil
}

// ---- commands ----

func (t *tools) runCommand(ctx context.Context, _ *mcp.CallToolRequest, in RunIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	timeout := in.TimeoutS
	if timeout <= 0 {
		timeout = 600
	}
	res, err := sb.Run(ctx, sandbox.Command{Cmd: in.Command, Cwd: in.Cwd, Env: in.Env, Stdin: in.Stdin, TimeoutMS: timeout * 1000})
	if err != nil {
		return nil, nil, err
	}
	max := in.MaxOutput
	if max <= 0 {
		max = 20000
	}
	var b strings.Builder
	fmt.Fprintf(&b, "exit_code: %d (%.1fs)", res.ExitCode, float64(res.DurationMS)/1000)
	if res.TimedOut {
		b.WriteString(" TIMED OUT")
	}
	if res.Stdout != "" {
		b.WriteString("\n--- stdout ---\n" + clip(res.Stdout, max))
	}
	if res.Stderr != "" {
		b.WriteString("\n--- stderr ---\n" + clip(res.Stderr, max))
	}
	r := text(b.String())
	r.IsError = res.ExitCode != 0
	return r, nil, nil
}

func (t *tools) startProcess(ctx context.Context, _ *mcp.CallToolRequest, in StartIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	p, err := sb.Start(ctx, sandbox.Command{Cmd: in.Command, Name: in.Name, Cwd: in.Cwd, Env: in.Env})
	if err != nil {
		return nil, nil, err
	}
	wait := in.WaitS
	if wait <= 0 {
		wait = 2
	}
	select {
	case <-ctx.Done():
	case <-time.After(time.Duration(wait * float64(time.Second))):
	}
	logs, err := sb.ProcessLogs(ctx, p.ID, 0)
	if err != nil {
		return nil, nil, err
	}
	status := logs.Status
	if logs.ExitCode != nil {
		status += fmt.Sprintf(" (exit code %d)", *logs.ExitCode)
	}
	return textf("process %s (pid %d) %s\nnext_offset: %d\n--- output ---\n%s", p.ID, p.PID, status, logs.NextOffset, clip(logs.Text(), 20000)), nil, nil
}

func (t *tools) processLogs(ctx context.Context, _ *mcp.CallToolRequest, in LogsIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	logs, err := sb.ProcessLogs(ctx, in.ID, in.Offset)
	if err != nil {
		return nil, nil, err
	}
	max := in.MaxChars
	if max <= 0 {
		max = 20000
	}
	status := logs.Status
	if logs.ExitCode != nil {
		status += fmt.Sprintf(" (exit code %d)", *logs.ExitCode)
	}
	return textf("status: %s\nnext_offset: %d\n--- output ---\n%s", status, logs.NextOffset, clip(logs.Text(), max)), nil, nil
}

func (t *tools) listProcesses(ctx context.Context, _ *mcp.CallToolRequest, in SandboxRef) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	ps, err := sb.Processes(ctx)
	if err != nil {
		return nil, nil, err
	}
	out := make([]map[string]any, 0, len(ps))
	for _, p := range ps {
		m := map[string]any{"id": p.ID, "pid": p.PID, "status": p.Status, "command": p.Spec.Cmd}
		if p.Name != "" {
			m["name"] = p.Name
		}
		if p.ExitCode != nil {
			m["exit_code"] = *p.ExitCode
		}
		out = append(out, m)
	}
	return jsonText(out), nil, nil
}

func (t *tools) killProcess(ctx context.Context, _ *mcp.CallToolRequest, in KillIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	if err := sb.KillProcess(ctx, in.ID, in.Signal); err != nil {
		return nil, nil, err
	}
	return textf("signalled %s", in.ID), nil, nil
}

// ---- files ----

func (t *tools) readFile(ctx context.Context, _ *mcp.CallToolRequest, in ReadIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	data, err := sb.ReadFile(ctx, in.Path)
	if err != nil {
		return nil, nil, err
	}
	max := in.MaxChars
	if max <= 0 {
		max = 100000
	}
	s := string(data)
	if len(s) > max {
		s = s[:max] + fmt.Sprintf("\n[... %d more characters ...]", len(s)-max)
	}
	return text(s), nil, nil
}

func (t *tools) writeFile(ctx context.Context, _ *mcp.CallToolRequest, in WriteIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	if err := sb.WriteFile(ctx, in.Path, []byte(in.Content)); err != nil {
		return nil, nil, err
	}
	return textf("wrote %d bytes to %s", len(in.Content), in.Path), nil, nil
}

func (t *tools) editFile(ctx context.Context, _ *mcp.CallToolRequest, in EditIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	data, err := sb.ReadFile(ctx, in.Path)
	if err != nil {
		return nil, nil, err
	}
	s := string(data)
	switch n := strings.Count(s, in.OldText); {
	case in.OldText == "":
		return nil, nil, fmt.Errorf("old_text is empty")
	case n == 0:
		return nil, nil, fmt.Errorf("old_text not found in %s", in.Path)
	case n > 1:
		return nil, nil, fmt.Errorf("old_text occurs %d times in %s; include more context", n, in.Path)
	}
	if err := sb.WriteFile(ctx, in.Path, []byte(strings.Replace(s, in.OldText, in.NewText, 1))); err != nil {
		return nil, nil, err
	}
	return textf("edited %s", in.Path), nil, nil
}

func (t *tools) listFiles(ctx context.Context, _ *mcp.CallToolRequest, in ListIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	path := in.Path
	if path == "" {
		path = "/workspace"
	}
	entries, truncated, err := sb.ListFiles(ctx, path, in.Recursive, in.MaxDepth)
	if err != nil {
		return nil, nil, err
	}
	var b strings.Builder
	for _, e := range entries {
		if e.Type == "dir" {
			fmt.Fprintf(&b, "%s/\n", e.Path)
		} else {
			fmt.Fprintf(&b, "%s  (%d bytes)\n", e.Path, e.Size)
		}
	}
	if truncated {
		b.WriteString("[listing truncated]\n")
	}
	if b.Len() == 0 {
		b.WriteString("(empty)")
	}
	return text(b.String()), nil, nil
}

// ---- ports ----

func (t *tools) listPorts(ctx context.Context, _ *mcp.CallToolRequest, in SandboxRef) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	ports, err := sb.Ports(ctx)
	if err != nil {
		return nil, nil, err
	}
	return jsonText(ports), nil, nil
}

func (t *tools) previewURL(ctx context.Context, _ *mcp.CallToolRequest, in PortIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	u, err := sb.PreviewURL(ctx, in.Port)
	if err != nil {
		return nil, nil, err
	}
	return text(u), nil, nil
}

// ---- browser ----

func (t *tools) navigate(ctx context.Context, _ *mcp.CallToolRequest, in NavIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	p, err := sb.Goto(ctx, in.URL)
	if err != nil {
		return nil, nil, err
	}
	note := ""
	if !p.Loaded {
		note = " (still loading)"
	}
	return text(pageLine(p) + note + "\nCall browser_snapshot to read the page."), nil, nil
}

func (t *tools) snapshot(ctx context.Context, _ *mcp.CallToolRequest, in SandboxRef) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	s, err := sb.Snapshot(ctx)
	if err != nil {
		return nil, nil, err
	}
	return text(s), nil, nil
}

func (t *tools) click(ctx context.Context, _ *mcp.CallToolRequest, in TargetIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	p, err := sb.Click(ctx, in.target())
	if err != nil {
		return nil, nil, err
	}
	return text("clicked; " + pageLine(p)), nil, nil
}

func (t *tools) typeText(ctx context.Context, _ *mcp.CallToolRequest, in TypeIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	p, err := sb.Type(ctx, sandbox.TypeOptions{Target: in.target(), Text: in.Text, Clear: in.Clear, Submit: in.Submit})
	if err != nil {
		return nil, nil, err
	}
	return text("typed; " + pageLine(p)), nil, nil
}

func (t *tools) press(ctx context.Context, _ *mcp.CallToolRequest, in PressIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	p, err := sb.Press(ctx, in.Keys...)
	if err != nil {
		return nil, nil, err
	}
	return text("pressed; " + pageLine(p)), nil, nil
}

func (t *tools) scroll(ctx context.Context, _ *mcp.CallToolRequest, in ScrollIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	p, err := sb.Scroll(ctx, in.target(), in.DX, in.DY)
	if err != nil {
		return nil, nil, err
	}
	return text("scrolled; " + pageLine(p)), nil, nil
}

func (t *tools) evaluate(ctx context.Context, _ *mcp.CallToolRequest, in EvalIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	v, err := sb.Eval(ctx, in.Expression)
	if err != nil {
		return nil, nil, err
	}
	return text(clip(string(v), 50000)), nil, nil
}

func (t *tools) screenshot(ctx context.Context, _ *mcp.CallToolRequest, in ShotIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	img, mime, err := sb.Screenshot(ctx, in.FullPage, 0)
	if err != nil {
		return nil, nil, err
	}
	return &mcp.CallToolResult{Content: []mcp.Content{&mcp.ImageContent{Data: img, MIMEType: mime}}}, nil, nil
}
