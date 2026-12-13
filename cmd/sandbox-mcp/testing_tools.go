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

// Tools for the frontend test platform: the kpc agent bridge, the
// deterministic environment, recording and replay.

func addTestingTools(s *mcp.Server, t *tools) {
	mcp.AddTool(s, &mcp.Tool{Name: "browser_agent_status", Description: "Check whether the page exposes window.__AGENT_BRIDGE__ (kpc agent plugin) and how many components it registers."}, t.agentStatus)
	mcp.AddTool(s, &mcp.Tool{Name: "browser_agent_snapshot", Description: "List the page's agent components: ref, kind, label, value, items and the actions each accepts."}, t.agentSnapshot)
	mcp.AddTool(s, &mcp.Tool{Name: "browser_agent_query", Description: "Query agent components, e.g. {\"kind\":\"input\"} or {\"within\":\"计费方式\"} to list a select's options."}, t.agentQuery)
	mcp.AddTool(s, &mcp.Tool{Name: "browser_agent_act", Description: "Run steps through the page's agent bridge, one at a time, waiting for the page to settle after each. " +
		"A step is {ref, action, args, waitFor} as bridge.act takes it, plus optional expect {value|text|exists}. " +
		"Strict mode (default) fails a step whose action returned false, threw, missed its waitFor or expect, or hit a request with no fixture. " +
		"mode=interactive uses real clicks and typing on [data-agent-ref] elements."}, t.agentAct)
	mcp.AddTool(s, &mcp.Tool{Name: "browser_set_env", Description: "Make the page deterministic: {clock: RFC 3339, seed, timezone, locale, viewport: {width,height}, animations: false, dialogs: accept|dismiss, " +
		"network: {mode: live|record|replay|replay-fallthrough, dir, url_filter, ignore}}. Takes effect on the next navigation, or now with reload=true."}, t.setEnv)
	mcp.AddTool(s, &mcp.Tool{Name: "browser_wait_idle", Description: "Wait until no request is in flight, no [data-agent-busy] marker is present and no animation runs."}, t.waitIdle)
	mcp.AddTool(s, &mcp.Tool{Name: "network_status", Description: "Show the network mode, recorded fixtures, requests replay had no fixture for, and counters."}, t.networkStatus)
	mcp.AddTool(s, &mcp.Tool{Name: "recording_start", Description: "Start recording agent steps, clicks, typing and navigations as a replayable test case."}, t.recordStart)
	mcp.AddTool(s, &mcp.Tool{Name: "recording_stop", Description: "Stop recording. Returns the case; with a name it is saved to /workspace/.sandbox/replay/cases/<name>.json."}, t.recordStop)
	mcp.AddTool(s, &mcp.Tool{Name: "replay_run", Description: "Replay saved cases (default: all in /workspace/.sandbox/replay/cases) in a background process. " +
		"Returns the process id and its output so far; read more with process_logs. The JSON report goes to /workspace/.sandbox/replay/reports/."}, t.replayRun)
}

type QueryIn struct {
	SandboxRef
	Query map[string]any `json:"query,omitempty" jsonschema:"bridge.query argument, e.g. {\"kind\":\"select\"} or {\"within\":\"计费方式\"}"`
}

type StepIn struct {
	Ref      string `json:"ref,omitempty" jsonschema:"component ref (data-agent-ref) or label"`
	Action   string `json:"action" jsonschema:"one of the component's actions, e.g. setValue, press, open; or dom.click, dom.type, dom.goto"`
	Args     []any  `json:"args,omitempty"`
	WaitFor  any    `json:"waitFor,omitempty" jsonschema:"e.g. {\"ref\":\"x\",\"value\":\"y\"}, {\"stable\":true}, {\"ms\":300} or \"idle\""`
	Confirm  string `json:"confirm,omitempty"`
	Expect   any    `json:"expect,omitempty" jsonschema:"checked after the step: {value}, {text} or {exists}"`
	Fallback any    `json:"fallback,omitempty" jsonschema:"for dom.* steps: {agent_ref, selector, text, name}"`
}

type ActIn struct {
	SandboxRef
	Steps  []StepIn `json:"steps"`
	Strict *bool    `json:"strict,omitempty" jsonschema:"default true"`
	Mode   string   `json:"mode,omitempty" jsonschema:"semantic (default) or interactive"`
}

type EnvIn struct {
	SandboxRef
	Env    map[string]any `json:"env"`
	Reload bool           `json:"reload,omitempty"`
}

type RecordStartIn struct {
	SandboxRef
	Name string `json:"name,omitempty" jsonschema:"case name (letters, digits, . _ -); needed to save it"`
}

type RecordStopIn struct {
	SandboxRef
	Save *bool `json:"save,omitempty" jsonschema:"default true when the recording has a name"`
}

