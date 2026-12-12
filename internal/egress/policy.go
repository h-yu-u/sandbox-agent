// Package egress is the outbound proxy for sandboxes. Sandboxes sit on a
// network with no route out; their only way to the internet is this proxy,
// which authenticates each sandbox, applies its host allowlist, refuses
// private addresses, rate-limits, and injects credentials for configured
// upstreams so that API keys never enter the sandbox.
package egress

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Policy is what one sandbox may reach.
type Policy struct {
	// Allow lists host patterns: "example.com", "*.example.com" (subdomains
	// only), or "*" (any public host). Empty means nothing.
	Allow []string `json:"allow"`
	// Credentials are upstreams reached at http://<name>.cred through the
	// proxy; the proxy adds the headers and talks TLS to the upstream.
	Credentials []Credential `json:"credentials,omitempty"`
}

// Credential is an upstream with secret headers.
type Credential struct {
	Name     string            `json:"name"`     // reached as http://<name>.cred
	Upstream string            `json:"upstream"` // e.g. https://api.anthropic.com
	Headers  map[string]string `json:"headers"`  // e.g. {"x-api-key": "sk-ant-..."}
}

// Allows reports whether host (no port) matches the allowlist.
func (p *Policy) Allows(host string) bool {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	for _, pat := range p.Allow {
		pat = strings.ToLower(strings.TrimSpace(pat))
		switch {
		case pat == "*":
			return true
		case strings.HasPrefix(pat, "*."):
			if strings.HasSuffix(host, pat[1:]) {
				return true
			}
		case host == pat:
			return true
		}
	}
	return false
}

func (p *Policy) credential(name string) *Credential {
	for i := range p.Credentials {
		if strings.EqualFold(p.Credentials[i].Name, name) {
			return &p.Credentials[i]
		}
	}
	return nil
}

// Token is the proxy password of a sandbox: the manager puts it in the
// sandbox's HTTP_PROXY URL, the proxy checks it. Both derive it from a
// shared secret, so the proxy needs no lookup to know who is calling.
func Token(secret []byte, sandboxID string) string {
	m := hmac.New(sha256.New, secret)
	m.Write([]byte("egress:" + sandboxID))
	return hex.EncodeToString(m.Sum(nil))[:40]
}

// ProxyURL is the HTTP(S)_PROXY value for a sandbox.
func ProxyURL(proxy string, secret []byte, sandboxID string) string {
	scheme, rest, ok := strings.Cut(proxy, "://")
	if !ok {
		scheme, rest = "http", proxy
	}
	return fmt.Sprintf("%s://%s:%s@%s", scheme, sandboxID, Token(secret, sandboxID), rest)
}

// PolicySource returns the policy of a sandbox.
type PolicySource interface {
	Policy(ctx context.Context, sandboxID string) (*Policy, error)
}

// StaticPolicy gives every sandbox the same policy (single-host mode).
type StaticPolicy struct{ P Policy }

func (s StaticPolicy) Policy(context.Context, string) (*Policy, error) { return &s.P, nil }

// RemotePolicy fetches policies from the control plane
// (GET {base}/internal/sandboxes/{id}/egress) and caches them briefly.
type RemotePolicy struct {
	BaseURL string
	Secret  string
	TTL     time.Duration
	HTTP    *http.Client

	mu    sync.Mutex
	cache map[string]cached
}

type cached struct {
	p   *Policy
	err error
	at  time.Time
}

func (r *RemotePolicy) Policy(ctx context.Context, id string) (*Policy, error) {
	ttl := r.TTL
	if ttl == 0 {
		ttl = 15 * time.Second
	}
	r.mu.Lock()
	if r.cache == nil {
		r.cache = map[string]cached{}
	}
	if c, ok := r.cache[id]; ok && time.Since(c.at) < ttl {
		r.mu.Unlock()
		return c.p, c.err
	}
	r.mu.Unlock()

	p, err := r.fetch(ctx, id)
	if err != nil && !isNotFound(err) {
		return nil, err // transient: don't cache
	}
	r.mu.Lock()
	r.cache[id] = cached{p, err, time.Now()}
	if len(r.cache) > 10000 {
		for k, c := range r.cache {
			if time.Since(c.at) > ttl {
				delete(r.cache, k)
			}
		}
	}
	r.mu.Unlock()
	return p, err
}

type notFound struct{ id string }

func (e notFound) Error() string { return "unknown sandbox " + e.id }

func isNotFound(err error) bool { _, ok := err.(notFound); return ok }

func (r *RemotePolicy) fetch(ctx context.Context, id string) (*Policy, error) {
	hc := r.HTTP
	if hc == nil {
		hc = &http.Client{Timeout: 10 * time.Second}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(r.BaseURL, "/")+"/internal/sandboxes/"+id+"/egress", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+r.Secret)
	resp, err := hc.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil, notFound{id}
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("policy for %s: control plane answered %d", id, resp.StatusCode)
	}
	var p Policy
	if err := json.NewDecoder(resp.Body).Decode(&p); err != nil {
		return nil, err
	}
	return &p, nil
}

// ---- address checks ----

var blockedNets = func() []*net.IPNet {
	var out []*net.IPNet
	for _, c := range []string{
		"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
		"192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/4", "240.0.0.0/4",
		"::/128", "::1/128", "fc00::/7", "fe80::/10", "ff00::/8", "64:ff9b::/96",
	} {
		_, n, _ := net.ParseCIDR(c)
		out = append(out, n)
	}
	return out
}()

// publicIP reports whether ip is a public unicast address (so not the
// node, the cloud metadata service, or another sandbox).
func publicIP(ip net.IP, extra []*net.IPNet) bool {
	if v4 := ip.To4(); v4 != nil {
		ip = v4
	}
	for _, n := range extra {
		if n.Contains(ip) {
			return true
		}
	}
	for _, n := range blockedNets {
		if n.Contains(ip) {
			return false
		}
	}
	return true
}
