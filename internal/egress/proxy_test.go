package egress

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

var secret = []byte("test-secret-test-secret")

func loopback() []*net.IPNet {
	_, n, _ := net.ParseCIDR("127.0.0.0/8")
	return []*net.IPNet{n}
}

func client(t *testing.T, proxy *httptest.Server, id, token string, tlsFrom *httptest.Server) *http.Client {
	u, _ := url.Parse(proxy.URL)
	u.User = url.UserPassword(id, token)
	tr := &http.Transport{Proxy: http.ProxyURL(u)}
	if tlsFrom != nil {
		tr.TLSClientConfig = tlsFrom.Client().Transport.(*http.Transport).TLSClientConfig
	}
	t.Cleanup(tr.CloseIdleConnections)
	return &http.Client{Transport: tr}
}

func get(t *testing.T, c *http.Client, u string, hdr map[string]string) (int, string, http.Header) {
	t.Helper()
	req, _ := http.NewRequest("GET", u, nil)
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	resp, err := c.Do(req)
	if err != nil {
		return 0, err.Error(), nil
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b), resp.Header
}

func TestProxy(t *testing.T) {
	var gotKey, gotPath string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotKey, gotPath = r.Header.Get("X-Api-Key"), r.URL.Path
		w.Header().Set("X-Api-Key", "echoed")
		io.WriteString(w, "hello from "+r.Host)
	}))
	defer upstream.Close()
	tlsUp := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "tls ok") }))
	defer tlsUp.Close()
	upPort := upstream.URL[strings.LastIndex(upstream.URL, ":")+1:]
	tlsPort := tlsUp.URL[strings.LastIndex(tlsUp.URL, ":")+1:]

	var events []Event
	pol := Policy{
		Allow:       []string{"allowed.test", "*.example.com"},
		Credentials: []Credential{{Name: "model", Upstream: upstream.URL + "/base", Headers: map[string]string{"X-Api-Key": "real-secret"}}},
	}
	resolve := func(_ context.Context, host string) ([]net.IP, error) {
		switch host {
		case "allowed.test", "a.example.com":
			return []net.IP{net.ParseIP("127.0.0.1")}, nil
		case "evil.test":
			return []net.IP{net.ParseIP("169.254.169.254")}, nil
		}
		return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
	}
	p := New(Config{Secret: secret, Policies: StaticPolicy{pol}, AllowNets: loopback(), LookupIP: resolve,
		AllowedPorts: []int{80, 443, atoi(upPort), atoi(tlsPort)}, Audit: func(e Event) { events = append(events, e) }})
	ps := httptest.NewServer(p)
	defer ps.Close()

	good := client(t, ps, "sb1", Token(secret, "sb1"), tlsUp)
	bad := client(t, ps, "sb1", "wrong", nil)

	if code, _, _ := get(t, bad, "http://allowed.test:"+upPort+"/", nil); code != 407 {
		t.Errorf("bad token: %d, want 407", code)
	}
	if code, body, _ := get(t, good, "http://allowed.test:"+upPort+"/x", nil); code != 200 || !strings.Contains(body, "hello") {
		t.Errorf("allowed http: %d %s", code, body)
	}
	if code, body, _ := get(t, good, "https://a.example.com:"+tlsPort+"/", nil); code != 200 || body != "tls ok" {
		t.Errorf("allowed CONNECT: %d %s", code, body)
	}
	if code, _, _ := get(t, good, "http://other.test:"+upPort+"/", nil); code != 403 {
		t.Errorf("not allowlisted: %d, want 403", code)
	}
	if code, _, _ := get(t, good, "https://example.com:"+tlsPort+"/", nil); code == 200 {
		t.Error("*.example.com must not match example.com itself")
	}
	// Allowlisted name, private address: refused (metadata service).
	pol2 := pol
	pol2.Allow = append(pol2.Allow, "evil.test", "*")
	p.cfg.Policies = StaticPolicy{pol2}
	if code, body, _ := get(t, good, "http://evil.test/", nil); code != 403 || !strings.Contains(body, "private") {
		t.Errorf("metadata address: %d %s", code, body)
	}
	if code, _, _ := get(t, good, "http://allowed.test:22/", nil); code != 403 {
		t.Errorf("port 22: %d, want 403", code)
	}
	p.cfg.Policies = StaticPolicy{pol}

	// Credential injection: the sandbox's own header is replaced and the
	// secret is not echoed back.
	code, body, hdr := get(t, good, "http://model.cred/v1/messages", map[string]string{"X-Api-Key": "fake-from-sandbox"})
	if code != 200 || gotKey != "real-secret" || gotPath != "/base/v1/messages" {
		t.Errorf("credential: %d %s key=%q path=%q", code, body, gotKey, gotPath)
	}
	if hdr.Get("X-Api-Key") != "" {
		t.Error("secret header leaked back in the response")
	}
	if code, _, _ := get(t, good, "http://nope.cred/", nil); code != 403 {
		t.Errorf("unknown credential: %d", code)
	}

	var deniedN, credN int
	for _, e := range events {
		switch e.Action {
		case "egress.denied":
			deniedN++
		case "egress.credential":
			credN++
		}
	}
	if deniedN < 4 || credN != 1 {
		t.Errorf("audit events: %+v", events)
	}
}

func TestRateLimit(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	defer up.Close()
	port := up.URL[strings.LastIndex(up.URL, ":")+1:]
	p := New(Config{Secret: secret, Policies: StaticPolicy{Policy{Allow: []string{"*"}}}, AllowNets: loopback(),
		AllowedPorts: []int{atoi(port)}, RatePerSec: 0.001, Burst: 3})
	ps := httptest.NewServer(p)
	defer ps.Close()
	c := client(t, ps, "sb2", Token(secret, "sb2"), nil)
	var codes []int
	for i := 0; i < 5; i++ {
		code, _, _ := get(t, c, up.URL, nil)
		codes = append(codes, code)
	}
	if codes[2] != 200 || codes[3] != 429 {
		t.Errorf("codes %v", codes)
	}
}

func TestPolicyAllows(t *testing.T) {
	p := Policy{Allow: []string{"github.com", "*.npmjs.org"}}
	for host, want := range map[string]bool{
		"github.com": true, "GitHub.com.": true, "api.github.com": false,
		"registry.npmjs.org": true, "npmjs.org": false, "evilnpmjs.org": false,
	} {
		if p.Allows(host) != want {
			t.Errorf("%s: %v", host, !want)
		}
	}
	if (&Policy{}).Allows("x.com") {
		t.Error("empty policy must deny")
	}
}

func atoi(s string) int {
	n := 0
	for _, c := range s {
		n = n*10 + int(c-'0')
	}
	return n
}
