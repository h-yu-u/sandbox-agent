// Package gateway is the public entry point to sandboxes:
//
//	{id}.<domain>         the sandbox's API, VNC, IDE and CDP (sandboxd)
//	{port}-{id}.<domain>  a dev server inside the sandbox (preview)
//
// It is stateless: access tokens are verified with the shared signing key,
// routes come from Redis, and paused sandboxes are woken through the
// control plane. Traffic is forwarded to the sandbox's node, which holds
// the real sandboxd token.
package gateway

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"

	"github.com/h-yu-u/sandbox-agent/internal/accesstoken"
	"github.com/h-yu-u/sandbox-agent/internal/metrics"
	"github.com/h-yu-u/sandbox-agent/internal/routes"
)

// Config configures the gateway.
type Config struct {
	Domain          string // e.g. "sandbox.example.com" (no port)
	SigningKey      []byte
	InternalSecret  string
	ControlPlaneURL string
	PublicPreviews  bool // previews need no token
	SecureCookies   bool // set when served over HTTPS
}

const cookieName = "sbx_access"

// Gateway is an http.Handler.
type Gateway struct {
	cfg    Config
	routes *routes.Store
	log    *slog.Logger
	hc     *http.Client

	app http.Handler // the bare domain: control plane API and workbench

	mu        sync.Mutex
	touched   map[string]time.Time // last Touch sent per sandbox (entries expire)
	lastSweep time.Time
	waking    singleflight.Group // one wake call per sandbox per gateway at a time
}

// touchEvery is how often a sandbox's activity is written to Redis at most.
const touchEvery = 5 * time.Second

func New(cfg Config, rt *routes.Store, log *slog.Logger) *Gateway {
	if log == nil {
		log = slog.Default()
	}
	cfg.Domain = strings.ToLower(strings.TrimPrefix(cfg.Domain, "."))
	if h, _, err := net.SplitHostPort(cfg.Domain); err == nil {
		cfg.Domain = h
	}
	g := &Gateway{cfg: cfg, routes: rt, log: log, hc: &http.Client{Timeout: 2 * time.Minute},
		touched: map[string]time.Time{}}
	g.app = g.appProxy()
	return g
}

// appProxy serves the bare domain from the control plane, so the workbench
// is same-site with every {id}.<domain> and preview host (their Lax cookies
// then work inside its iframes). Node-only /internal/ routes are not exposed.
func (g *Gateway) appProxy() http.Handler {
	target, err := url.Parse(g.cfg.ControlPlaneURL)
	if err != nil || target.Host == "" {
		return http.NotFoundHandler()
	}
	rp := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(target)
			pr.SetXForwarded()
			pr.Out.Host = target.Host
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			g.log.Warn("control plane unreachable", "err", err)
			http.Error(w, "control plane unreachable", http.StatusBadGateway)
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(path.Clean("/"+r.URL.Path), "/internal/") {
			http.NotFound(w, r)
			return
		}
		rp.ServeHTTP(w, r)
	})
}

func (g *Gateway) isAppHost(host string) bool {
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	return strings.EqualFold(strings.TrimSuffix(host, "."), g.cfg.Domain)
}

// parseHost returns (port, id) for "{port}-{id}.<domain>" or ("", id)
// for "{id}.<domain>".
func (g *Gateway) parseHost(host string) (port, id string, ok bool) {
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	label, ok := strings.CutSuffix(strings.ToLower(host), "."+g.cfg.Domain)
	if !ok || label == "" || strings.Contains(label, ".") {
		return "", "", false
	}
	if p, rest, found := strings.Cut(label, "-"); found {
		n, err := strconv.Atoi(p)
		if err != nil || n < 1 || n > 65535 || !validID(rest) {
			return "", "", false
		}
		return p, rest, true
	}
	return "", label, validID(label)
}

func validID(id string) bool {
	if len(id) == 0 || len(id) > 32 {
		return false
	}
	for _, r := range id {
		if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9') {
			return false
		}
	}
	return true
}

func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	sw := &metrics.StatusWriter{ResponseWriter: w, Status: http.StatusOK}
	kind := g.serve(sw, r)
	code := metrics.Code(sw.Status)
	metrics.GatewayRequests.WithLabelValues(kind, code).Inc()
	if kind != "stream" {
		metrics.HTTPRequests.WithLabelValues("gateway", code).Observe(time.Since(start).Seconds())
	}
}

