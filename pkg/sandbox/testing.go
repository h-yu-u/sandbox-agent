package sandbox

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
)

// Test-platform calls: the kpc agent bridge channel, the deterministic
// environment, network fixtures and recording. Results are returned as raw
// JSON; see docs/replay.md for their shapes.

// AgentStep is one step for AgentAct. Ref, Action, Args, WaitFor and
// Confirm go to the page's bridge.act unchanged.
type AgentStep struct {
	Ref      string            `json:"ref,omitempty"`
	Action   string            `json:"action"`
	Args     []json.RawMessage `json:"args,omitempty"`
	WaitFor  json.RawMessage   `json:"waitFor,omitempty"`
	Confirm  string            `json:"confirm,omitempty"`
	Kind     string            `json:"kind,omitempty"`
	Label    string            `json:"label,omitempty"`
	Expect   json.RawMessage   `json:"expect,omitempty"`
	Fallback json.RawMessage   `json:"fallback,omitempty"`
}

// ActOptions: Strict defaults to true; Mode is "semantic" or "interactive".
type ActOptions struct {
	Strict        *bool  `json:"strict,omitempty"`
	Mode          string `json:"mode,omitempty"`
	IdleTimeoutMS int    `json:"idle_timeout_ms,omitempty"`
}

// AgentStatus says whether the page exposes window.__AGENT_BRIDGE__.
func (s *Sandbox) AgentStatus(ctx context.Context) (json.RawMessage, error) {
	var out json.RawMessage
	err := s.do(ctx, "GET", "/browser/agent/status", nil, &out)
	return out, err
}

// AgentSnapshot returns bridge.snapshot().
func (s *Sandbox) AgentSnapshot(ctx context.Context) (json.RawMessage, error) {
	var out struct {
		Components json.RawMessage `json:"components"`
	}
	err := s.do(ctx, "GET", "/browser/agent/snapshot", nil, &out)
	return out.Components, err
}

// AgentQuery returns bridge.query(q), e.g. {"kind":"input"} or {"within":"计费方式"}.
func (s *Sandbox) AgentQuery(ctx context.Context, q any) (json.RawMessage, error) {
	if q == nil {
		q = map[string]any{}
	}
	var out struct {
		Results json.RawMessage `json:"results"`
	}
	err := s.do(ctx, "POST", "/browser/agent/query", q, &out)
	return out.Results, err
}

// AgentAct runs steps one at a time and returns the step report.
func (s *Sandbox) AgentAct(ctx context.Context, steps []AgentStep, opt ActOptions) (json.RawMessage, error) {
	body := struct {
		Steps []AgentStep `json:"steps"`
		ActOptions
	}{steps, opt}
	var out json.RawMessage
	err := s.do(ctx, "POST", "/browser/agent/act", body, &out)
	return out, err
}

// SetEnv sets clock, seed, timezone, locale, viewport, animations, dialogs
// and network mode (see docs/replay.md). reload re-runs the page under it.
func (s *Sandbox) SetEnv(ctx context.Context, env json.RawMessage, reload bool) (json.RawMessage, error) {
	var m map[string]any
	if len(env) > 0 {
		if err := json.Unmarshal(env, &m); err != nil {
			return nil, fmt.Errorf("env: %w", err)
		}
	}
	if m == nil {
		m = map[string]any{}
	}
	if reload {
		m["reload"] = true
	}
	var out json.RawMessage
	err := s.do(ctx, "POST", "/browser/env", m, &out)
	return out, err
}

// WaitIdle waits until no request is in flight, no [data-agent-busy]
// marker is present and no animation runs.
func (s *Sandbox) WaitIdle(ctx context.Context, timeoutMS int) (json.RawMessage, error) {
	q := url.Values{}
	if timeoutMS > 0 {
		q.Set("timeout_ms", fmt.Sprint(timeoutMS))
	}
	var out json.RawMessage
	err := s.do(ctx, "GET", "/browser/idle?"+q.Encode(), nil, &out)
	return out, err
}

// Network reports the network mode, fixtures, misses and counters.
func (s *Sandbox) Network(ctx context.Context) (json.RawMessage, error) {
	var out json.RawMessage
	err := s.do(ctx, "GET", "/browser/network", nil, &out)
	return out, err
}

// StartRecording begins recording steps under name.
func (s *Sandbox) StartRecording(ctx context.Context, name string) error {
	return s.do(ctx, "POST", "/browser/record/start", map[string]string{"name": name}, nil)
}

// StopRecording ends the recording and returns {case, path}.
func (s *Sandbox) StopRecording(ctx context.Context, save bool) (json.RawMessage, error) {
	var out json.RawMessage
	err := s.do(ctx, "POST", "/browser/record/stop", map[string]bool{"save": save}, &out)
	return out, err
}