type ReplayIn struct {
	SandboxRef
	Cases  []string `json:"cases,omitempty" jsonschema:"case files or directories; default /workspace/.sandbox/replay/cases"`
	Repeat int      `json:"repeat,omitempty" jsonschema:"runs per case, to check stability (default 1)"`
	Mode   string   `json:"mode,omitempty" jsonschema:"semantic (default) or interactive"`
	Strict *bool    `json:"strict,omitempty" jsonschema:"default true"`
}

func raw(v any) json.RawMessage {
	if v == nil {
		return nil
	}
	b, _ := json.Marshal(v)
	return b
}

func (t *tools) agentStatus(ctx context.Context, _ *mcp.CallToolRequest, in SandboxRef) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	v, err := sb.AgentStatus(ctx)
	if err != nil {
		return nil, nil, err
	}
	return text(string(v)), nil, nil
}

func (t *tools) agentSnapshot(ctx context.Context, _ *mcp.CallToolRequest, in SandboxRef) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	v, err := sb.AgentSnapshot(ctx)
	if err != nil {
		return nil, nil, err
	}
	return text(clip(string(v), 50000)), nil, nil
}

func (t *tools) agentQuery(ctx context.Context, _ *mcp.CallToolRequest, in QueryIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	v, err := sb.AgentQuery(ctx, in.Query)
	if err != nil {
		return nil, nil, err
	}
	return text(clip(string(v), 50000)), nil, nil
}

func (t *tools) agentAct(ctx context.Context, _ *mcp.CallToolRequest, in ActIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	steps := make([]sandbox.AgentStep, 0, len(in.Steps))
	for _, s := range in.Steps {
		st := sandbox.AgentStep{Ref: s.Ref, Action: s.Action, WaitFor: raw(s.WaitFor), Confirm: s.Confirm,
			Expect: raw(s.Expect), Fallback: raw(s.Fallback)}
		for _, a := range s.Args {
			st.Args = append(st.Args, raw(a))
		}
		steps = append(steps, st)
	}
	v, err := sb.AgentAct(ctx, steps, sandbox.ActOptions{Strict: in.Strict, Mode: in.Mode})
	if err != nil {
		return nil, nil, err
	}
	return text(clip(string(v), 50000)), nil, nil
}

func (t *tools) setEnv(ctx context.Context, _ *mcp.CallToolRequest, in EnvIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	v, err := sb.SetEnv(ctx, raw(in.Env), in.Reload)
	if err != nil {
		return nil, nil, err
	}
	return text(string(v)), nil, nil
}

func (t *tools) waitIdle(ctx context.Context, _ *mcp.CallToolRequest, in SandboxRef) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	v, err := sb.WaitIdle(ctx, 0)
	if err != nil {
		return nil, nil, err
	}
	return text(string(v)), nil, nil
}

func (t *tools) networkStatus(ctx context.Context, _ *mcp.CallToolRequest, in SandboxRef) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	v, err := sb.Network(ctx)
	if err != nil {
		return nil, nil, err
	}
	return text(clip(string(v), 50000)), nil, nil
}

func (t *tools) recordStart(ctx context.Context, _ *mcp.CallToolRequest, in RecordStartIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	if err := sb.StartRecording(ctx, in.Name); err != nil {
		return nil, nil, err
	}
	return text("recording; act on the page, then call recording_stop"), nil, nil
}

func (t *tools) recordStop(ctx context.Context, _ *mcp.CallToolRequest, in RecordStopIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	save := in.Save == nil || *in.Save
	v, err := sb.StopRecording(ctx, save)
	if err != nil {
		return nil, nil, err
	}
	return text(clip(string(v), 50000)), nil, nil
}

func (t *tools) replayRun(ctx context.Context, _ *mcp.CallToolRequest, in ReplayIn) (*mcp.CallToolResult, any, error) {
	sb, err := t.b.get(ctx, in.SandboxID)
	if err != nil {
		return nil, nil, err
	}
	args := []string{"sandboxd", "replay"}
	if in.Repeat > 1 {
		args = append(args, fmt.Sprintf("-repeat=%d", in.Repeat))
	}
	if in.Mode != "" {
		args = append(args, "-mode="+in.Mode)
	}
	if in.Strict != nil {
		args = append(args, fmt.Sprintf("-strict=%t", *in.Strict))
	}
	for _, c := range in.Cases {
		if strings.HasPrefix(c, "-") {
			return nil, nil, fmt.Errorf("case path %q must not start with '-'", c)
		}
	}
	args = append(args, in.Cases...)
	p, err := sb.Start(ctx, sandbox.Command{Args: args})
	if err != nil {
		return nil, nil, err
	}
	select {
	case <-ctx.Done():
	case <-time.After(3 * time.Second):
	}
	logs, err := sb.ProcessLogs(ctx, p.ID, 0)
	if err != nil {
		return nil, nil, err
	}
	return textf("replay process %s (%s)\n%s", p.ID, logs.Status, clip(logs.Text(), 20000)), nil, nil
}