// serve handles a request and says what it was: api, preview, stream, app
// or other.
func (g *Gateway) serve(w http.ResponseWriter, r *http.Request) string {
	port, id, ok := g.parseHost(r.Host)
	if !ok {
		if g.isAppHost(r.Host) {
			g.app.ServeHTTP(w, r)
			return "app"
		}
		if r.URL.Path == "/healthz" {
			w.Write([]byte("ok"))
			return "other"
		}
		http.Error(w, "unknown host", http.StatusNotFound)
		return "other"
	}
	kind := "api"
	if port != "" {
		kind = "preview"
	}
	preview := port != ""
	if !preview {
		// The API is used cross-origin (SDKs in browsers, the workbench).
		// Auth is a bearer token, never an ambient credential for other
		// origins, so a wildcard is safe.
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Expose-Headers", "*")
		if r.Method == http.MethodOptions && r.Header.Get("Access-Control-Request-Method") != "" {
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Access-Token")
			w.Header().Set("Access-Control-Max-Age", "600")
			w.WriteHeader(http.StatusNoContent)
			return kind
		}
	}

	claims, fromQuery, err := g.authenticate(r, id)
	if err != nil && !(preview && g.cfg.PublicPreviews) {
		g.deny(w, r, preview, err)
		return kind
	}
	if fromQuery {
		http.SetCookie(w, &http.Cookie{Name: cookieName, Value: r.URL.Query().Get("access_token"), Path: "/",
			HttpOnly: true, Secure: g.cfg.SecureCookies, SameSite: http.SameSiteLaxMode,
			Expires: time.Unix(claims.Expires, 0)})
	}

	rt, err := g.route(r.Context(), id)
	if err != nil {
		switch {
		case errors.Is(err, routes.ErrNoRoute):
			http.Error(w, "sandbox not found", http.StatusNotFound)
		default:
			g.log.Warn("route", "id", id, "err", err)
			http.Error(w, "sandbox unavailable: "+err.Error(), http.StatusBadGateway)
		}
		return kind
	}
	g.touch(id)
	if isLongLived(r) {
		kind = "stream"
		metrics.GatewayStreams.Inc()
		defer metrics.GatewayStreams.Dec()
		stop := g.keepTouching(id)
		defer stop()
	}

	rec := &statusRecorder{ResponseWriter: w, status: 200}
	g.forward(rec, r, rt, port)
	if !preview && auditWorthy(r) {
		ip, _, _ := net.SplitHostPort(r.RemoteAddr)
		if err := g.routes.Audit(context.WithoutCancel(r.Context()), routes.AuditEvent{
			SandboxID: id, OrgID: rt.OrgID, Method: r.Method, Path: r.URL.Path, Status: rec.status, RemoteIP: ip, At: time.Now().Unix(),
		}); err != nil {
			g.log.Warn("audit", "err", err)
		}
	}
	return kind
}

// authenticate finds and verifies an access token for sandbox id.
func (g *Gateway) authenticate(r *http.Request, id string) (accesstoken.Claims, bool, error) {
	var tok string
	fromQuery := false
	if q := r.URL.Query().Get("access_token"); q != "" {
		tok, fromQuery = q, true
	} else if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Bearer sbx1.") {
		tok = strings.TrimPrefix(h, "Bearer ")
	} else if h := r.Header.Get("X-Access-Token"); h != "" {
		tok = h
	} else if c, err := r.Cookie(cookieName); err == nil {
		tok = c.Value
	}
	if tok == "" {
		return accesstoken.Claims{}, false, errors.New("access token required")
	}
	c, err := accesstoken.Verify(g.cfg.SigningKey, tok)
	if err != nil {
		return c, false, err
	}
	if c.SandboxID != id {
		return c, false, errors.New("access token is for another sandbox")
	}
	return c, fromQuery, nil
}

func (g *Gateway) deny(w http.ResponseWriter, r *http.Request, preview bool, err error) {
	if preview && strings.Contains(r.Header.Get("Accept"), "text/html") {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusUnauthorized)
		fmt.Fprintf(w, `<!doctype html><title>Sandbox preview</title><body style="font:16px system-ui;margin:3em">
<h2>This preview needs an access token</h2><p>Open the preview link from your sandbox (it ends in <code>?access_token=…</code>). %s</p>`, htmlEscape(err.Error()))
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusUnauthorized)
	fmt.Fprintf(w, `{"error":%q}`+"\n", err.Error())
}

// route returns a running route, waking the sandbox if it is paused.
func (g *Gateway) route(ctx context.Context, id string) (routes.Route, error) {
	rt, err := g.routes.Get(ctx, id)
	if err != nil {
		return rt, err
	}
	switch rt.State {
	case "running":
		return rt, nil
	case "creating":
		return rt, errors.New("sandbox is still starting")
	case "paused", "hibernated", "stopped":
	default:
		return rt, fmt.Errorf("sandbox is %s", rt.State)
	}
	// One wake call per sandbox per gateway at a time; the others wait for
	// it. The call outlives the request that started it.
	start := time.Now()
	v, err, _ := g.waking.Do(id, func() (any, error) {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Minute)
		defer cancel()
		if rt, err := g.routes.Get(ctx, id); err != nil || rt.State == "running" {
			return rt, err
		}
		g.log.Info("waking sandbox", "id", id)
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, g.cfg.ControlPlaneURL+"/internal/sandboxes/"+id+"/wake", nil)
		req.Header.Set("Authorization", "Bearer "+g.cfg.InternalSecret)
		resp, err := g.hc.Do(req)
		if err != nil {
			return routes.Route{}, fmt.Errorf("wake: %w", err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return routes.Route{}, fmt.Errorf("wake: control plane answered %s", resp.Status)
		}
		return g.routes.Get(ctx, id)
	})
	if err != nil {
		metrics.Since(metrics.Wake.WithLabelValues("error"), start)
		return rt, err
	}
	metrics.Since(metrics.Wake.WithLabelValues("ok"), start)
	return v.(routes.Route), nil
}

