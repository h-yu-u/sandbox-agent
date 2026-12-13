package sandboxd

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

// The agent channel drives pages that expose window.__AGENT_BRIDGE__ (the
// kpc 3.9 agent plugin: snapshot / query / act over registered components).
// sandboxd runs one step at a time so that after every step it can wait
// for the page to settle, judge the result strictly, check expectations,
// note network misses and record the step.

// AgentStep is one step. ref, action, args, waitFor and confirm are passed
// to bridge.act unchanged; kind, label, expect and fallback are the
// platform's own. Actions starting with "dom." (dom.click, dom.type,
// dom.goto) do not use the bridge: they act on fallback's element with
// real input events.
type AgentStep struct {
	Ref     string            `json:"ref,omitempty"`
	Action  string            `json:"action"`
	Args    []json.RawMessage `json:"args,omitempty"`
	WaitFor json.RawMessage   `json:"waitFor,omitempty"`
	Confirm string            `json:"confirm,omitempty"`

	Kind     string    `json:"kind,omitempty"`
	Label    string    `json:"label,omitempty"`
	Expect   *Expect   `json:"expect,omitempty"`
	Fallback *Fallback `json:"fallback,omitempty"`
}

// Expect is checked against the target's state after the step.
type Expect struct {
	Value  json.RawMessage `json:"value,omitempty"`
	Text   string          `json:"text,omitempty"` // contained in the label
	Exists *bool           `json:"exists,omitempty"`
}

// Fallback locates the element without the bridge.
type Fallback struct {
	AgentRef string `json:"agent_ref,omitempty"` // closest [data-agent-ref]
	Selector string `json:"selector,omitempty"`
	Role     string `json:"role,omitempty"`
	Name     string `json:"name,omitempty"`
	Text     string `json:"text,omitempty"`
}

// ActOptions control how steps run.
type ActOptions struct {
	// Strict (the default) fails a step whose action returned false, threw,
	// whose waitFor timed out, whose expect does not hold, or during which
	// a replayed request had no fixture.
	Strict bool
	// Mode "semantic" (default) calls bridge.act; "interactive" performs
	// setValue/press/click on [data-agent-ref] elements with real mouse
	// and keyboard events and then checks state through the bridge.
	Mode string
	// IdleTimeout bounds the settle wait after each step (default 10s).
	IdleTimeout time.Duration
}

// StepResult reports one step.
type StepResult struct {
	Index      int             `json:"index"`
	Ref        string          `json:"ref,omitempty"`
	Action     string          `json:"action"`
	Mode       string          `json:"mode"`
	OK         bool            `json:"ok"`
	Error      string          `json:"error,omitempty"`
	Bridge     json.RawMessage `json:"bridge,omitempty"` // what bridge.act returned
	Before     json.RawMessage `json:"before,omitempty"` // target state
	After      json.RawMessage `json:"after,omitempty"`
	Idle       *IdleResult     `json:"idle,omitempty"`
	Misses     []NetworkMiss   `json:"network_misses,omitempty"`
	DurationMS int64           `json:"duration_ms"`
}

// ActReport reports a run of steps; it stops at the first failure.
type ActReport struct {
	OK       bool         `json:"ok"`
	FailedAt int          `json:"failed_at"` // -1 when ok
	Error    string       `json:"error,omitempty"`
	Steps    []StepResult `json:"steps"`
}

const bridgeMissing = "page has no window.__AGENT_BRIDGE__ (is the kpc agent plugin installed?)"

// bridgeJS wraps body (which sees `b`, `p`, `snap`, `find`, `plain`) in an
// async function called with arg.
func bridgeJS(body string, arg any) (string, error) {
	a, err := json.Marshal(arg)
	if err != nil {
		return "", err
	}
	return `(async (p) => {
  const b = window.__AGENT_BRIDGE__;
  if (!b) throw new Error(` + jsString(bridgeMissing) + `);
  const plain = v => { try { return v === undefined ? null : JSON.parse(JSON.stringify(v)); } catch (e) { return String(v); } };
  const snap = async () => { let s = await b.snapshot(); if (s && !Array.isArray(s)) s = s.components || s.items || []; return s || []; };
  const find = async ref => {
    if (!ref) return null;
    const s = await snap();
    let c = s.find(x => x && x.ref === ref) || s.find(x => x && x.label === ref);
    if (!c && b.query) { try { const q = await b.query({within: ref}); c = Array.isArray(q) ? q[0] : null; } catch (e) {} }
    return c ? plain(c) : null;
  };
` + body + `
})(` + string(a) + `)`, nil
}

