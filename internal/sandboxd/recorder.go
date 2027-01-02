package sandboxd

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// Case is a replayable test: where to start, the environment and the steps.
// Steps use the kpc bridge's step format plus the platform's own fields, so
// they can be fed back to bridge.act as they are.
type Case struct {
	Version int         `json:"version"`
	Name    string      `json:"name,omitempty"`
	App     CaseApp     `json:"app"`
	Env     Env         `json:"env"`
	Steps   []AgentStep `json:"steps"`
	Created time.Time   `json:"created,omitempty"`
}

type CaseApp struct {
	URL string `json:"url,omitempty"`
}

// recording collects the steps an agent performs. It is only touched with
// Browser.mu held.
type recording struct {
	name  string
	url   string
	env   Env
	steps []AgentStep
	start time.Time
}

// A case file keeps every typed text, so values the user gave in confidence
// must not be typed while one is being recorded.
var errPrivateWhileRecording = errors.New("a case is being recorded and would keep this value: stop the recording, type it, then record the rest")

func (r *recording) add(s AgentStep) { r.steps = append(r.steps, s) }

// recordedStep turns an executed step into a replayable one: when the agent
// gave no waitFor or expect, the target's settled value becomes the expect.
func recordedStep(st AgentStep, r StepResult) AgentStep {
	if len(r.After) == 0 || strings.HasPrefix(st.Action, "dom.") {
		return st
	}
	var after map[string]any
	if json.Unmarshal(r.After, &after) != nil || after == nil {
		return st
	}
	if st.Expect == nil && len(st.WaitFor) == 0 {
		if v := stateValue(after); v != nil {
			b, _ := json.Marshal(v)
			st.Expect = &Expect{Value: b}
		}
	}
	if st.Kind == "" {
		for _, k := range []string{"kind", "component", "type"} {
			if s, ok := after[k].(string); ok {
				st.Kind = s
				break
			}
		}
	}
	if st.Label == "" {
		st.Label, _ = after["label"].(string)
	}
	return st
}

// describeFn describes an element for locating it again without the bridge.
const describeFn = `function () {
  const el = this;
  if (!el || el.nodeType !== 1) return null;
  const owner = el.closest("[data-agent-ref]");
  const sel = (() => {
    for (const a of ["data-agent-ref", "data-testid", "data-test", "id", "name"]) {
      const v = el.getAttribute(a);
      if (v) return a === "id" ? "#" + CSS.escape(v) : "[" + a + '="' + CSS.escape(v) + '"]';
    }
    const parts = []; let e = el;
    while (e && e.nodeType === 1 && parts.length < 6) {
      if (e.id) { parts.unshift("#" + CSS.escape(e.id)); break; }
      let i = 1, s = e; while ((s = s.previousElementSibling)) if (s.tagName === e.tagName) i++;
      parts.unshift(e.tagName.toLowerCase() + ":nth-of-type(" + i + ")");
      e = e.parentElement;
    }
    return parts.join(" > ");
  })();
  const text = (el.innerText || el.value || "").trim().slice(0, 80);
  return {agent_ref: owner ? owner.getAttribute("data-agent-ref") : "", selector: sel,
    role: el.getAttribute("role") || "", name: el.getAttribute("aria-label") || el.getAttribute("placeholder") || "",
    text: el.children.length === 0 ? text : ""};
}`

// recordDOM records a low-level click/type with locators for its element.
func (b *Browser) recordDOM(ctx context.Context, c *cdpConn, action string, t Target, args *domTypeArgs) {
	fb, err := b.describe(ctx, c, t)
	if err != nil || fb == nil {
		return // coordinates or a vanished node: not replayable, skip
	}
	st := AgentStep{Action: action, Fallback: fb}
	if args != nil {
		a, _ := json.Marshal(args)
		st.Args = []json.RawMessage{a}
	}
	b.rec.add(st)
}

