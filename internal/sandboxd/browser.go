package sandboxd

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Browser drives the sandbox's single Chromium (the one shown in VNC)
// through CDP. All operations act on the "active page": the first normal
// tab, created if none exists. Operations are serialized.
type Browser struct {
	addr string // host:port of Chromium's remote debugging endpoint

	mu     sync.Mutex
	conn   *cdpConn
	target cdpTarget

	// Test-platform state (see env.go, netrec.go, recorder.go). It outlives
	// a page connection and is re-applied whenever page() attaches anew.
	env         Env
	envScriptID string
	net         *netState
	rec         *recording
	workspace   string
}

func NewBrowser(addr string) *Browser { return &Browser{addr: addr, net: newNetState()} }

func (b *Browser) httpURL(path string) string { return "http://" + b.addr + path }

// Reachable reports whether Chromium's debugging endpoint answers.
func (b *Browser) Reachable(ctx context.Context) bool {
	ctx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	var v map[string]any
	return fetchJSON(ctx, b.httpURL("/json/version"), &v) == nil
}

// Version returns /json/version (contains webSocketDebuggerUrl).
func (b *Browser) Version(ctx context.Context) (map[string]any, error) {
	var v map[string]any
	err := fetchJSON(ctx, b.httpURL("/json/version"), &v)
	return v, err
}

func (b *Browser) Close() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.conn != nil {
		_ = b.conn.Close()
		b.conn = nil
	}
}

// page returns a live connection to the active page. Caller holds b.mu.
func (b *Browser) page(ctx context.Context) (*cdpConn, error) {
	if b.conn != nil && b.conn.alive() {
		// Make sure the tab still exists (a human may have closed it in VNC).
		var targets []cdpTarget
		if err := fetchJSON(ctx, b.httpURL("/json/list"), &targets); err == nil {
			for _, t := range targets {
				if t.ID == b.target.ID {
					return b.conn, nil
				}
			}
		}
		_ = b.conn.Close()
		b.conn = nil
	}
	var targets []cdpTarget
	if err := fetchJSON(ctx, b.httpURL("/json/list"), &targets); err != nil {
		return nil, fmt.Errorf("browser not reachable at %s: %w", b.addr, err)
	}
	var tgt *cdpTarget
	for i := range targets {
		t := targets[i]
		if t.Type == "page" && !strings.HasPrefix(t.URL, "devtools://") && t.WebSocketDebuggerURL != "" {
			tgt = &t
			break
		}
	}
	if tgt == nil {
		req, _ := http.NewRequestWithContext(ctx, http.MethodPut, b.httpURL("/json/new?about:blank"), nil)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return nil, fmt.Errorf("open tab: %w", err)
		}
		defer resp.Body.Close()
		var t cdpTarget
		if err := json.NewDecoder(resp.Body).Decode(&t); err != nil {
			return nil, fmt.Errorf("open tab: %w", err)
		}
		tgt = &t
	}
	conn, err := dialCDP(ctx, tgt.WebSocketDebuggerURL)
	if err != nil {
		return nil, fmt.Errorf("attach to tab: %w", err)
	}
	for _, m := range []string{"Page.enable", "Runtime.enable", "DOM.enable", "Network.enable"} {
		if err := conn.Call(ctx, m, nil, nil); err != nil {
			_ = conn.Close()
			return nil, err
		}
	}
	_ = conn.Call(ctx, "Page.bringToFront", nil, nil)
	b.envScriptID = "" // scripts registered on an earlier connection are gone with it
	if err := b.attach(ctx, conn); err != nil {
		_ = conn.Close()
		return nil, err
	}
	b.conn, b.target = conn, *tgt
	return conn, nil
}

func (b *Browser) with(ctx context.Context, f func(c *cdpConn) error) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	c, err := b.page(ctx)
	if err != nil {
		return err
	}
	return f(c)
}

// PageInfo is the active page's URL and title.
type PageInfo struct {
	URL   string `json:"url"`
	Title string `json:"title"`
}

func (b *Browser) info(ctx context.Context, c *cdpConn) PageInfo {
	var pi PageInfo
	v, err := evalValue(ctx, c, `({url: location.href, title: document.title})`)
	if err == nil {
		_ = json.Unmarshal(v, &pi)
	}
	return pi
}

