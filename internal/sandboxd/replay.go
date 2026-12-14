package sandboxd

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// ReplayOptions control RunCase.
type ReplayOptions struct {
	Act ActOptions
	// ScreenshotDir, when set, receives a PNG of the page at a failure.
	ScreenshotDir string
	// LoadTimeout bounds the initial navigation (default 30s).
	LoadTimeout time.Duration
}

// CaseReport is the result of one run of one case.
type CaseReport struct {
	Case       string        `json:"case"`
	Run        int           `json:"run"`
	OK         bool          `json:"ok"`
	Error      string        `json:"error,omitempty"`
	Steps      []StepResult  `json:"steps"`
	Network    NetworkStatus `json:"network"`
	Screenshot string        `json:"screenshot,omitempty"`
	Dialogs    any           `json:"dialogs,omitempty"`
	Started    time.Time     `json:"started"`
	DurationMS int64         `json:"duration_ms"`
}

// RunCase replays a case: environment, start page, then the steps in
// strict order. It stops at the first failing step.
func (b *Browser) RunCase(ctx context.Context, cs Case, run int, opt ReplayOptions) (rep CaseReport) {
	rep = CaseReport{Case: cs.Name, Run: run, Started: time.Now().UTC(), Steps: []StepResult{}}
	defer func() { rep.DurationMS = time.Since(rep.Started).Milliseconds() }()
	fail := func(err error) CaseReport {
		rep.OK, rep.Error = false, err.Error()
		rep.Network = b.NetworkStatus()
		rep.Screenshot = b.failShot(ctx, cs.Name, run, opt.ScreenshotDir)
		return rep
	}
	env := cs.Env
	if env.Network.Mode == netRecord { // a case never re-records by itself
		env.Network.Mode = netReplay
	}
	if err := b.SetEnv(ctx, env, false); err != nil {
		return fail(fmt.Errorf("env: %w", err))
	}
	if cs.App.URL != "" {
		u := cs.App.URL
		if !strings.Contains(u, "://") && !strings.HasPrefix(u, "about:") {
			u = "http://" + u
		}
		lt := opt.LoadTimeout
		if lt <= 0 {
			lt = 30 * time.Second
		}
		if _, _, err := b.Goto(ctx, u, lt); err != nil {
			return fail(fmt.Errorf("open %s: %w", u, err))
		}
		if _, err := b.WaitIdle(ctx, 300*time.Millisecond, 10*time.Second); err != nil {
			return fail(err)
		}
	}
	act, err := b.AgentAct(ctx, cs.Steps, opt.Act)
	rep.Steps = act.Steps
	if err != nil {
		return fail(err)
	}
	if !act.OK {
		return fail(fmt.Errorf("%s", act.Error))
	}
	rep.OK = true
	rep.Network = b.NetworkStatus()
	if v, err := b.Eval(ctx, `globalThis.__SANDBOX_DIALOGS__ || null`); err == nil && string(v) != "null" {
		var d any
		if json.Unmarshal(v, &d) == nil {
			rep.Dialogs = d
		}
	}
	return rep
}

func (b *Browser) failShot(ctx context.Context, name string, run int, dir string) string {
	if dir == "" {
		return ""
	}
	img, err := b.Screenshot(ctx, false, "png", 0)
	if err != nil {
		return ""
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return ""
	}
	p := filepath.Join(dir, fmt.Sprintf("%s-run%d-failed.png", name, run))
	if os.WriteFile(p, img, 0o644) != nil {
		return ""
	}
	return p
}
