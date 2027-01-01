// Package sandboxd implements the daemon that runs inside every sandbox.
//
// It is the single entry point to a sandbox: files, processes, terminals,
// the browser (CDP + noVNC), an optional web IDE and port previews are all
// served from one listening port, so the gateway outside only needs to know
// "sandbox ID -> sandboxd address".
package sandboxd

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"
)

// Config holds the daemon settings. Zero values are replaced by defaults.
type Config struct {
	// Addr is the listen address, e.g. ":49983".
	Addr string
	// Token, when set, is required as "Authorization: Bearer <token>",
	// the "X-Sandbox-Token" header, or the "token" query parameter
	// (the last form exists for browsers opening WebSocket / VNC URLs).
	Token string
	// Workspace is the default working directory, e.g. /workspace.
	Workspace string
	// CDPAddr is Chromium's remote debugging address (host:port).
	CDPAddr string
	// VNCAddr is the noVNC/websockify address (host:port).
	VNCAddr string
	// IDEAddr is the code-server address (host:port). Empty disables /ide/.
	IDEAddr string
	// Shell is used for string commands and terminals.
	Shell string
	// InternalPorts are hidden from /ports (sandboxd, CDP, VNC, IDE ...).
	InternalPorts []int
}

func (c *Config) setDefaults() {
	if c.Addr == "" {
		c.Addr = ":49983"
	}
	if c.Workspace == "" {
		c.Workspace = "/workspace"
	}
	if c.CDPAddr == "" {
		c.CDPAddr = "127.0.0.1:9222"
	}
	if c.VNCAddr == "" {
		c.VNCAddr = "127.0.0.1:6080"
	}
	if c.Shell == "" {
		c.Shell = "/bin/bash"
	}
}

// Server is the sandboxd HTTP server.
type Server struct {
	cfg     Config
	log     *slog.Logger
	procs   *ProcessManager
	ptys    *PTYManager
	browser *Browser
	mux     *http.ServeMux
	started time.Time
}

// New builds a Server with all routes registered.
func New(cfg Config, log *slog.Logger) *Server {
	cfg.setDefaults()
	if log == nil {
		log = slog.Default()
	}
	s := &Server{
		cfg:     cfg,
		log:     log,
		procs:   NewProcessManager(cfg.Shell, cfg.Workspace),
		ptys:    NewPTYManager(cfg.Shell, cfg.Workspace),
		browser: NewBrowser(cfg.CDPAddr),
		mux:     http.NewServeMux(),
		started: time.Now(),
	}
	s.browser.workspace = cfg.Workspace
	s.routes()
	return s
}

func (s *Server) routes() {
	m := s.mux
	m.HandleFunc("GET /health", s.handleHealth)

	// Files
	m.HandleFunc("GET /files/read", s.handleFileRead)
	m.HandleFunc("POST /files/write", s.handleFileWrite)
	m.HandleFunc("GET /files/list", s.handleFileList)
	m.HandleFunc("GET /files/stat", s.handleFileStat)
	m.HandleFunc("POST /files/mkdir", s.handleFileMkdir)
	m.HandleFunc("POST /files/move", s.handleFileMove)
	m.HandleFunc("DELETE /files", s.handleFileDelete)
	m.HandleFunc("GET /files/watch", s.handleFileWatch)

	// Processes
	m.HandleFunc("POST /process/run", s.handleProcessRun)
	m.HandleFunc("POST /process/start", s.handleProcessStart)
	m.HandleFunc("GET /process", s.handleProcessList)
	m.HandleFunc("GET /process/{id}", s.handleProcessGet)
	m.HandleFunc("GET /process/{id}/logs", s.handleProcessLogs)
	m.HandleFunc("POST /process/{id}/stdin", s.handleProcessStdin)
	m.HandleFunc("POST /process/{id}/kill", s.handleProcessKill)

	// Terminals
	m.HandleFunc("GET /pty", s.handlePTYAttach) // WebSocket
	m.HandleFunc("GET /pty/sessions", s.handlePTYList)
	m.HandleFunc("DELETE /pty/sessions/{id}", s.handlePTYClose)

	// Browser
	m.HandleFunc("GET /browser/cdp", s.handleBrowserCDPInfo)
	m.HandleFunc("POST /browser/goto", s.handleBrowserGoto)
	m.HandleFunc("POST /browser/click", s.handleBrowserClick)
	m.HandleFunc("POST /browser/type", s.handleBrowserType)
	m.HandleFunc("POST /browser/press", s.handleBrowserPress)
	m.HandleFunc("POST /browser/scroll", s.handleBrowserScroll)
	m.HandleFunc("POST /browser/eval", s.handleBrowserEval)
	m.HandleFunc("GET /browser/screenshot", s.handleBrowserScreenshot)
	m.HandleFunc("GET /browser/snapshot", s.handleBrowserSnapshot)
	s.agentRoutes(m)
	m.Handle("/cdp/", s.cdpProxy())

	// Ports and previews
	m.HandleFunc("GET /ports", s.handlePorts)
	m.HandleFunc("/proxy/{port}/", s.handlePortProxyPath)

	// Human views
	m.Handle("/vnc/", s.vncProxy())
	if s.cfg.IDEAddr != "" {
		m.Handle("/ide/", s.ideProxy())
	}
}

// ServeHTTP implements http.Handler: auth, preview-by-header routing, then the mux.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/health" && !s.authorized(r) {
		writeError(w, http.StatusUnauthorized, errors.New("missing or invalid sandbox token"))
		return
	}
	if s.cfg.Token != "" && r.URL.Query().Get("token") != "" {
		http.SetCookie(w, tokenCookie(s.cfg.Token, r.Header.Get("X-Forwarded-Prefix")))
	}
	// The preview gateway forwards "{port}-{id}.domain" requests with this
	// header so that the dev server sees the original path at "/".
	if p := r.Header.Get("X-Sandbox-Port"); p != "" {
		s.handlePortProxyHeader(w, r, p)
		return
	}
	s.mux.ServeHTTP(w, r)
}

func (s *Server) authorized(r *http.Request) bool {
	if s.cfg.Token == "" {
		return true
	}
	got := ""
	if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Bearer ") {
		got = strings.TrimPrefix(h, "Bearer ")
	} else if h := r.Header.Get("X-Sandbox-Token"); h != "" {
		got = h
	} else if q := r.URL.Query().Get("token"); q != "" {
		got = q
	} else if c, err := r.Cookie("sandbox_token"); err == nil {
		got = c.Value
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(s.cfg.Token)) == 1
}

// Close stops terminals, processes and the browser connection.
func (s *Server) Close() {
	s.ptys.CloseAll()
	s.procs.KillAll()
	s.browser.Close()
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status":     "ok",
		"uptime_s":   int(time.Since(s.started).Seconds()),
		"workspace":  s.cfg.Workspace,
		"ide":        s.cfg.IDEAddr != "",
		"processes":  len(s.procs.List()),
		"terminals":  len(s.ptys.List()),
		"browser_up": s.browser.Reachable(r.Context()),
	})
}

// ---- helpers ----

type apiError struct {
	Error string `json:"error"`
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, code int, err error) {
	writeJSON(w, code, apiError{Error: err.Error()})
}

func decodeJSON(r *http.Request, v any) error {
	dec := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 8<<20))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return errors.New("invalid JSON body: " + err.Error())
	}
	return nil
}
