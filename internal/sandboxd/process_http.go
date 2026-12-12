package sandboxd

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// ndjson writes one JSON object per line and flushes.
type ndjson struct {
	w  http.ResponseWriter
	rc *http.ResponseController
}

func newNDJSON(w http.ResponseWriter) *ndjson {
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	return &ndjson{w: w, rc: http.NewResponseController(w)}
}

func (n *ndjson) send(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	if _, err := n.w.Write(append(b, '\n')); err != nil {
		return err
	}
	return n.rc.Flush()
}

// decodeSpec reads a CommandSpec and resolves a relative cwd against the workspace.
func (s *Server) decodeSpec(r *http.Request) (CommandSpec, error) {
	var spec CommandSpec
	if err := decodeJSON(r, &spec); err != nil {
		return spec, err
	}
	if spec.Cwd != "" {
		cwd, err := s.resolve(spec.Cwd)
		if err != nil {
			return spec, err
		}
		spec.Cwd = cwd
	}
	return spec, nil
}

func wantsStream(r *http.Request) bool {
	q := r.URL.Query().Get("stream")
	return q == "1" || q == "true" || strings.Contains(r.Header.Get("Accept"), "application/x-ndjson")
}

// POST /process/run  body: CommandSpec
//
// Without streaming: returns RunResult as JSON.
// With ?stream=1: NDJSON lines {"type":"stdout"|"stderr","data":...}
// followed by {"type":"exit", ...RunResult without stdout/stderr}.
func (s *Server) handleProcessRun(w http.ResponseWriter, r *http.Request) {
	spec, err := s.decodeSpec(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	if !wantsStream(r) {
		res, err := s.procs.Run(r.Context(), spec, nil)
		if err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}
		writeJSON(w, http.StatusOK, res)
		return
	}
	out := newNDJSON(w)
	res, err := s.procs.Run(r.Context(), spec, func(c Chunk) {
		_ = out.send(map[string]any{"type": c.Stream, "data": c.Data})
	})
	if err != nil {
		_ = out.send(map[string]any{"type": "error", "error": err.Error()})
		return
	}
	_ = out.send(map[string]any{
		"type": "exit", "exit_code": res.ExitCode, "duration_ms": res.DurationMS,
		"timed_out": res.TimedOut, "truncated": res.Truncated,
	})
}

// POST /process/start  body: CommandSpec  -> Process
func (s *Server) handleProcessStart(w http.ResponseWriter, r *http.Request) {
	spec, err := s.decodeSpec(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	p, err := s.procs.Start(spec)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusCreated, p.snapshot())
}

func (s *Server) handleProcessList(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"processes": s.procs.List()})
}

func (s *Server) lookupProcess(w http.ResponseWriter, r *http.Request) (*Process, bool) {
	p, ok := s.procs.Get(r.PathValue("id"))
	if !ok {
		writeError(w, http.StatusNotFound, errors.New("no such process"))
	}
	return p, ok
}

func (s *Server) handleProcessGet(w http.ResponseWriter, r *http.Request) {
	if p, ok := s.lookupProcess(w, r); ok {
		writeJSON(w, http.StatusOK, p.snapshot())
	}
}

// GET /process/{id}/logs?offset=0&follow=1
//
// Without follow: {"chunks":[...],"next_offset":N,"status":...}.
// With follow: NDJSON chunks until the process exits or the client leaves,
// then {"type":"exit","exit_code":N}.
func (s *Server) handleProcessLogs(w http.ResponseWriter, r *http.Request) {
	p, ok := s.lookupProcess(w, r)
	if !ok {
		return
	}
	var from int64
	if v := r.URL.Query().Get("offset"); v != "" {
		from, _ = strconv.ParseInt(v, 10, 64)
	}
	follow := r.URL.Query().Get("follow")
	if follow != "1" && follow != "true" {
		chunks, _, _ := p.out.Since(from)
		next := from
		for _, c := range chunks {
			next = c.Offset + int64(len(c.Data))
		}
		if chunks == nil {
			chunks = []Chunk{}
		}
		snap := p.snapshot()
		writeJSON(w, http.StatusOK, map[string]any{
			"chunks": chunks, "next_offset": next, "status": snap.Status, "exit_code": snap.ExitCode,
		})
		return
	}
	out := newNDJSON(w)
	keepalive := time.NewTicker(15 * time.Second)
	defer keepalive.Stop()
	for {
		chunks, notify, closed := p.out.Since(from)
		for _, c := range chunks {
			if err := out.send(map[string]any{"type": c.Stream, "data": c.Data, "offset": c.Offset}); err != nil {
				return
			}
			from = c.Offset + int64(len(c.Data))
		}
		if closed {
			snap := p.snapshot()
			_ = out.send(map[string]any{"type": "exit", "exit_code": snap.ExitCode})
			return
		}
		select {
		case <-r.Context().Done():
			return
		case <-notify:
		case <-keepalive.C:
			if err := out.send(map[string]any{"type": "keepalive"}); err != nil {
				return
			}
		}
	}
}

// POST /process/{id}/stdin  body: raw bytes (?close=1 closes stdin afterwards)
func (s *Server) handleProcessStdin(w http.ResponseWriter, r *http.Request) {
	p, ok := s.lookupProcess(w, r)
	if !ok {
		return
	}
	n, err := io.Copy(p.stdin, http.MaxBytesReader(w, r.Body, 8<<20))
	if err != nil {
		writeError(w, http.StatusConflict, err)
		return
	}
	if c := r.URL.Query().Get("close"); c == "1" || c == "true" {
		_ = p.stdin.Close()
	}
	writeJSON(w, http.StatusOK, map[string]any{"bytes": n})
}

// POST /process/{id}/kill?signal=TERM
func (s *Server) handleProcessKill(w http.ResponseWriter, r *http.Request) {
	p, ok := s.lookupProcess(w, r)
	if !ok {
		return
	}
	sig := syscall.SIGTERM
	switch strings.ToUpper(strings.TrimPrefix(strings.ToUpper(r.URL.Query().Get("signal")), "SIG")) {
	case "", "TERM":
	case "KILL":
		sig = syscall.SIGKILL
	case "INT":
		sig = syscall.SIGINT
	case "HUP":
		sig = syscall.SIGHUP
	default:
		writeError(w, http.StatusBadRequest, errors.New("signal must be TERM, KILL, INT or HUP"))
		return
	}
	if p.snapshot().Status == "running" {
		s.procs.Kill(p, sig)
	}
	writeJSON(w, http.StatusOK, p.snapshot())
}