func jsString(s string) string { b, _ := json.Marshal(s); return string(b) }

func (b *Browser) bridgeEval(ctx context.Context, c *cdpConn, body string, arg any) (json.RawMessage, error) {
	js, err := bridgeJS(body, arg)
	if err != nil {
		return nil, err
	}
	return evalValue(ctx, c, js)
}

// AgentStatus says whether the page has a bridge and how many components
// it reports.
func (b *Browser) AgentStatus(ctx context.Context) (map[string]any, error) {
	var out map[string]any
	err := b.with(ctx, func(c *cdpConn) error {
		v, err := evalValue(ctx, c, `(async () => {
  const b = window.__AGENT_BRIDGE__;
  if (!b) return {present: false};
  let n = null; try { let s = await b.snapshot(); if (s && !Array.isArray(s)) s = s.components || s.items || []; n = s.length; } catch (e) {}
  return {present: true, components: n, methods: Object.keys(b).filter(k => typeof b[k] === "function")};
})()`)
		if err != nil {
			return err
		}
		pi := b.info(ctx, c)
		if err := json.Unmarshal(v, &out); err != nil {
			return err
		}
		out["url"], out["title"] = pi.URL, pi.Title
		return nil
	})
	return out, err
}

// AgentSnapshot returns bridge.snapshot().
func (b *Browser) AgentSnapshot(ctx context.Context) (json.RawMessage, error) {
	var out json.RawMessage
	err := b.with(ctx, func(c *cdpConn) error {
		v, err := b.bridgeEval(ctx, c, `return plain(await b.snapshot());`, nil)
		out = v
		return err
	})
	return out, err
}

// AgentQuery returns bridge.query(q).
func (b *Browser) AgentQuery(ctx context.Context, q json.RawMessage) (json.RawMessage, error) {
	if len(bytes.TrimSpace(q)) == 0 {
		q = json.RawMessage("{}")
	}
	var out json.RawMessage
	err := b.with(ctx, func(c *cdpConn) error {
		v, err := b.bridgeEval(ctx, c, `return plain(await b.query(p));`, q)
		out = v
		return err
	})
	return out, err
}

