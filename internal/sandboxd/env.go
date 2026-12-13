package sandboxd

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// Env makes the page deterministic for replayable tests: a fixed start
// time, a seeded Math.random, fixed timezone/locale/viewport, near-instant
// CSS animations, scripted answers to alert/confirm/prompt and network
// recording or mocking. It is applied to every page connection; the page
// scripts take effect from the next navigation (or reload).
type Env struct {
	// Clock is an RFC 3339 time. The page's clock starts there at each
	// navigation and then runs at normal speed, so timers still work.
	Clock string `json:"clock,omitempty"`
	// Seed makes Math.random a seeded generator.
	Seed *int64 `json:"seed,omitempty"`
	// Timezone is an IANA name, e.g. "Asia/Shanghai".
	Timezone string `json:"timezone,omitempty"`
	// Locale is a BCP 47 tag, e.g. "zh-CN".
	Locale   string    `json:"locale,omitempty"`
	Viewport *Viewport `json:"viewport,omitempty"`
	// Animations=false shortens CSS transitions and animations to 1 ms so
	// they finish at once but still fire their end events.
	Animations *bool `json:"animations,omitempty"`
	// Dialogs answers alert/confirm/prompt without showing them: "accept"
	// or "dismiss". Empty leaves native dialogs alone (they block CDP).
	Dialogs string        `json:"dialogs,omitempty"`
	Network NetworkConfig `json:"network"`
}

type Viewport struct {
	Width  int     `json:"width"`
	Height int     `json:"height"`
	Scale  float64 `json:"scale,omitempty"`
}

func (e *Env) validate() error {
	if e.Clock != "" {
		if _, err := time.Parse(time.RFC3339, e.Clock); err != nil {
			return fmt.Errorf("clock must be RFC 3339, e.g. 2026-01-01T00:00:00+08:00: %w", err)
		}
	}
	switch e.Dialogs {
	case "", "accept", "dismiss":
	default:
		return fmt.Errorf("dialogs must be accept or dismiss, not %q", e.Dialogs)
	}
	if v := e.Viewport; v != nil && (v.Width <= 0 || v.Height <= 0) {
		return fmt.Errorf("viewport needs a positive width and height")
	}
	return e.Network.validate()
}

// envScript is the code injected into every new document.
func envScript(e Env) string {
	var parts []string
	if e.Clock != "" {
		t, _ := time.Parse(time.RFC3339, e.Clock)
		parts = append(parts, fmt.Sprintf(`(() => {
  const RealDate = Date, realNow = RealDate.now.bind(RealDate), off = %d - realNow();
  class FakeDate extends RealDate {
    constructor(...a) { if (a.length === 0) super(realNow() + off); else super(...a); }
    static now() { return realNow() + off; }
  }
  FakeDate.parse = RealDate.parse; FakeDate.UTC = RealDate.UTC;
  globalThis.Date = FakeDate;
})();`, t.UnixMilli()))
	}
	if e.Seed != nil {
		parts = append(parts, fmt.Sprintf(`(() => {
  let a = %d >>> 0;
  Math.random = function () {
    a = (a + 0x6D2B79F5) >>> 0; let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
})();`, *e.Seed))
	}
	if e.Animations != nil && !*e.Animations {
		parts = append(parts, `(() => {
  const css = "*,*::before,*::after{transition-duration:1ms!important;transition-delay:0s!important;animation-duration:1ms!important;animation-delay:0s!important;animation-iteration-count:1!important;caret-color:transparent!important;scroll-behavior:auto!important}";
  const add = () => { const s = document.createElement("style"); s.setAttribute("data-sandbox-env", ""); s.textContent = css; (document.head || document.documentElement).appendChild(s); };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", add); else add();
})();`)
	}
	if e.Dialogs != "" {
		parts = append(parts, fmt.Sprintf(`(() => {
  const accept = %t, log = (globalThis.__SANDBOX_DIALOGS__ = []);
  const rec = (type, m) => log.push({type, message: String(m ?? "")});
  window.alert = m => { rec("alert", m); };
  window.confirm = m => { rec("confirm", m); return accept; };
  window.prompt = (m, d) => { rec("prompt", m); return accept ? (d ?? "") : null; };
})();`, e.Dialogs == "accept"))
	}
	return strings.Join(parts, "\n")
}

// attach prepares a freshly dialled page connection: event handlers for
// network tracking, mocking and dialogs, then the environment.
func (b *Browser) attach(ctx context.Context, c *cdpConn) error {
	b.net.reset()
	c.subscribe(func(method string, params json.RawMessage) {
		switch {
		case strings.HasPrefix(method, "Network."):
			b.net.onEvent(method, params)
		case method == "Fetch.requestPaused":
			go b.onRequestPaused(c, params) // Call() must not run on the read loop
		case method == "Page.javascriptDialogOpening":
			if pol := b.net.dialogPolicy(); pol != "" {
				go func() {
					_ = c.Call(context.Background(), "Page.handleJavaScriptDialog", map[string]any{"accept": pol == "accept"}, nil)
				}()
			}
		}
	})
	return b.applyEnv(ctx, c)
}

