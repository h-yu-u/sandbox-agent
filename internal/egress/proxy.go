package egress

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/time/rate"

	"github.com/h-yu-u/sandbox-agent/internal/metrics"
)

// Config configures a Proxy.
type Config struct {
	Secret       []byte       // shared with the managers (see Token)
	Policies     PolicySource // per-sandbox policies
	AllowNets    []*net.IPNet // private ranges sandboxes may still reach (normally none)
	AllowedPorts []int        // CONNECT / HTTP ports (default 80, 443)
	RatePerSec   float64      // new connections or requests per second per sandbox (default 20)
	Burst        int          // default 100
	Audit        func(Event)  // optional
	Log          *slog.Logger
	// Resolver and dialing can be replaced in tests.
	LookupIP func(ctx context.Context, host string) ([]net.IP, error)
}

// Event is an audit record.
type Event struct {
	SandboxID string `json:"sandbox_id"`
	Action    string `json:"action"` // egress.denied, egress.credential
	Host      string `json:"host"`
	Detail    string `json:"detail,omitempty"`
}

// Proxy is an http.Handler implementing an HTTP forward proxy (absolute-form
// requests and CONNECT).
type Proxy struct {
	cfg       Config
	log       *slog.Logger
	transport *http.Transport

	mu       sync.Mutex
	limiters map[string]*rate.Limiter
}

func New(cfg Config) *Proxy {
	if len(cfg.AllowedPorts) == 0 {
		cfg.AllowedPorts = []int{80, 443}
	}
	if cfg.RatePerSec == 0 {
		cfg.RatePerSec = 20
	}
	if cfg.Burst == 0 {
		cfg.Burst = 100
	}
	if cfg.LookupIP == nil {
		cfg.LookupIP = func(ctx context.Context, host string) ([]net.IP, error) {
			return net.DefaultResolver.LookupIP(ctx, "ip", host)
		}
	}
	p := &Proxy{cfg: cfg, log: cfg.Log, limiters: map[string]*rate.Limiter{}}
	if p.log == nil {
		p.log = slog.Default()
	}
	p.transport = &http.Transport{
		Proxy:                 nil, // never chain to the proxy's own environment
		DialContext:           p.dialChecked,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          200,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 5 * time.Minute,
	}
	return p
}

type denied struct{ msg string }

func (d denied) Error() string { return d.msg }

// dialChecked resolves the host itself and only dials public addresses, so
// a DNS answer pointing at the node or the metadata service is refused and
// the address checked is the address dialed.
func (p *Proxy) dialChecked(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	var ips []net.IP
	if ip := net.ParseIP(host); ip != nil {
		ips = []net.IP{ip}
	} else if ips, err = p.cfg.LookupIP(ctx, host); err != nil {
		return nil, err
	}
	var lastErr error = denied{fmt.Sprintf("%s resolves only to private addresses", host)}
	d := net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	for _, ip := range ips {
		if !publicIP(ip, p.cfg.AllowNets) {
			continue
		}
		c, err := d.DialContext(ctx, "tcp", net.JoinHostPort(ip.String(), port))
		if err == nil {
			return c, nil
		}
		lastErr = err
	}
	return nil, lastErr
}

func (p *Proxy) limiter(id string) *rate.Limiter {
	p.mu.Lock()
	defer p.mu.Unlock()
	l := p.limiters[id]
	if l == nil {
		if len(p.limiters) > 50000 {
			p.limiters = map[string]*rate.Limiter{}
		}
		l = rate.NewLimiter(rate.Limit(p.cfg.RatePerSec), p.cfg.Burst)
		p.limiters[id] = l
	}
	return l
}

func (p *Proxy) authenticate(r *http.Request) (string, bool) {
	h := r.Header.Get("Proxy-Authorization")
	enc, ok := strings.CutPrefix(h, "Basic ")
	if !ok {
		return "", false
	}
	raw, err := base64.StdEncoding.DecodeString(enc)
	if err != nil {
		return "", false
	}
	id, tok, ok := strings.Cut(string(raw), ":")
	if !ok || id == "" || !hmacEqual(tok, Token(p.cfg.Secret, id)) {
		return "", false
	}
	return id, true
}

func hmacEqual(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	var v byte
	for i := 0; i < len(a); i++ {
		v |= a[i] ^ b[i]
	}
	return v == 0
}

func (p *Proxy) audit(e Event) {
	p.log.Info("egress", "sandbox", e.SandboxID, "action", e.Action, "host", e.Host, "detail", e.Detail)
	if p.cfg.Audit != nil {
		p.cfg.Audit(e)
	}
}

func (p *Proxy) deny(w http.ResponseWriter, id, host, why string) {
	metrics.EgressRequests.WithLabelValues("denied").Inc()
	p.audit(Event{SandboxID: id, Action: "egress.denied", Host: host, Detail: why})
	http.Error(w, "egress denied: "+why, http.StatusForbidden)
}

func (p *Proxy) portAllowed(port string) bool {
	n, err := strconv.Atoi(port)
	if err != nil {
		return false
	}
	for _, a := range p.cfg.AllowedPorts {
		if a == n {
			return true
		}
	}
	return false
}

