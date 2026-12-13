package manager

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
)

// HTTPConfig configures the manager's HTTP API.
type HTTPConfig struct {
	// APIKey is required as "Authorization: Bearer <key>" on /v1 calls.
	// Empty disables auth (local development only).
	APIKey string
	// PublicURL is how clients reach the manager, e.g. http://localhost:8080.
	// Empty: derived from each request.
	PublicURL string
	// PreviewDomain enables "{port}-{id}.<domain>" preview hosts, e.g.
	// "localhost" (browsers resolve *.localhost to 127.0.0.1) or
	// "sandbox.example.com" with a wildcard DNS record.
	PreviewDomain string
	// PublicPreviews lets anyone with a preview URL in without the sandbox token.
	PublicPreviews bool
}

// Server is the manager's HTTP API + proxy.
type Server struct {
	m   *Manager
	cfg HTTPConfig
	mux *http.ServeMux
}

func NewServer(m *Manager, cfg HTTPConfig) *Server {
	s := &Server{m: m, cfg: cfg, mux: http.NewServeMux()}
	s.mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	s.mux.HandleFunc("POST /v1/sandboxes", s.auth(s.handleCreate))
	s.mux.HandleFunc("GET /v1/sandboxes", s.auth(s.handleList))
	s.mux.HandleFunc("GET /v1/sandboxes/{id}", s.auth(s.handleGet))
	s.mux.HandleFunc("DELETE /v1/sandboxes/{id}", s.auth(s.handleDelete))
	s.mux.HandleFunc("POST /v1/sandboxes/{id}/pause", s.auth(s.handlePause))
	s.mux.HandleFunc("POST /v1/sandboxes/{id}/resume", s.auth(s.handleResume))
	s.mux.HandleFunc("POST /v1/sandboxes/{id}/keepalive", s.auth(s.handleKeepalive))
	// Proxy to sandboxd. Authenticated either by the manager API key (the
	// sandbox token is then injected) or by the sandbox's own token, which
	// sandboxd checks; the latter lets browsers open VNC / IDE links.
	s.mux.HandleFunc("/v1/sandboxes/{id}/api/", s.handleProxy)
	return s
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if port, id, ok := s.previewHost(r.Host); ok {
		s.handlePreview(w, r, port, id)
		return
	}
	s.mux.ServeHTTP(w, r)
}

func (s *Server) apiKeyOK(r *http.Request) bool {
	if s.cfg.APIKey == "" {
		return true
	}
	// X-Node-Auth is used by the gateway so the client's own Authorization
	// header can travel untouched to a previewed app.
	if k := r.Header.Get("X-Node-Auth"); k != "" {
		return subtle.ConstantTimeCompare([]byte(k), []byte(s.cfg.APIKey)) == 1
	}
	h := r.Header.Get("Authorization")
	if !strings.HasPrefix(h, "Bearer ") {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(strings.TrimPrefix(h, "Bearer ")), []byte(s.cfg.APIKey)) == 1
}

func (s *Server) auth(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.apiKeyOK(r) {
			writeError(w, http.StatusUnauthorized, errors.New("missing or invalid API key"))
			return
		}
		h(w, r)
	}
}

// ---- views ----

type sandboxView struct {
	*Sandbox
	APIURL     string `json:"api_url"`
	VNCURL     string `json:"vnc_url"`
	IDEURL     string `json:"ide_url"`
	PreviewURL string `json:"preview_url,omitempty"` // template, replace {port}
}

func (s *Server) publicURL(r *http.Request) string {
	if s.cfg.PublicURL != "" {
		return strings.TrimSuffix(s.cfg.PublicURL, "/")
	}
	scheme := "http"
	if r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https" {
		scheme = "https"
	}
	return scheme + "://" + r.Host
}

func (s *Server) view(r *http.Request, sb *Sandbox) sandboxView {
	base := s.publicURL(r)
	api := base + "/v1/sandboxes/" + sb.ID + "/api"
	prefix := strings.TrimPrefix(api, base+"/")
	t := url.QueryEscape(sb.Token)
	v := sandboxView{
		Sandbox: sb,
		APIURL:  api,
		VNCURL:  api + "/vnc/vnc.html?token=" + t + "&autoconnect=1&resize=remote&path=" + url.QueryEscape(prefix+"/vnc/websockify"),
		IDEURL:  api + "/ide/?token=" + t,
	}
	if s.cfg.PreviewDomain != "" {
		u, err := url.Parse(base)
		if err == nil {
			port := u.Port()
			hostPort := "{port}-" + sb.ID + "." + s.cfg.PreviewDomain
			if port != "" {
				hostPort += ":" + port
			}
			v.PreviewURL = u.Scheme + "://" + hostPort + "/?token=" + t
		}
	}
	return v
}

