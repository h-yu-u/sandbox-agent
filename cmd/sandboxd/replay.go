package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/h-yu-u/sandbox-agent/internal/sandboxd"
)

// replayReport is the file `sandboxd replay` writes.
type replayReport struct {
	OK      bool                   `json:"ok"`
	Mode    string                 `json:"mode"`
	Strict  bool                   `json:"strict"`
	Repeat  int                    `json:"repeat"`
	Passed  int                    `json:"passed"`
	Failed  int                    `json:"failed"`
	Started time.Time              `json:"started"`
	Runs    []sandboxd.CaseReport  `json:"runs"`
	Summary map[string]caseSummary `json:"summary"`
}

type caseSummary struct {
	Runs   int  `json:"runs"`
	Passed int  `json:"passed"`
	Stable bool `json:"stable"` // every run had the same outcome
}

const replayUsage = `usage: sandboxd replay [flags] <case.json | dir> ...

Replays recorded test cases against the sandbox's Chromium and writes a
JSON report. Exit status is 0 only when every run of every case passed.
Directories are searched for *.json (default: <workspace>/.sandbox/replay/cases).

`

func runReplay(args []string) int {
	fs := flag.NewFlagSet("replay", flag.ContinueOnError)
	fs.Usage = func() { fmt.Fprint(fs.Output(), replayUsage); fs.PrintDefaults() }
	cdp := fs.String("cdp", env("SANDBOXD_CDP_ADDR", "127.0.0.1:9222"), "Chromium remote debugging address")
	ws := fs.String("workspace", env("SANDBOXD_WORKSPACE", "/workspace"), "workspace (fixture dirs are relative to it)")
	repeat := fs.Int("repeat", 1, "runs per case (to check that replays are stable)")
	mode := fs.String("mode", "semantic", "semantic (bridge.act) or interactive (real input events where possible)")
	strict := fs.Bool("strict", true, "fail steps whose action returned false, unmet expects and network misses")
	out := fs.String("out", "", "report file (default <workspace>/.sandbox/replay/reports/<time>.json)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *mode != "semantic" && *mode != "interactive" {
		fmt.Fprintln(os.Stderr, "replay: -mode must be semantic or interactive")
		return 2
	}
	paths := fs.Args()
	if len(paths) == 0 {
		paths = []string{filepath.Join(*ws, sandboxd.CaseDir)}
	}
	files, err := caseFiles(paths)
	if err != nil {
		fmt.Fprintln(os.Stderr, "replay:", err)
		return 2
	}
	if len(files) == 0 {
		fmt.Fprintln(os.Stderr, "replay: no case files found")
		return 2
	}
	if *repeat < 1 {
		*repeat = 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	b := sandboxd.NewBrowser(*cdp)
	b.SetWorkspace(*ws)
	defer b.Close()
	started := time.Now().UTC()
	rep := replayReport{OK: true, Mode: *mode, Strict: *strict, Repeat: *repeat, Started: started,
		Summary: map[string]caseSummary{}}
	shots := filepath.Join(*ws, ".sandbox/replay/reports", started.Format("20060102-150405")+"-shots")
	for _, f := range files {
		cs, err := sandboxd.LoadCase(f)
		if err != nil {
			fmt.Fprintln(os.Stderr, "replay:", err)
			rep.OK = false
			rep.Failed++
			continue
		}
		sum := caseSummary{}
		for run := 1; run <= *repeat; run++ {
			r := b.RunCase(ctx, cs, run, sandboxd.ReplayOptions{
				Act:           sandboxd.ActOptions{Strict: *strict, Mode: *mode},
				ScreenshotDir: shots,
			})
			rep.Runs = append(rep.Runs, r)
			sum.Runs++
			status := "PASS"
			if r.OK {
				sum.Passed++
				rep.Passed++
			} else {
				status = "FAIL"
				rep.Failed++
				rep.OK = false
			}
			fmt.Printf("%s  %s  run %d/%d  %d steps  %dms", status, cs.Name, run, *repeat, len(r.Steps), r.DurationMS)
			if r.Error != "" {
				fmt.Printf("  %s", r.Error)
			}
			fmt.Println()
			if ctx.Err() != nil {
				break
			}
		}
		sum.Stable = sum.Passed == 0 || sum.Passed == sum.Runs
		rep.Summary[cs.Name] = sum
	}
	if *out == "" {
		*out = filepath.Join(*ws, ".sandbox/replay/reports", started.Format("20060102-150405")+".json")
	}
	if err := writeReport(*out, rep); err != nil {
		fmt.Fprintln(os.Stderr, "replay: write report:", err)
		return 2
	}
	fmt.Printf("%d passed, %d failed; report: %s\n", rep.Passed, rep.Failed, *out)
	if !rep.OK {
		return 1
	}
	return 0
}

func caseFiles(paths []string) ([]string, error) {
	var out []string
	for _, p := range paths {
		st, err := os.Stat(p)
		if err != nil {
			return nil, err
		}
		if !st.IsDir() {
			out = append(out, p)
			continue
		}
		ents, err := os.ReadDir(p)
		if err != nil {
			return nil, err
		}
		var names []string
		for _, e := range ents {
			if !e.IsDir() && strings.HasSuffix(e.Name(), ".json") {
				names = append(names, filepath.Join(p, e.Name()))
			}
		}
		sort.Strings(names)
		out = append(out, names...)
	}
	return out, nil
}

func writeReport(path string, rep replayReport) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	b, err := json.MarshalIndent(rep, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, append(b, '\n'), 0o644)
}