// touch records activity at most every 5 seconds per sandbox.
func (g *Gateway) touch(id string) {
	if !g.shouldTouch(id, time.Now()) {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = g.routes.Touch(ctx, id)
	}()
}

// shouldTouch rate-limits touch per sandbox.
func (g *Gateway) shouldTouch(id string, now time.Time) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if now.Sub(g.touched[id]) < touchEvery {
		return false
	}
	g.touched[id] = now
	// An entry older than touchEvery acts like no entry, so drop those now
	// and then: the map stays the size of the recently active sandboxes.
	if now.Sub(g.lastSweep) > time.Minute {
		for k, t := range g.touched {
			if now.Sub(t) >= touchEvery {
				delete(g.touched, k)
			}
		}
		g.lastSweep = now
	}
	return true
}

// keepTouching keeps a sandbox awake while a terminal, VNC session or log
// stream is open.
func (g *Gateway) keepTouching(id string) func() {
	done := make(chan struct{})
	go func() {
		t := time.NewTicker(30 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-t.C:
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				_ = g.routes.Touch(ctx, id)
				cancel()
			}
		}
	}()
	return func() { close(done) }
}

func isLongLived(r *http.Request) bool {
	return strings.EqualFold(r.Header.Get("Upgrade"), "websocket") ||
		r.URL.Query().Get("follow") == "1" || r.URL.Query().Get("stream") == "1"
}

func auditWorthy(r *http.Request) bool {
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		// Opening a terminal is a GET (WebSocket); it is worth recording.
		return r.URL.Path == "/pty"
	}
	return true
}

func (g *Gateway) forward(w http.ResponseWriter, r *http.Request, rt routes.Route, previewPort string) {
	target, err := url.Parse(rt.NodeURL)
	if err != nil {
		http.Error(w, "bad node address", http.StatusBadGateway)
		return
	}
	scheme := "http"
	if r.TLS != nil || g.cfg.SecureCookies {
		scheme = "https"
	}
	rp := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(target)
			pr.Out.URL.Path = "/v1/sandboxes/" + rt.SandboxID + "/api" + pr.In.URL.Path
			pr.Out.URL.RawPath = ""
			pr.SetXForwarded()
			pr.Out.Header.Set("X-Forwarded-Host", pr.In.Host)
			pr.Out.Header.Set("X-Forwarded-Proto", scheme)
			pr.Out.Header.Set("X-Forwarded-Prefix", "/") // served at the host root
			pr.Out.Header.Del("X-Sandbox-Port")
			pr.Out.Header.Del("X-Sandbox-Token")
			if previewPort != "" {
				pr.Out.Header.Set("X-Sandbox-Port", previewPort)
			}
			// Remove our credentials; keep the app's own.
			if strings.HasPrefix(pr.Out.Header.Get("Authorization"), "Bearer sbx1.") {
				pr.Out.Header.Del("Authorization")
			}
			pr.Out.Header.Del("X-Access-Token")
			if q := pr.Out.URL.Query(); q.Has("access_token") {
				q.Del("access_token")
				pr.Out.URL.RawQuery = q.Encode()
			}
			removeCookie(pr.Out, cookieName)
			// The node only trusts forwarded headers from holders of the
			// internal secret. Preview apps may send their own Authorization
			// header, so the secret travels in its own header.
			pr.Out.Header.Set("X-Node-Auth", g.cfg.InternalSecret)
		},
		FlushInterval: -1,
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			g.log.Warn("forward", "id", rt.SandboxID, "err", err)
			http.Error(w, "sandbox unreachable", http.StatusBadGateway)
		},
	}
	rp.ServeHTTP(w, r)
}

func removeCookie(r *http.Request, name string) {
	cs := r.Cookies()
	if len(cs) == 0 {
		return
	}
	r.Header.Del("Cookie")
	for _, c := range cs {
		if c.Name != name {
			r.AddCookie(c)
		}
	}
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (s *statusRecorder) WriteHeader(code int) {
	s.status = code
	s.ResponseWriter.WriteHeader(code)
}

// Unwrap lets http.ResponseController (flush, hijack for WebSockets) work.
func (s *statusRecorder) Unwrap() http.ResponseWriter { return s.ResponseWriter }

func htmlEscape(s string) string {
	var b bytes.Buffer
	for _, r := range s {
		switch r {
		case '<':
			b.WriteString("&lt;")
		case '>':
			b.WriteString("&gt;")
		case '&':
			b.WriteString("&amp;")
		case '"':
			b.WriteString("&quot;")
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}