// ---- handlers ----

func (s *Server) handleCreate(w http.ResponseWriter, r *http.Request) {
	var req CreateRequest
	if r.ContentLength != 0 {
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&req); err != nil {
			writeError(w, http.StatusBadRequest, fmt.Errorf("invalid JSON body: %w", err))
			return
		}
	}
	sb, err := s.m.Create(r.Context(), req)
	if errors.Is(err, ErrNodeFull) {
		writeError(w, http.StatusServiceUnavailable, err)
		return
	}
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusCreated, s.view(r, sb))
}

func (s *Server) handleList(w http.ResponseWriter, r *http.Request) {
	sbs, err := s.m.List(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err)
		return
	}
	out := make([]sandboxView, 0, len(sbs))
	for _, sb := range sbs {
		out = append(out, s.view(r, sb))
	}
	writeJSON(w, http.StatusOK, map[string]any{"sandboxes": out})
}

func (s *Server) result(w http.ResponseWriter, r *http.Request, sb *Sandbox, err error) {
	switch {
	case errors.Is(err, ErrNotFound):
		writeError(w, http.StatusNotFound, err)
	case err != nil:
		writeError(w, http.StatusInternalServerError, err)
	default:
		writeJSON(w, http.StatusOK, s.view(r, sb))
	}
}

func (s *Server) handleGet(w http.ResponseWriter, r *http.Request) {
	sb, err := s.m.Get(r.Context(), r.PathValue("id"))
	s.result(w, r, sb, err)
}

func (s *Server) handlePause(w http.ResponseWriter, r *http.Request) {
	sb, err := s.m.Pause(r.Context(), r.PathValue("id"))
	s.result(w, r, sb, err)
}

func (s *Server) handleResume(w http.ResponseWriter, r *http.Request) {
	sb, err := s.m.Resume(r.Context(), r.PathValue("id"))
	s.result(w, r, sb, err)
}

func (s *Server) handleKeepalive(w http.ResponseWriter, r *http.Request) {
	sb, err := s.m.Keepalive(r.Context(), r.PathValue("id"))
	s.result(w, r, sb, err)
}

func (s *Server) handleDelete(w http.ResponseWriter, r *http.Request) {
	keep := r.URL.Query().Get("keep_workspace")
	err := s.m.Delete(r.Context(), r.PathValue("id"), keep == "1" || keep == "true")
	switch {
	case errors.Is(err, ErrNotFound):
		writeError(w, http.StatusNotFound, err)
	case err != nil:
		writeError(w, http.StatusInternalServerError, err)
	default:
		writeJSON(w, http.StatusOK, map[string]any{"deleted": r.PathValue("id")})
	}
}

// ---- proxying ----

// proxyOpts says how a request is forwarded to sandboxd.
type proxyOpts struct {
	path        string // path on sandboxd
	prefix      string // public path prefix sandboxd is served under ("" = root)
	injectToken bool   // add the sandbox token (caller authenticated another way)
	previewPort string // forward to this port inside the sandbox (X-Sandbox-Port)
	fwdHost     string // public host the client used ("" = the request's Host)
	fwdProto    string // public scheme ("" = derived)
}