func evalValue(ctx context.Context, c *cdpConn, expr string) (json.RawMessage, error) {
	var res struct {
		Result struct {
			Type        string          `json:"type"`
			Value       json.RawMessage `json:"value"`
			Description string          `json:"description"`
		} `json:"result"`
		ExceptionDetails *struct {
			Text      string `json:"text"`
			Exception *struct {
				Description string `json:"description"`
			} `json:"exception"`
		} `json:"exceptionDetails"`
	}
	err := c.Call(ctx, "Runtime.evaluate", map[string]any{
		"expression": expr, "returnByValue": true, "awaitPromise": true, "userGesture": true,
	}, &res)
	if err != nil {
		return nil, err
	}
	if e := res.ExceptionDetails; e != nil {
		msg := e.Text
		if e.Exception != nil && e.Exception.Description != "" {
			msg = e.Exception.Description
		}
		return nil, errors.New(msg)
	}
	if res.Result.Value == nil {
		if res.Result.Type == "undefined" {
			return json.RawMessage("null"), nil
		}
		b, _ := json.Marshal(res.Result.Description)
		return b, nil
	}
	return res.Result.Value, nil
}

// Goto navigates and waits for the load event (up to timeout).
func (b *Browser) Goto(ctx context.Context, url string, timeout time.Duration) (PageInfo, bool, error) {
	var pi PageInfo
	loaded := false
	err := b.with(ctx, func(c *cdpConn) error {
		if b.rec != nil {
			arg, _ := json.Marshal(url)
			b.rec.add(AgentStep{Action: "dom.goto", Args: []json.RawMessage{arg}})
		}
		var err error
		if loaded, err = b.gotoOnLoaded(ctx, c, url, timeout); err != nil {
			return err
		}
		pi = b.info(ctx, c)
		return nil
	})
	return pi, loaded, err
}

func (b *Browser) gotoOn(ctx context.Context, c *cdpConn, url string, timeout time.Duration) error {
	_, err := b.gotoOnLoaded(ctx, c, url, timeout)
	return err
}

func (b *Browser) gotoOnLoaded(ctx context.Context, c *cdpConn, url string, timeout time.Duration) (bool, error) {
	done := make(chan struct{}, 1)
	unsub := c.subscribe(func(method string, _ json.RawMessage) {
		if method == "Page.loadEventFired" {
			select {
			case done <- struct{}{}:
			default:
			}
		}
	})
	defer unsub()
	var nav struct {
		ErrorText string `json:"errorText"`
		LoaderID  string `json:"loaderId"`
	}
	if err := c.Call(ctx, "Page.navigate", map[string]any{"url": url}, &nav); err != nil {
		return false, err
	}
	if nav.ErrorText != "" {
		return false, fmt.Errorf("navigation failed: %s", nav.ErrorText)
	}
	if nav.LoaderID == "" { // same-document navigations fire no load event
		return true, nil
	}
	select {
	case <-done:
		return true, nil
	case <-time.After(timeout):
		return false, nil
	case <-ctx.Done():
		return false, ctx.Err()
	}
}

// Target selects an element: by CSS selector, by snapshot ref ("e123"),
// or by viewport coordinates.
type Target struct {
	Selector string   `json:"selector,omitempty"`
	Ref      string   `json:"ref,omitempty"`
	X        *float64 `json:"x,omitempty"`
	Y        *float64 `json:"y,omitempty"`
}

func parseRef(ref string) (int64, error) {
	id, err := strconv.ParseInt(strings.TrimPrefix(ref, "e"), 10, 64)
	if err != nil || id <= 0 {
		return 0, fmt.Errorf("bad ref %q (expected e.g. \"e42\" from /browser/snapshot)", ref)
	}
	return id, nil
}

// point resolves a target to viewport coordinates of its center,
// scrolling it into view first.
func (b *Browser) point(ctx context.Context, c *cdpConn, t Target) (float64, float64, error) {
	switch {
	case t.X != nil && t.Y != nil:
		return *t.X, *t.Y, nil
	case t.Ref != "":
		id, err := parseRef(t.Ref)
		if err != nil {
			return 0, 0, err
		}
		_ = c.Call(ctx, "DOM.scrollIntoViewIfNeeded", map[string]any{"backendNodeId": id}, nil)
		var box struct {
			Model struct {
				Content []float64 `json:"content"`
			} `json:"model"`
		}
		if err := c.Call(ctx, "DOM.getBoxModel", map[string]any{"backendNodeId": id}, &box); err != nil {
			return 0, 0, fmt.Errorf("ref %s: %w (take a new snapshot; refs change after navigation)", t.Ref, err)
		}
		q := box.Model.Content
		if len(q) < 8 {
			return 0, 0, fmt.Errorf("ref %s has no box", t.Ref)
		}
		return (q[0] + q[2] + q[4] + q[6]) / 4, (q[1] + q[3] + q[5] + q[7]) / 4, nil
	case t.Selector != "":
		sel, _ := json.Marshal(t.Selector)
		v, err := evalValue(ctx, c, `(() => {
			const el = document.querySelector(`+string(sel)+`);
			if (!el) return null;
			el.scrollIntoView({block: "center", inline: "center"});
			const r = el.getBoundingClientRect();
			return {x: r.left + r.width / 2, y: r.top + r.height / 2};
		})()`)
		if err != nil {
			return 0, 0, err
		}
		var p *struct{ X, Y float64 }
		if err := json.Unmarshal(v, &p); err != nil || p == nil {
			return 0, 0, fmt.Errorf("no element matches selector %q", t.Selector)
		}
		return p.X, p.Y, nil
	}
	return 0, 0, errors.New("selector, ref or x/y is required")
}