// AgentAct runs steps one by one and stops at the first failure.
func (b *Browser) AgentAct(ctx context.Context, steps []AgentStep, opt ActOptions) (ActReport, error) {
	rep := ActReport{OK: true, FailedAt: -1, Steps: []StepResult{}}
	err := b.with(ctx, func(c *cdpConn) error {
		for i, st := range steps {
			r := b.runStep(ctx, c, i, st, opt)
			rep.Steps = append(rep.Steps, r)
			if b.rec != nil && r.OK {
				b.rec.add(recordedStep(st, r))
			}
			if !r.OK {
				rep.OK, rep.FailedAt, rep.Error = false, i, fmt.Sprintf("step %d (%s %s): %s", i, st.Action, st.Ref, r.Error)
				break
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
		}
		return nil
	})
	return rep, err
}

func (b *Browser) runStep(ctx context.Context, c *cdpConn, i int, st AgentStep, opt ActOptions) StepResult {
	start := time.Now()
	r := StepResult{Index: i, Ref: st.Ref, Action: st.Action, Mode: "semantic"}
	if opt.IdleTimeout <= 0 {
		opt.IdleTimeout = 10 * time.Second
	}
	misses := b.net.missCount()
	var err error
	switch {
	case st.Action == "":
		err = errors.New("action is required")
	case strings.HasPrefix(st.Action, "dom."):
		r.Mode = "dom"
		err = b.runDOMStep(ctx, c, st, &r)
	case opt.Mode == "interactive" && interactiveActions[st.Action]:
		r.Mode = "interactive"
		var handled bool
		handled, err = b.runInteractive(ctx, c, st, &r)
		if !handled {
			r.Mode = "semantic"
			err = b.runSemantic(ctx, c, st, opt, &r)
		}
	default:
		err = b.runSemantic(ctx, c, st, opt, &r)
	}
	idle := b.waitIdle(ctx, c, 300*time.Millisecond, opt.IdleTimeout)
	r.Idle = &idle
	if err == nil && st.Ref != "" && !strings.HasPrefix(st.Action, "dom.") {
		// state after the page settled, for expect and for recording
		if v, e := b.bridgeEval(ctx, c, `return await find(p.ref);`, map[string]string{"ref": st.Ref}); e == nil {
			r.After = v
		}
	}
	// A missing fixture explains most later failures, so it is reported first.
	r.Misses = b.net.missesSince(misses)
	if err == nil && opt.Strict && len(r.Misses) > 0 {
		err = fmt.Errorf("%d request(s) had no fixture, first: %s %s", len(r.Misses), r.Misses[0].Method, r.Misses[0].URL)
	}
	if err == nil && st.Expect != nil {
		err = checkExpect(st.Expect, r.After)
	}
	if err != nil {
		r.Error = err.Error()
	}
	r.OK = err == nil
	r.DurationMS = time.Since(start).Milliseconds()
	return r
}

func (b *Browser) runSemantic(ctx context.Context, c *cdpConn, st AgentStep, opt ActOptions, r *StepResult) error {
	bridgeStep := map[string]any{"action": st.Action}
	if st.Ref != "" {
		bridgeStep["ref"] = st.Ref
	}
	if len(st.Args) > 0 {
		bridgeStep["args"] = st.Args
	}
	if len(st.WaitFor) > 0 {
		bridgeStep["waitFor"] = st.WaitFor
	}
	if st.Confirm != "" {
		bridgeStep["confirm"] = st.Confirm
	}
	v, err := b.bridgeEval(ctx, c, `
  const before = await find(p.ref);
  let res = null, err = null;
  try { res = plain(await b.act({steps: [p.step]})); } catch (e) { err = String(e && e.message || e); }
  return {res, err, before};`, map[string]any{"ref": st.Ref, "step": bridgeStep})
	if err != nil {
		return err
	}
	var out struct {
		Res    json.RawMessage `json:"res"`
		Err    *string         `json:"err"`
		Before json.RawMessage `json:"before"`
	}
	if err := json.Unmarshal(v, &out); err != nil {
		return err
	}
	r.Bridge, r.Before = out.Res, out.Before
	if out.Err != nil {
		return fmt.Errorf("bridge.act threw: %s", *out.Err)
	}
	return judge(out.Res, opt.Strict)
}

// judge decides whether bridge.act's report means the step worked.
// kpc 3.9.1 reports {ok, steps, error}; a step whose action returned false
// is recorded in steps but the batch can still be ok, which strict mode
// treats as a failure.
func judge(res json.RawMessage, strict bool) error {
	var v any
	if len(res) == 0 || json.Unmarshal(res, &v) != nil || v == nil {
		if strict {
			return errors.New("bridge.act returned nothing")
		}
		return nil
	}
	if bv, ok := v.(bool); ok {
		if !bv {
			return errors.New("bridge.act returned false")
		}
		return nil
	}
	m, ok := v.(map[string]any)
	if !ok {
		return nil
	}
	if okv, has := m["ok"].(bool); has && !okv {
		return fmt.Errorf("bridge.act not ok: %s", errMessage(m["error"]))
	}
	if !strict {
		return nil
	}
	if steps, ok := m["steps"].([]any); ok {
		for _, s := range steps {
			sm, ok := s.(map[string]any)
			if !ok {
				continue
			}
			if okv, has := sm["ok"].(bool); has && !okv {
				return fmt.Errorf("step not ok: %s", errMessage(sm["error"]))
			}
			if e, has := sm["error"]; has && e != nil && e != "" {
				return fmt.Errorf("step error: %s", errMessage(e))
			}
			for _, k := range []string{"result", "returned", "return", "returnValue"} {
				if rv, has := sm[k]; has && rv == false {
					return errors.New("action returned false (strict mode)")
				}
			}
			if wf, ok := sm["waitFor"].(map[string]any); ok {
				if okv, has := wf["ok"].(bool); has && !okv {
					return fmt.Errorf("waitFor not met: %s", errMessage(wf["error"]))
				}
				if to, has := wf["timedOut"].(bool); has && to {
					return errors.New("waitFor timed out")
				}
			}
		}
	}
	return nil
}

func errMessage(e any) string {
	switch t := e.(type) {
	case nil:
		return "no detail"
	case string:
		return t
	case map[string]any:
		if m, ok := t["message"].(string); ok {
			return m
		}
	}
	b, _ := json.Marshal(e)
	return string(b)
}

func checkExpect(e *Expect, after json.RawMessage) error {
	var st map[string]any
	if len(after) > 0 {
		_ = json.Unmarshal(after, &st)
	}
	if e.Exists != nil {
		if *e.Exists && st == nil {
			return errors.New("expected the target to exist")
		}
		if !*e.Exists && st != nil {
			return errors.New("expected the target to be gone")
		}
	}
	if len(e.Value) > 0 {
		if st == nil {
			return errors.New("expected a value but the target was not found")
		}
		got := stateValue(st)
		if !looseEqual(e.Value, got) {
			gb, _ := json.Marshal(got)
			return fmt.Errorf("expected value %s, got %s", e.Value, gb)
		}
	}
	if e.Text != "" {
		label, _ := st["label"].(string)
		text, _ := st["text"].(string)
		if !strings.Contains(label, e.Text) && !strings.Contains(text, e.Text) {
			return fmt.Errorf("expected text %q in %q", e.Text, label)
		}
	}
	return nil
}

// stateValue reads a component's value: {value} or {state: {value}}.
func stateValue(st map[string]any) any {
	if v, ok := st["value"]; ok {
		return v
	}
	if s, ok := st["state"].(map[string]any); ok {
		return s["value"]
	}
	return nil
}

// looseEqual compares JSON values, treating "1" and 1 alike.
func looseEqual(want json.RawMessage, got any) bool {
	var w any
	if json.Unmarshal(want, &w) != nil {
		return false
	}
	wb, _ := json.Marshal(w)
	gb, _ := json.Marshal(got)
	if bytes.Equal(wb, gb) {
		return true
	}
	return fmt.Sprint(w) == fmt.Sprint(got)
}

var interactiveActions = map[string]bool{"setValue": true, "press": true, "click": true, "clear": true}

// markJS marks the element to act on with data-sandbox-target and reports
// whether it is a text field. For setValue/clear it picks the input inside
// a component wrapper.
const markJS = `(p) => {
  document.querySelectorAll("[data-sandbox-target]").forEach(e => e.removeAttribute("data-sandbox-target"));
  let el = null;
  if (p.agentRef) el = document.querySelector('[data-agent-ref="' + CSS.escape(p.agentRef) + '"]');
  if (!el && p.selector) el = document.querySelector(p.selector);
  if (!el && p.text) {
    const want = p.text.trim();
    const all = document.querySelectorAll("button, a, [role], label, li, span, div, td");
    for (const e of all) { if (e.offsetParent !== null && (e.innerText || "").trim() === want) { el = e; break; } }
  }
  if (!el && p.name) el = document.querySelector('[aria-label="' + CSS.escape(p.name) + '"]');
  if (!el) return null;
  let target = el;
  if (p.field && !el.matches("input, textarea, [contenteditable=true]")) {
    target = el.querySelector("input:not([type=hidden]), textarea, [contenteditable=true]") || el;
  }
  target.setAttribute("data-sandbox-target", "");
  return {tag: target.tagName.toLowerCase()};
}`

func (b *Browser) mark(ctx context.Context, c *cdpConn, fb Fallback, field bool) (bool, error) {
	arg, _ := json.Marshal(map[string]any{"agentRef": fb.AgentRef, "selector": fb.Selector, "text": fb.Text,
		"name": fb.Name, "field": field})
	v, err := evalValue(ctx, c, "("+markJS+")("+string(arg)+")")
	if err != nil {
		return false, err
	}
	return string(v) != "null", nil
}

var markedTarget = Target{Selector: "[data-sandbox-target]"}

// runInteractive acts with real input events on the element that carries
// data-agent-ref=ref. It reports handled=false when there is no such
// element, so the step falls back to the bridge.
func (b *Browser) runInteractive(ctx context.Context, c *cdpConn, st AgentStep, r *StepResult) (bool, error) {
	field := st.Action == "setValue" || st.Action == "clear"
	found, err := b.mark(ctx, c, Fallback{AgentRef: st.Ref}, field)
	if err != nil || !found {
		return false, nil
	}
	if v, e := b.bridgeEval(ctx, c, `return await find(p.ref);`, map[string]string{"ref": st.Ref}); e == nil {
		r.Before = v
	}
	switch st.Action {
	case "setValue":
		var text string
		if len(st.Args) == 0 || json.Unmarshal(st.Args[0], &text) != nil {
			return false, nil // not a text value: let the bridge do it
		}
		err = b.typeOn(ctx, c, markedTarget, text, true, false)
	case "clear":
		err = b.typeOn(ctx, c, markedTarget, "", true, false)
	default:
		err = b.clickOn(ctx, c, markedTarget, "left", 1)
	}
	if err != nil {
		return true, err
	}
	return true, b.waitFor(ctx, c, st.Ref, st.WaitFor)
}

// waitFor implements the common bridge waitFor forms for steps that did
// not go through bridge.act: {ref, value|exists|text}, {ms}, "idle",
// {stable}. idle and stable are covered by the settle wait after every step.
func (b *Browser) waitFor(ctx context.Context, c *cdpConn, defRef string, raw json.RawMessage) error {
	if len(raw) == 0 {
		return nil
	}
	var w struct {
		Ref    string          `json:"ref"`
		Value  json.RawMessage `json:"value"`
		Exists *bool           `json:"exists"`
		Text   string          `json:"text"`
		MS     int             `json:"ms"`
	}
	if json.Unmarshal(raw, &w) != nil { // "idle"
		return nil
	}
	if w.MS > 0 {
		time.Sleep(time.Duration(w.MS) * time.Millisecond)
		return nil
	}
	if w.Ref == "" {
		w.Ref = defRef
	}
	if w.Ref == "" || (len(w.Value) == 0 && w.Exists == nil && w.Text == "") {
		return nil
	}
	e := &Expect{Value: w.Value, Exists: w.Exists, Text: w.Text}
	deadline := time.Now().Add(5 * time.Second)
	var last error
	for time.Now().Before(deadline) && ctx.Err() == nil {
		v, err := b.bridgeEval(ctx, c, `return await find(p.ref);`, map[string]string{"ref": w.Ref})
		if err != nil {
			return err
		}
		if last = checkExpect(e, v); last == nil {
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return fmt.Errorf("waitFor timed out: %v", last)
}

type domTypeArgs struct {
	Text   string `json:"text"`
	Clear  bool   `json:"clear,omitempty"`
	Submit bool   `json:"submit,omitempty"`
}

func (b *Browser) runDOMStep(ctx context.Context, c *cdpConn, st AgentStep, r *StepResult) error {
	if st.Action == "dom.goto" {
		var u string
		if len(st.Args) == 0 || json.Unmarshal(st.Args[0], &u) != nil {
			return errors.New("dom.goto needs a URL argument")
		}
		return b.gotoOn(ctx, c, u, 30*time.Second)
	}
	if st.Fallback == nil {
		return fmt.Errorf("%s needs fallback (agent_ref, selector, text or name)", st.Action)
	}
	var ta domTypeArgs
	if st.Action == "dom.type" && len(st.Args) > 0 {
		if err := json.Unmarshal(st.Args[0], &ta); err != nil {
			var s string
			if json.Unmarshal(st.Args[0], &s) != nil {
				return errors.New("dom.type needs {text, clear, submit} or a string")
			}
			ta = domTypeArgs{Text: s, Clear: true}
		}
	}
	found, err := b.mark(ctx, c, *st.Fallback, st.Action == "dom.type")
	if err != nil {
		return err
	}
	if !found {
		return fmt.Errorf("no element for %s", describeFallback(st.Fallback))
	}
	switch st.Action {
	case "dom.click":
		err = b.clickOn(ctx, c, markedTarget, "left", 1)
	case "dom.type":
		err = b.typeOn(ctx, c, markedTarget, ta.Text, ta.Clear, ta.Submit)
	default:
		return fmt.Errorf("unknown action %s (dom.click, dom.type, dom.goto)", st.Action)
	}
	if err != nil {
		return err
	}
	return b.waitFor(ctx, c, st.Fallback.AgentRef, st.WaitFor)
}

func describeFallback(f *Fallback) string {
	var p []string
	if f.AgentRef != "" {
		p = append(p, "data-agent-ref="+f.AgentRef)
	}
	if f.Selector != "" {
		p = append(p, "selector "+f.Selector)
	}
	if f.Text != "" {
		p = append(p, "text "+f.Text)
	}
	if f.Name != "" {
		p = append(p, "name "+f.Name)
	}
	return strings.Join(p, ", ")
}