func (b *Browser) applyEnv(ctx context.Context, c *cdpConn) error {
	e := b.env
	b.net.setPolicy(e.Dialogs, e.Network)
	if b.envScriptID != "" {
		_ = c.Call(ctx, "Page.removeScriptToEvaluateOnNewDocument", map[string]any{"identifier": b.envScriptID}, nil)
		b.envScriptID = ""
	}
	if src := envScript(e); src != "" {
		var res struct {
			Identifier string `json:"identifier"`
		}
		if err := c.Call(ctx, "Page.addScriptToEvaluateOnNewDocument", map[string]any{"source": src}, &res); err != nil {
			return err
		}
		b.envScriptID = res.Identifier
	}
	if err := c.Call(ctx, "Emulation.setTimezoneOverride", map[string]any{"timezoneId": e.Timezone}, nil); err != nil && e.Timezone != "" {
		return err
	}
	if err := c.Call(ctx, "Emulation.setLocaleOverride", map[string]any{"locale": e.Locale}, nil); err != nil && e.Locale != "" {
		return err
	}
	if v := e.Viewport; v != nil {
		scale := v.Scale
		if scale <= 0 {
			scale = 1
		}
		if err := c.Call(ctx, "Emulation.setDeviceMetricsOverride", map[string]any{
			"width": v.Width, "height": v.Height, "deviceScaleFactor": scale, "mobile": false}, nil); err != nil {
			return err
		}
	} else {
		_ = c.Call(ctx, "Emulation.clearDeviceMetricsOverride", nil, nil)
	}
	return b.applyNetwork(ctx, c)
}

// SetEnv replaces the environment; reload re-runs the page under it.
func (b *Browser) SetEnv(ctx context.Context, e Env, reload bool) error {
	if err := e.validate(); err != nil {
		return err
	}
	return b.with(ctx, func(c *cdpConn) error {
		if err := b.loadFixtures(e.Network); err != nil {
			return err
		}
		b.env = e
		if b.rec != nil {
			b.rec.env = e // the case replays under the latest environment
		}
		if err := b.applyEnv(ctx, c); err != nil {
			return err
		}
		if reload {
			return c.Call(ctx, "Page.reload", map[string]any{"ignoreCache": true}, nil)
		}
		return nil
	})
}

// Env returns the current environment.
func (b *Browser) Env() Env {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.env
}

// IdleResult says whether the page settled and what was still busy if not.
type IdleResult struct {
	Idle       bool   `json:"idle"`
	WaitedMS   int64  `json:"waited_ms"`
	Requests   int    `json:"requests,omitempty"`
	Busy       bool   `json:"busy,omitempty"`
	Animations int    `json:"animations,omitempty"`
	Error      string `json:"error,omitempty"`
}

const idleProbe = `(() => {
  const busy = !!document.querySelector("[data-agent-busy]");
  let anim = 0;
  if (document.getAnimations) for (const a of document.getAnimations()) {
    if (a.playState !== "running") continue;
    const it = a.effect && a.effect.getTiming ? a.effect.getTiming().iterations : 1;
    if (it !== Infinity) anim++;
  }
  return {busy, anim};
})()`

// waitIdle waits until, for `quiet` in a row, there is no request in flight
// (long-lived ones excluded), no [data-agent-busy] marker and no finite
// running animation. It gives up after timeout and reports what was busy.
func (b *Browser) waitIdle(ctx context.Context, c *cdpConn, quiet, timeout time.Duration) IdleResult {
	start := time.Now()
	var since time.Time
	var last IdleResult
	for {
		var probe struct {
			Busy bool `json:"busy"`
			Anim int  `json:"anim"`
		}
		v, err := evalValue(ctx, c, idleProbe)
		if err == nil {
			_ = json.Unmarshal(v, &probe)
		}
		last = IdleResult{Requests: b.net.inflight(), Busy: probe.Busy, Animations: probe.Anim}
		if err != nil {
			last.Error = err.Error()
		}
		if err == nil && last.Requests == 0 && !probe.Busy && probe.Anim == 0 {
			if since.IsZero() {
				since = time.Now()
			}
			if time.Since(since) >= quiet {
				last.Idle = true
				break
			}
		} else {
			since = time.Time{}
		}
		if time.Since(start) >= timeout || ctx.Err() != nil {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	last.WaitedMS = time.Since(start).Milliseconds()
	return last
}

// WaitIdle is waitIdle on the active page.
func (b *Browser) WaitIdle(ctx context.Context, quiet, timeout time.Duration) (IdleResult, error) {
	var r IdleResult
	err := b.with(ctx, func(c *cdpConn) error {
		r = b.waitIdle(ctx, c, quiet, timeout)
		return nil
	})
	return r, err
}
