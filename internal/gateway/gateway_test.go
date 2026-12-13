package gateway

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/h-yu-u/sandbox-agent/internal/accesstoken"
)

func TestParseHost(t *testing.T) {
	g := New(Config{Domain: "sandbox.example.com:443"}, nil, nil)
	cases := []struct {
		host, port, id string
		ok             bool
	}{
		{"abc123.sandbox.example.com", "", "abc123", true},
		{"abc123.sandbox.example.com:8000", "", "abc123", true},
		{"3000-abc123.sandbox.example.com", "3000", "abc123", true},
		{"ABC123.Sandbox.Example.com", "", "abc123", true},
		{"0-abc.sandbox.example.com", "", "", false},
		{"70000-abc.sandbox.example.com", "", "", false},
		{"a.b.sandbox.example.com", "", "", false},
		{"abc_1.sandbox.example.com", "", "", false},
		{"sandbox.example.com", "", "", false},
		{"abc.evil.com", "", "", false},
		{"abc.sandbox.example.com.evil.com", "", "", false},
	}
	for _, c := range cases {
		port, id, ok := g.parseHost(c.host)
		if ok != c.ok || (ok && (port != c.port || id != c.id)) {
			t.Errorf("%s: got %q %q %v", c.host, port, id, ok)
		}
	}
}

func TestAuthenticate(t *testing.T) {
	key := []byte("0123456789abcdef0123456789abcdef")
	g := New(Config{Domain: "sb.test", SigningKey: key}, nil, nil)
	tok, _ := accesstoken.Issue(key, "abc", "org", time.Hour)

	r := httptest.NewRequest("GET", "http://abc.sb.test/files/list?access_token="+tok, nil)
	if _, fromQuery, err := g.authenticate(r, "abc"); err != nil || !fromQuery {
		t.Fatalf("query: %v %v", fromQuery, err)
	}
	r = httptest.NewRequest("GET", "http://abc.sb.test/", nil)
	r.Header.Set("Authorization", "Bearer "+tok)
	if _, _, err := g.authenticate(r, "abc"); err != nil {
		t.Fatalf("header: %v", err)
	}
	if _, _, err := g.authenticate(r, "other"); err == nil {
		t.Fatal("token for abc accepted for other")
	}
	r = httptest.NewRequest("GET", "http://abc.sb.test/", nil)
	r.Header.Set("Authorization", "Bearer some-app-token")
	if _, _, err := g.authenticate(r, "abc"); err == nil {
		t.Fatal("no token accepted")
	}
}

func TestAppHostProxiesControlPlane(t *testing.T) {
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("cp:" + r.URL.Path + ":" + r.Header.Get("X-Forwarded-Host")))
	}))
	defer cp.Close()
	g := New(Config{Domain: "sb.test:8000", ControlPlaneURL: cp.URL}, nil, nil)
	for path, want := range map[string]string{
		"/":                  "cp:/:sb.test:8000",
		"/v1/me":             "cp:/v1/me:sb.test:8000",
		"/internal/nodes/x":  "404",
		"/a/../internal/foo": "404",
	} {
		req := httptest.NewRequest("GET", "http://sb.test:8000"+path, nil)
		req.URL.Path = path
		rec := httptest.NewRecorder()
		g.ServeHTTP(rec, req)
		got := rec.Body.String()
		if want == "404" {
			if rec.Code != 404 {
				t.Errorf("%s: code %d, want 404", path, rec.Code)
			}
		} else if got != want {
			t.Errorf("%s: got %q, want %q", path, got, want)
		}
	}
}

func TestTouchedMapIsPruned(t *testing.T) {
	g := New(Config{Domain: "sandbox.test"}, nil, nil)
	t0 := time.Now()
	for i := range 1000 {
		if !g.shouldTouch(fmt.Sprintf("sb%d", i), t0) {
			t.Fatal("first touch must go through")
		}
	}
	if g.shouldTouch("sb1", t0.Add(time.Second)) {
		t.Fatal("touch within 5s must be skipped")
	}
	if !g.shouldTouch("live", t0.Add(2*time.Minute)) {
		t.Fatal("touch after the interval must go through")
	}
	if n := len(g.touched); n != 1 {
		t.Fatalf("stale entries kept: %d", n)
	}
}