func (s *Server) proxyTo(w http.ResponseWriter, r *http.Request, sb *Sandbox, o proxyOpts) {
	target, err := url.Parse(sb.SandboxdURL)
	if err != nil || sb.SandboxdURL == "" {
		writeError(w, http.StatusBadGateway, errors.New("sandbox has no reachable API address"))
		return
	}
	done := s.m.Begin(sb.ID)
	defer done()
	rp := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(target)
			pr.Out.URL.Path = o.path
			pr.Out.URL.RawPath = ""
			pr.Out.Host = pr.In.Host
			pr.SetXForwarded()
			if o.fwdHost != "" {
				pr.Out.Host = o.fwdHost // dev servers check Host (e.g. vite allowedHosts)
				pr.Out.Header.Set("X-Forwarded-Host", o.fwdHost)
			}
			if o.fwdProto != "" {
				pr.Out.Header.Set("X-Forwarded-Proto", o.fwdProto)
			}
			pr.Out.Header.Del("X-Sandbox-Port")
			pr.Out.Header.Del("X-Node-Auth")
			pr.Out.Header.Del("X-Forwarded-Prefix")
			if o.prefix != "" {
				pr.Out.Header.Set("X-Forwarded-Prefix", o.prefix)
			}
			if o.previewPort != "" {
				pr.Out.Header.Set("X-Sandbox-Port", o.previewPort)
			}
			if o.injectToken {
				// X-Sandbox-Token, not Authorization, so an app's own
				// Authorization header reaches a previewed dev server.
				pr.Out.Header.Set("X-Sandbox-Token", sb.Token)
				if s.cfg.APIKey != "" && pr.Out.Header.Get("Authorization") == "Bearer "+s.cfg.APIKey {
					pr.Out.Header.Del("Authorization") // the manager key
				}
			} else if strings.HasPrefix(pr.Out.Header.Get("Authorization"), "Bearer ") && !s.isSandboxToken(pr.Out, sb) {
				pr.Out.Header.Del("Authorization") // never forward the manager key
			}
		},
		FlushInterval: -1,
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			writeError(w, http.StatusBadGateway, fmt.Errorf("sandbox %s unreachable: %v", sb.ID, err))
		},
	}
	rp.ServeHTTP(w, r)
}

func (s *Server) isSandboxToken(r *http.Request, sb *Sandbox) bool {
	got := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	return subtle.ConstantTimeCompare([]byte(got), []byte(sb.Token)) == 1
}

// /v1/sandboxes/{id}/api/... -> sandboxd /...
func (s *Server) handleProxy(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	sb, err := s.m.Ensure(r.Context(), id)
	if err != nil {
		s.result(w, r, nil, err)
		return
	}
	prefix := "/v1/sandboxes/" + id + "/api"
	path := strings.TrimPrefix(r.URL.Path, prefix)
	if path == "" {
		path = "/"
	}
	o := proxyOpts{path: path, prefix: prefix}
	if s.cfg.APIKey != "" && s.apiKeyOK(r) {
		// A trusted caller (the gateway in a multi-node setup) may say how
		// the client reached it, and ask for a preview port.
		o.injectToken = true
		o.previewPort = r.Header.Get("X-Sandbox-Port")
		o.fwdHost = r.Header.Get("X-Forwarded-Host")
		o.fwdProto = r.Header.Get("X-Forwarded-Proto")
		if p, ok := r.Header["X-Forwarded-Prefix"]; ok && len(p) > 0 {
			o.prefix = strings.TrimSuffix(p[0], "/") // "/" means served at the root
		}
	}
	s.proxyTo(w, r, sb, o)
}

// previewHost parses "{port}-{id}.<PreviewDomain>[:port]".
func (s *Server) previewHost(host string) (port, id string, ok bool) {
	if s.cfg.PreviewDomain == "" {
		return "", "", false
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	label, ok := strings.CutSuffix(strings.ToLower(host), "."+strings.ToLower(s.cfg.PreviewDomain))
	if !ok || strings.Contains(label, ".") {
		return "", "", false
	}
	port, id, ok = strings.Cut(label, "-")
	if !ok || !validID(id) {
		return "", "", false
	}
	if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 {
		return "", "", false
	}
	return port, id, true
}

func (s *Server) handlePreview(w http.ResponseWriter, r *http.Request, port, id string) {
	sb, err := s.m.Ensure(r.Context(), id)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			http.Error(w, "sandbox not found", http.StatusNotFound)
			return
		}
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	// Without PublicPreviews the visitor needs the sandbox token once
	// (?token=...), after which sandboxd's cookie keeps them in.
	s.proxyTo(w, r, sb, proxyOpts{path: r.URL.Path, injectToken: s.cfg.PublicPreviews, previewPort: port})
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}

func writeError(w http.ResponseWriter, code int, err error) {
	writeJSON(w, code, map[string]string{"error": err.Error()})
}