func (p *Proxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodConnect && !r.URL.IsAbs() {
		if r.URL.Path == "/healthz" {
			_, _ = w.Write([]byte("ok"))
			return
		}
		http.Error(w, "this is a forward proxy", http.StatusBadRequest)
		return
	}
	id, ok := p.authenticate(r)
	if !ok {
		w.Header().Set("Proxy-Authenticate", `Basic realm="sandbox egress"`)
		http.Error(w, "proxy authentication required", http.StatusProxyAuthRequired)
		return
	}
	pol, err := p.cfg.Policies.Policy(r.Context(), id)
	if err != nil {
		if isNotFound(err) {
			p.deny(w, id, r.Host, "unknown sandbox")
			return
		}
		p.log.Warn("egress policy", "sandbox", id, "err", err)
		http.Error(w, "egress policy unavailable", http.StatusBadGateway)
		return
	}
	if !p.limiter(id).Allow() {
		metrics.EgressRequests.WithLabelValues("rate_limited").Inc()
		http.Error(w, "egress rate limit exceeded", http.StatusTooManyRequests)
		return
	}
	if r.Method == http.MethodConnect {
		p.connect(w, r, id, pol)
		return
	}
	p.forward(w, r, id, pol)
}

func (p *Proxy) connect(w http.ResponseWriter, r *http.Request, id string, pol *Policy) {
	host, port, err := net.SplitHostPort(r.Host)
	if err != nil {
		http.Error(w, "bad CONNECT target", http.StatusBadRequest)
		return
	}
	if strings.HasSuffix(strings.ToLower(host), ".cred") {
		http.Error(w, "credential upstreams are plain http://"+host+" (the proxy adds TLS)", http.StatusBadRequest)
		return
	}
	if !p.portAllowed(port) {
		p.deny(w, id, r.Host, "port "+port+" not allowed")
		return
	}
	if !pol.Allows(host) {
		p.deny(w, id, host, "host not in allowlist")
		return
	}
	upstream, err := p.dialChecked(r.Context(), "tcp", r.Host)
	if err != nil {
		var d denied
		if errors.As(err, &d) {
			p.deny(w, id, host, d.msg)
			return
		}
		http.Error(w, "connect: "+err.Error(), http.StatusBadGateway)
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		upstream.Close()
		http.Error(w, "hijack unsupported", http.StatusInternalServerError)
		return
	}
	client, buf, err := hj.Hijack()
	if err != nil {
		upstream.Close()
		return
	}
	metrics.EgressRequests.WithLabelValues("allowed").Inc()
	metrics.EgressTunnels.Inc()
	defer metrics.EgressTunnels.Dec()
	_, _ = client.Write([]byte("HTTP/1.1 200 Connection established\r\n\r\n"))
	if n := buf.Reader.Buffered(); n > 0 {
		b, _ := buf.Reader.Peek(n)
		_, _ = upstream.Write(b)
	}
	go func() {
		_, _ = io.Copy(upstream, client)
		closeWrite(upstream)
	}()
	_, _ = io.Copy(client, upstream)
	client.Close()
	upstream.Close()
}

func closeWrite(c net.Conn) {
	if tc, ok := c.(interface{ CloseWrite() error }); ok {
		_ = tc.CloseWrite()
	}
}

var hopHeaders = []string{"Proxy-Authorization", "Proxy-Connection", "Proxy-Authenticate"}

func (p *Proxy) forward(w http.ResponseWriter, r *http.Request, id string, pol *Policy) {
	host := strings.ToLower(r.URL.Hostname())
	var cred *Credential
	if name, ok := strings.CutSuffix(host, ".cred"); ok {
		if cred = pol.credential(name); cred == nil {
			p.deny(w, id, host, "no credential named "+name)
			return
		}
	} else {
		port := r.URL.Port()
		if port == "" {
			port = "80"
		}
		if r.URL.Scheme != "http" || !p.portAllowed(port) {
			p.deny(w, id, r.URL.Host, "only http on allowed ports")
			return
		}
		if !pol.Allows(host) {
			p.deny(w, id, host, "host not in allowlist")
			return
		}
	}

	var target *url.URL
	if cred != nil {
		u, err := url.Parse(cred.Upstream)
		if err != nil || u.Host == "" {
			http.Error(w, "credential upstream misconfigured", http.StatusBadGateway)
			return
		}
		target = u
		metrics.EgressRequests.WithLabelValues("credential").Inc()
		p.audit(Event{SandboxID: id, Action: "egress.credential", Host: u.Host, Detail: cred.Name + " " + r.Method + " " + r.URL.Path})
	}
	if cred == nil {
		metrics.EgressRequests.WithLabelValues("allowed").Inc()
	}
	rp := &httputil.ReverseProxy{
		Transport: p.transport,
		Rewrite: func(pr *httputil.ProxyRequest) {
			for _, h := range hopHeaders {
				pr.Out.Header.Del(h)
			}
			if target == nil {
				pr.Out.URL = r.URL
				pr.Out.Host = r.URL.Host
				return
			}
			pr.Out.URL.Scheme, pr.Out.URL.Host = target.Scheme, target.Host
			pr.Out.URL.Path = strings.TrimRight(target.Path, "/") + r.URL.Path
			pr.Out.URL.RawPath = ""
			pr.Out.Host = target.Host
			// Whatever the sandbox sent for these headers is replaced.
			for k, v := range cred.Headers {
				pr.Out.Header.Set(k, v)
			}
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			var d denied
			if errors.As(err, &d) {
				p.deny(w, id, host, d.msg)
				return
			}
			http.Error(w, "upstream: "+err.Error(), http.StatusBadGateway)
		},
		FlushInterval: -1, // stream (SSE from model APIs)
	}
	if cred != nil {
		// Secret header values must never come back in a response.
		rp.ModifyResponse = func(resp *http.Response) error {
			for k := range cred.Headers {
				resp.Header.Del(k)
			}
			return nil
		}
	}
	rp.ServeHTTP(w, r)
}