func mouse(ctx context.Context, c *cdpConn, typ string, x, y float64, extra map[string]any) error {
	p := map[string]any{"type": typ, "x": x, "y": y}
	for k, v := range extra {
		p[k] = v
	}
	return c.Call(ctx, "Input.dispatchMouseEvent", p, nil)
}

// Click clicks the center of the target with real mouse events.
func (b *Browser) Click(ctx context.Context, t Target, button string, clicks int) (PageInfo, error) {
	var pi PageInfo
	if button == "" {
		button = "left"
	}
	if clicks <= 0 {
		clicks = 1
	}
	err := b.with(ctx, func(c *cdpConn) error {
		if b.rec != nil {
			b.recordDOM(ctx, c, "dom.click", t, nil)
		}
		if err := b.clickOn(ctx, c, t, button, clicks); err != nil {
			return err
		}
		pi = b.info(ctx, c)
		return nil
	})
	return pi, err
}

func (b *Browser) clickOn(ctx context.Context, c *cdpConn, t Target, button string, clicks int) error {
	if button == "" {
		button = "left"
	}
	if clicks <= 0 {
		clicks = 1
	}
	x, y, err := b.point(ctx, c, t)
	if err != nil {
		return err
	}
	if err := mouse(ctx, c, "mouseMoved", x, y, nil); err != nil {
		return err
	}
	for i := 1; i <= clicks; i++ {
		opts := map[string]any{"button": button, "clickCount": i}
		if err := mouse(ctx, c, "mousePressed", x, y, opts); err != nil {
			return err
		}
		if err := mouse(ctx, c, "mouseReleased", x, y, opts); err != nil {
			return err
		}
	}
	time.Sleep(150 * time.Millisecond) // let handlers / navigations start
	return nil
}

// Type focuses the target (if given), optionally clears it, inserts text,
// and optionally presses Enter.
// private text is refused while a case is being recorded.
func (b *Browser) Type(ctx context.Context, t Target, text string, clear, submit, private bool) error {
	return b.with(ctx, func(c *cdpConn) error {
		if b.rec != nil {
			if private {
				return errPrivateWhileRecording
			}
			b.recordDOM(ctx, c, "dom.type", t, &domTypeArgs{Text: text, Clear: clear, Submit: submit})
		}
		return b.typeOn(ctx, c, t, text, clear, submit)
	})
}

func (b *Browser) typeOn(ctx context.Context, c *cdpConn, t Target, text string, clear, submit bool) error {
	{
		hasTarget := t.Selector != "" || t.Ref != "" || (t.X != nil && t.Y != nil)
		if hasTarget {
			x, y, err := b.point(ctx, c, t)
			if err != nil {
				return err
			}
			opts := map[string]any{"button": "left", "clickCount": 1}
			if err := mouse(ctx, c, "mousePressed", x, y, opts); err != nil {
				return err
			}
			if err := mouse(ctx, c, "mouseReleased", x, y, opts); err != nil {
				return err
			}
		}
		if clear {
			if _, err := evalValue(ctx, c, `(() => {
				const el = document.activeElement;
				if (!el) return;
				if ("value" in el) {
					el.value = "";
					el.dispatchEvent(new Event("input", {bubbles: true}));
				} else if (el.isContentEditable) {
					document.execCommand("selectAll"); document.execCommand("delete");
				}
			})()`); err != nil {
				return err
			}
		}
		if text != "" {
			if err := c.Call(ctx, "Input.insertText", map[string]any{"text": text}, nil); err != nil {
				return err
			}
		}
		if submit {
			return pressKey(ctx, c, "Enter", nil)
		}
		return nil
	}
}

type keyDef struct {
	code string
	vk   int
	text string
}

