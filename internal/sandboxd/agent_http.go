package sandboxd

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"time"
)

// Test-platform routes: the agent channel (kpc __AGENT_BRIDGE__), the
// deterministic environment, network fixtures, recording and idleness.

func (s *Server) agentRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /browser/agent/status", s.handleAgentStatus)
	m.HandleFunc("GET /browser/agent/snapshot", s.handleAgentSnapshot)
	m.HandleFunc("POST /browser/agent/query", s.handleAgentQuery)
	m.HandleFunc("POST /browser/agent/act", s.handleAgentAct)
	m.HandleFunc("GET /browser/env", s.handleEnvGet)
	m.HandleFunc("POST /browser/env", s.handleEnvSet)
	m.HandleFunc("GET /browser/idle", s.handleIdle)
	m.HandleFunc("GET /browser/network", s.handleNetwork)
	m.HandleFunc("POST /browser/record/start", s.handleRecordStart)
	m.HandleFunc("POST /browser/record/stop", s.handleRecordStop)
}

func (s *Server) handleAgentStatus(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := browserCtx(r)
	defer cancel()
	st, err := s.browser.AgentStatus(ctx)
	if err != nil {
		writeError(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) handleAgentSnapshot(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := browserCtx(r)
	defer cancel()
	v, err := s.browser.AgentSnapshot(ctx)
	if err != nil {
		writeError(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"components": v})
}

func (s *Server) handleAgentQuery(w http.ResponseWriter, r *http.Request) {
	var q json.RawMessage
	if err := decodeJSON(r, &q); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	ctx, cancel := browserCtx(r)
	defer cancel()
	v, err := s.browser.AgentQuery(ctx, q)
	if err != nil {
		writeError(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"results": v})
}

func (s *Server) handleAgentAct(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Steps         []AgentStep `json:"steps"`
		Strict        *bool       `json:"strict,omitempty"`
		Mode          string      `json:"mode,omitempty"`
		IdleTimeoutMS int         `json:"idle_timeout_ms,omitempty"`
	}
	if err := decodeJSON(r, &req); err != nil || len(req.Steps) == 0 {
		writeError(w, http.StatusBadRequest, errOr(err, "steps is required"))
		return
	}
	if req.Mode != "" && req.Mode != "semantic" && req.Mode != "interactive" {
		writeError(w, http.StatusBadRequest, errOr(nil, "mode must be semantic or interactive"))
		return
	}
	opt := ActOptions{Strict: req.Strict == nil || *req.Strict, Mode: req.Mode,
		IdleTimeout: time.Duration(req.IdleTimeoutMS) * time.Millisecond}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
	defer cancel()
	rep, err := s.browser.AgentAct(ctx, req.Steps, opt)
	if err != nil {
		writeError(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, rep)
}

func (s *Server) handleEnvGet(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.browser.Env())
}

func (s *Server) handleEnvSet(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Env
		Reload bool `json:"reload,omitempty"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	ctx, cancel := browserCtx(r)
	defer cancel()
	if err := s.browser.SetEnv(ctx, req.Env, req.Reload); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, s.browser.Env())
}

// GET /browser/idle?timeout_ms=10000&quiet_ms=300
func (s *Server) handleIdle(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	timeout, quiet := 10*time.Second, 300*time.Millisecond
	if n, err := strconv.Atoi(q.Get("timeout_ms")); err == nil && n > 0 {
		timeout = time.Duration(n) * time.Millisecond
	}
	if n, err := strconv.Atoi(q.Get("quiet_ms")); err == nil && n >= 0 {
		quiet = time.Duration(n) * time.Millisecond
	}
	ctx, cancel := context.WithTimeout(r.Context(), timeout+10*time.Second)
	defer cancel()
	res, err := s.browser.WaitIdle(ctx, quiet, timeout)
	if err != nil {
		writeError(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleNetwork(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.browser.NetworkStatus())
}

func (s *Server) handleRecordStart(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name string `json:"name,omitempty"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	if req.Name != "" && !caseName.MatchString(req.Name) {
		writeError(w, http.StatusBadRequest, errOr(nil, "name: use letters, digits, '.', '_' and '-'"))
		return
	}
	ctx, cancel := browserCtx(r)
	defer cancel()
	if err := s.browser.StartRecording(ctx, req.Name); err != nil {
		writeError(w, http.StatusConflict, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"recording": true, "name": req.Name})
}

func (s *Server) handleRecordStop(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Save *bool `json:"save,omitempty"` // default: save when the recording has a name
	}
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	cs, err := s.browser.StopRecording()
	if err != nil {
		writeError(w, http.StatusConflict, err)
		return
	}
	out := map[string]any{"case": cs}
	if (req.Save == nil || *req.Save) && cs.Name != "" {
		p, err := SaveCase(s.cfg.Workspace, cs)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}
		out["path"] = p
	}
	writeJSON(w, http.StatusOK, out)
}