func (b *Browser) describe(ctx context.Context, c *cdpConn, t Target) (*Fallback, error) {
	var objectID string
	switch {
	case t.Ref != "":
		id, err := parseRef(t.Ref)
		if err != nil {
			return nil, err
		}
		var res struct {
			Object struct {
				ObjectID string `json:"objectId"`
			} `json:"object"`
		}
		if err := c.Call(ctx, "DOM.resolveNode", map[string]any{"backendNodeId": id}, &res); err != nil {
			return nil, err
		}
		objectID = res.Object.ObjectID
	case t.Selector != "":
		sel, _ := json.Marshal(t.Selector)
		var res struct {
			Result struct {
				ObjectID string `json:"objectId"`
			} `json:"result"`
		}
		if err := c.Call(ctx, "Runtime.evaluate", map[string]any{"expression": "document.querySelector(" + string(sel) + ")"}, &res); err != nil {
			return nil, err
		}
		objectID = res.Result.ObjectID
	default:
		return nil, nil
	}
	if objectID == "" {
		return nil, nil
	}
	var res struct {
		Result struct {
			Value json.RawMessage `json:"value"`
		} `json:"result"`
	}
	if err := c.Call(ctx, "Runtime.callFunctionOn", map[string]any{"functionDeclaration": describeFn,
		"objectId": objectID, "returnByValue": true}, &res); err != nil {
		return nil, err
	}
	var fb *Fallback
	if err := json.Unmarshal(res.Result.Value, &fb); err != nil {
		return nil, err
	}
	return fb, nil
}

// StartRecording begins collecting steps (agent acts, clicks, typing and
// navigations made through sandboxd).
func (b *Browser) StartRecording(ctx context.Context, name string) error {
	return b.with(ctx, func(c *cdpConn) error {
		if b.rec != nil {
			return errors.New("a recording is already running; stop it first")
		}
		pi := b.info(ctx, c)
		b.rec = &recording{name: name, url: pi.URL, env: b.env, start: time.Now()}
		return nil
	})
}

// StopRecording ends the recording and returns it as a Case. A case that
// recorded the network is set to replay it.
func (b *Browser) StopRecording() (Case, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	r := b.rec
	if r == nil {
		return Case{}, errors.New("no recording is running")
	}
	b.rec = nil
	env := r.env
	if env.Network.Mode == netRecord {
		env.Network.Mode = netReplay
	}
	url := r.url
	if url == "about:blank" {
		url = ""
	}
	steps := r.steps
	// A navigation recorded as the first step becomes the start URL;
	// otherwise the case starts where the recording started.
	if len(steps) > 0 && steps[0].Action == "dom.goto" && len(steps[0].Args) > 0 {
		_ = json.Unmarshal(steps[0].Args[0], &url)
		steps = steps[1:]
	}
	if steps == nil {
		steps = []AgentStep{}
	}
	return Case{Version: 1, Name: r.name, App: CaseApp{URL: url}, Env: env, Steps: steps, Created: r.start.UTC()}, nil
}

var caseName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)

// CaseDir is where cases live, relative to the workspace.
const CaseDir = ".sandbox/replay/cases"

// SaveCase writes the case to <workspace>/.sandbox/replay/cases/<name>.json.
func SaveCase(workspace string, cs Case) (string, error) {
	if !caseName.MatchString(cs.Name) {
		return "", fmt.Errorf("case name %q: use letters, digits, '.', '_' and '-'", cs.Name)
	}
	dir := filepath.Join(workspace, CaseDir)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	b, err := json.MarshalIndent(cs, "", "  ")
	if err != nil {
		return "", err
	}
	p := filepath.Join(dir, cs.Name+".json")
	return p, os.WriteFile(p, append(b, '\n'), 0o644)
}

// LoadCase reads a case file.
func LoadCase(path string) (Case, error) {
	var cs Case
	b, err := os.ReadFile(path)
	if err != nil {
		return cs, err
	}
	if err := json.Unmarshal(b, &cs); err != nil {
		return cs, fmt.Errorf("%s: %w", path, err)
	}
	if cs.Name == "" {
		cs.Name = strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	}
	return cs, cs.Env.validate()
}

// SetWorkspace sets the directory relative fixture paths resolve against.
func (b *Browser) SetWorkspace(dir string) {
	b.mu.Lock()
	b.workspace = dir
	b.mu.Unlock()
}