var keyDefs = map[string]keyDef{
	"Enter": {"Enter", 13, "\r"}, "Tab": {"Tab", 9, ""}, "Escape": {"Escape", 27, ""},
	"Backspace": {"Backspace", 8, ""}, "Delete": {"Delete", 46, ""}, " ": {"Space", 32, " "},
	"ArrowUp": {"ArrowUp", 38, ""}, "ArrowDown": {"ArrowDown", 40, ""},
	"ArrowLeft": {"ArrowLeft", 37, ""}, "ArrowRight": {"ArrowRight", 39, ""},
	"Home": {"Home", 36, ""}, "End": {"End", 35, ""}, "PageUp": {"PageUp", 33, ""}, "PageDown": {"PageDown", 34, ""},
}

var modifierBits = map[string]int{"Alt": 1, "Control": 2, "Meta": 4, "Shift": 8}

// pressKey sends one key press. key is a DOM key name ("Enter", "a",
// "ArrowDown") optionally with modifiers: "Control+a", "Shift+Tab".
func pressKey(ctx context.Context, c *cdpConn, combo string, _ any) error {
	parts := strings.Split(combo, "+")
	key := parts[len(parts)-1]
	if key == "" && strings.HasSuffix(combo, "+") {
		key = "+"
	}
	mods := 0
	for _, m := range parts[:len(parts)-1] {
		bit, ok := modifierBits[m]
		if !ok {
			return fmt.Errorf("unknown modifier %q (use Alt, Control, Meta, Shift)", m)
		}
		mods |= bit
	}
	def, ok := keyDefs[key]
	if !ok {
		if len([]rune(key)) != 1 {
			return fmt.Errorf("unknown key %q", key)
		}
		up := strings.ToUpper(key)
		def = keyDef{code: "Key" + up, vk: int([]rune(up)[0]), text: key}
	}
	text := def.text
	if mods&(1|2|4) != 0 {
		text = "" // shortcuts do not insert characters
	}
	down := map[string]any{"type": "keyDown", "key": key, "code": def.code,
		"windowsVirtualKeyCode": def.vk, "modifiers": mods}
	if text != "" {
		down["text"] = text
	}
	if err := c.Call(ctx, "Input.dispatchKeyEvent", down, nil); err != nil {
		return err
	}
	return c.Call(ctx, "Input.dispatchKeyEvent", map[string]any{"type": "keyUp", "key": key, "code": def.code,
		"windowsVirtualKeyCode": def.vk, "modifiers": mods}, nil)
}

func (b *Browser) Press(ctx context.Context, keys []string) error {
	return b.with(ctx, func(c *cdpConn) error {
		for _, k := range keys {
			if err := pressKey(ctx, c, k, nil); err != nil {
				return err
			}
		}
		return nil
	})
}

// Scroll sends a mouse wheel event at (x, y) (default: viewport center).
func (b *Browser) Scroll(ctx context.Context, t Target, dx, dy float64) error {
	return b.with(ctx, func(c *cdpConn) error {
		x, y := 400.0, 300.0
		if t.Selector != "" || t.Ref != "" || (t.X != nil && t.Y != nil) {
			var err error
			if x, y, err = b.point(ctx, c, t); err != nil {
				return err
			}
		} else if v, err := evalValue(ctx, c, `({x: innerWidth/2, y: innerHeight/2})`); err == nil {
			var p struct{ X, Y float64 }
			if json.Unmarshal(v, &p) == nil {
				x, y = p.X, p.Y
			}
		}
		return mouse(ctx, c, "mouseWheel", x, y, map[string]any{"deltaX": dx, "deltaY": dy})
	})
}

// Eval runs a JS expression in the page and returns its JSON value.
func (b *Browser) Eval(ctx context.Context, expr string) (json.RawMessage, error) {
	var out json.RawMessage
	err := b.with(ctx, func(c *cdpConn) error {
		v, err := evalValue(ctx, c, expr)
		out = v
		return err
	})
	return out, err
}

// Screenshot captures the viewport (or the full page) as PNG or JPEG.
func (b *Browser) Screenshot(ctx context.Context, fullPage bool, format string, quality int) ([]byte, error) {
	var img []byte
	err := b.with(ctx, func(c *cdpConn) error {
		p := map[string]any{"format": format}
		if format == "jpeg" && quality > 0 {
			p["quality"] = quality
		}
		if fullPage {
			var m struct {
				CSSContentSize struct{ Width, Height float64 } `json:"cssContentSize"`
			}
			if err := c.Call(ctx, "Page.getLayoutMetrics", nil, &m); err != nil {
				return err
			}
			h := m.CSSContentSize.Height
			if h > 16384 {
				h = 16384
			}
			p["captureBeyondViewport"] = true
			p["clip"] = map[string]any{"x": 0, "y": 0, "width": m.CSSContentSize.Width, "height": h, "scale": 1}
		}
		var res struct {
			Data string `json:"data"`
		}
		if err := c.Call(ctx, "Page.captureScreenshot", p, &res); err != nil {
			return err
		}
		var err error
		img, err = base64.StdEncoding.DecodeString(res.Data)
		return err
	})
	return img, err
}

// ---- accessibility snapshot ----

type axValue struct {
	Value json.RawMessage `json:"value"`
}

func (v *axValue) str() string {
	if v == nil || len(v.Value) == 0 {
		return ""
	}
	var s string
	if json.Unmarshal(v.Value, &s) == nil {
		return s
	}
	return strings.Trim(string(v.Value), `"`)
}

type axNode struct {
	NodeID           string   `json:"nodeId"`
	Ignored          bool     `json:"ignored"`
	Role             *axValue `json:"role"`
	Name             *axValue `json:"name"`
	Value            *axValue `json:"value"`
	ChildIDs         []string `json:"childIds"`
	ParentID         string   `json:"parentId"`
	BackendDOMNodeID int64    `json:"backendDOMNodeId"`
	Properties       []struct {
		Name  string   `json:"name"`
		Value *axValue `json:"value"`
	} `json:"properties"`
}

var skipRoles = map[string]bool{"none": true, "generic": true, "LineBreak": true, "presentation": true}

var shownProps = map[string]bool{"focused": true, "checked": true, "disabled": true, "expanded": true,
	"selected": true, "level": true, "required": true, "pressed": true, "invalid": true}

// Snapshot returns the page's accessibility tree as indented text:
//
//   - heading "Welcome" [level=1] [ref=e12]
//   - button "Sign in" [ref=e15]
//
// Refs can be passed back to click/type. LLMs read this far better than raw HTML.
func (b *Browser) Snapshot(ctx context.Context, maxLines int) (PageInfo, string, error) {
	var pi PageInfo
	var sb strings.Builder
	err := b.with(ctx, func(c *cdpConn) error {
		pi = b.info(ctx, c)
		var res struct {
			Nodes []axNode `json:"nodes"`
		}
		if err := c.Call(ctx, "Accessibility.getFullAXTree", nil, &res); err != nil {
			return err
		}
		renderAXTree(&sb, res.Nodes, maxLines)
		return nil
	})
	return pi, sb.String(), err
}

func renderAXTree(sb *strings.Builder, nodes []axNode, maxLines int) {
	if len(nodes) == 0 {
		return
	}
	byID := make(map[string]*axNode, len(nodes))
	for i := range nodes {
		byID[nodes[i].NodeID] = &nodes[i]
	}
	lines := 0
	var walk func(n *axNode, depth int)
	walk = func(n *axNode, depth int) {
		if lines >= maxLines {
			return
		}
		role, name := n.Role.str(), strings.TrimSpace(n.Name.str())
		if role == "InlineTextBox" { // layout detail of StaticText
			return
		}
		show := !n.Ignored && !(skipRoles[role] && name == "") && role != "RootWebArea"
		if role == "StaticText" {
			// Text is usually already in the parent's name; show only
			// text that carries information on its own.
			parent := byID[n.ParentID]
			if parent != nil && strings.Contains(parent.Name.str(), name) {
				show = false
			}
		}
		childDepth := depth
		if show {
			fmt.Fprintf(sb, "%s- %s", strings.Repeat("  ", depth), role)
			if name != "" {
				if len(name) > 200 {
					name = name[:200] + "…"
				}
				fmt.Fprintf(sb, " %q", name)
			}
			if v := n.Value.str(); v != "" && v != name {
				if len(v) > 200 {
					v = v[:200] + "…"
				}
				fmt.Fprintf(sb, " value=%q", v)
			}
			for _, p := range n.Properties {
				if !shownProps[p.Name] {
					continue
				}
				pv := p.Value.str()
				if pv == "false" || pv == "" {
					continue
				}
				if pv == "true" {
					fmt.Fprintf(sb, " [%s]", p.Name)
				} else {
					fmt.Fprintf(sb, " [%s=%s]", p.Name, pv)
				}
			}
			if n.BackendDOMNodeID != 0 && role != "StaticText" {
				fmt.Fprintf(sb, " [ref=e%d]", n.BackendDOMNodeID)
			}
			sb.WriteByte('\n')
			lines++
			childDepth = depth + 1
		}
		for _, id := range n.ChildIDs {
			if ch, ok := byID[id]; ok {
				walk(ch, childDepth)
			}
		}
	}
	walk(&nodes[0], 0)
	if lines >= maxLines {
		fmt.Fprintf(sb, "… (truncated at %d lines)\n", maxLines)
	}
}
