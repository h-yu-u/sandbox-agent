package manager

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/h-yu-u/sandbox-agent/internal/docker"
)

// fakeDocker is an in-memory Docker Engine API with just enough behaviour
// for the manager. "Containers" are backed by one httptest sandboxd stub.
type fakeDocker struct {
	mu         sync.Mutex
	containers map[string]*fakeContainer // by name
	volumes    map[string]bool
	sandboxd   *httptest.Server
	lastCreate map[string]any
}

type fakeContainer struct {
	id, name string
	labels   map[string]string
	runtime  string
	state    string // created | running | paused | exited
}

func newFakeDocker(t *testing.T) (*fakeDocker, *docker.Client) {
	f := &fakeDocker{containers: map[string]*fakeContainer{}, volumes: map[string]bool{}}
	f.sandboxd = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		if t := r.Header.Get("X-Sandbox-Token"); t != "" {
			auth = "Bearer " + t
		}
		fmt.Fprintf(w, "sandboxd path=%s auth=%s port=%s prefix=%s",
			r.URL.Path, auth, r.Header.Get("X-Sandbox-Port"), r.Header.Get("X-Forwarded-Prefix"))
	}))
	ts := httptest.NewServer(f)
	t.Cleanup(func() { ts.Close(); f.sandboxd.Close() })
	c, err := docker.New("tcp://" + strings.TrimPrefix(ts.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	return f, c
}

func (f *fakeDocker) find(ref string) *fakeContainer {
	if c, ok := f.containers[ref]; ok {
		return c
	}
	for _, c := range f.containers {
		if c.id == ref {
			return c
		}
	}
	return nil
}

func (f *fakeDocker) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	p := r.URL.Path
	notFound := func() { w.WriteHeader(404); fmt.Fprint(w, `{"message":"No such container"}`) }
	switch {
	case p == "/info":
		fmt.Fprint(w, `{"Runtimes":{"runc":{},"runsc":{}}}`)
	case strings.HasPrefix(p, "/images/"):
		fmt.Fprint(w, `{}`)
	case p == "/volumes/create":
		var v struct{ Name string }
		json.NewDecoder(r.Body).Decode(&v)
		f.volumes[v.Name] = true
		fmt.Fprint(w, `{}`)
	case strings.HasPrefix(p, "/volumes/") && r.Method == "DELETE":
		delete(f.volumes, strings.TrimPrefix(p, "/volumes/"))
		w.WriteHeader(204)
	case p == "/containers/create":
		var body struct {
			Labels     map[string]string
			HostConfig struct{ Runtime string }
		}
		raw, _ := io.ReadAll(r.Body)
		json.Unmarshal(raw, &body)
		json.Unmarshal(raw, &f.lastCreate)
		name := r.URL.Query().Get("name")
		c := &fakeContainer{id: "cid-" + name, name: name, labels: body.Labels, runtime: body.HostConfig.Runtime, state: "created"}
		f.containers[name] = c
		fmt.Fprintf(w, `{"Id":%q}`, c.id)
	case p == "/containers/json":
		var out []map[string]any
		for _, c := range f.containers {
			out = append(out, map[string]any{"Id": c.id, "Names": []string{"/" + c.name}, "State": c.state, "Labels": c.labels})
		}
		json.NewEncoder(w).Encode(out)
	case strings.HasPrefix(p, "/containers/"):
		parts := strings.Split(strings.TrimPrefix(p, "/containers/"), "/")
		c := f.find(parts[0])
		if c == nil {
			notFound()
			return
		}
		action := ""
		if len(parts) > 1 {
			action = parts[1]
		}
		switch {
		case r.Method == "DELETE":
			delete(f.containers, c.name)
			w.WriteHeader(204)
		case action == "start":
			c.state = "running"
			w.WriteHeader(204)
		case action == "pause":
			c.state = "paused"
			w.WriteHeader(204)
		case action == "unpause":
			c.state = "running"
			w.WriteHeader(204)
		case action == "json":
			u, _ := url.Parse(f.sandboxd.URL)
			ports := map[string]any{}
			if c.state != "created" {
				ports[sandboxdPort] = []map[string]string{{"HostIp": u.Hostname(), "HostPort": u.Port()}}
			}
			json.NewEncoder(w).Encode(map[string]any{
				"Id": c.id, "Name": "/" + c.name, "Created": time.Now().Format(time.RFC3339Nano),
				"State":           map[string]any{"Status": c.state, "Running": c.state == "running" || c.state == "paused", "Paused": c.state == "paused"},
				"Config":          map[string]any{"Image": "img", "Labels": c.labels},
				"HostConfig":      map[string]any{"Runtime": c.runtime},
				"NetworkSettings": map[string]any{"Ports": ports},
			})
		default:
			notFound()
		}
	default:
		notFound()
	}
}

func TestManagerLifecycle(t *testing.T) {
	f, dc := newFakeDocker(t)
	m := New(Config{IdleTimeout: time.Hour}, dc, nil)
	srv := httptest.NewServer(NewServer(m, HTTPConfig{APIKey: "mk", PreviewDomain: "localhost"}))
	defer srv.Close()

	call := func(method, path, body string, key string) (*http.Response, string) {
		req, _ := http.NewRequest(method, srv.URL+path, strings.NewReader(body))
		if key != "" {
			req.Header.Set("Authorization", "Bearer "+key)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		return resp, string(b)
	}

	if resp, _ := call("POST", "/v1/sandboxes", "{}", ""); resp.StatusCode != 401 {
		t.Fatalf("create without key: %d", resp.StatusCode)
	}
	if resp, _ := call("POST", "/v1/sandboxes", `{"runtime":"runc"}`, "mk"); resp.StatusCode != 400 {
		t.Fatalf("runc must not be allowed by default: %d", resp.StatusCode)
	}
	resp, body := call("POST", "/v1/sandboxes", `{"metadata":{"owner":"a"},"env":{"FOO":"1"}}`, "mk")
	if resp.StatusCode != 201 {
		t.Fatalf("create: %d %s", resp.StatusCode, body)
	}
	var sb sandboxView
	json.Unmarshal([]byte(body), &sb)
	if sb.State != "running" || sb.Runtime != "runsc" || sb.Token == "" || sb.Metadata["owner"] != "a" {
		t.Fatalf("sandbox %+v", sb)
	}
	if !strings.Contains(sb.PreviewURL, "{port}-"+sb.ID+".localhost") {
		t.Fatalf("preview url %q", sb.PreviewURL)
	}

	// Hardening of the container spec.
	hc := f.lastCreate["HostConfig"].(map[string]any)
	if hc["CapDrop"].([]any)[0] != "ALL" || hc["Runtime"] != "runsc" || hc["ShmSize"].(float64) < 1<<30 {
		t.Fatalf("host config %+v", hc)
	}
	if env := fmt.Sprint(f.lastCreate["Env"]); !strings.Contains(env, "SANDBOXD_TOKEN="+sb.Token) || !strings.Contains(env, "FOO=1") {
		t.Fatalf("env %s", env)
	}
	if !f.volumes[volumeName(sb.ID)] {
		t.Fatal("workspace volume not created")
	}

	// API proxy: manager key is swapped for the sandbox token.
	_, body = call("GET", "/v1/sandboxes/"+sb.ID+"/api/files/list", "", "mk")
	if body != "sandboxd path=/files/list auth=Bearer "+sb.Token+" port= prefix=/v1/sandboxes/"+sb.ID+"/api" {
		t.Fatalf("proxy: %s", body)
	}
	// A wrong bearer is not forwarded.
	_, body = call("GET", "/v1/sandboxes/"+sb.ID+"/api/files/list", "", "wrong")
	if !strings.Contains(body, "auth= ") {
		t.Fatalf("foreign bearer forwarded: %s", body)
	}

	// Preview host routing (token not injected unless PublicPreviews).
	req, _ := http.NewRequest("GET", srv.URL+"/app.js", nil)
	req.Host = "3000-" + sb.ID + ".localhost:8080"
	r2, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(r2.Body)
	r2.Body.Close()
	if string(b) != "sandboxd path=/app.js auth= port=3000 prefix=" {
		t.Fatalf("preview: %s", b)
	}

	// Idle reaping pauses; the next proxied request resumes.
	for i := 0; i < 100; i++ { // proxied handlers finish just after the client
		m.mu.Lock()
		n := m.inflight[sb.ID]
		m.mu.Unlock()
		if n == 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	m.mu.Lock()
	m.activity[sb.ID] = time.Now().Add(-2 * time.Hour)
	m.mu.Unlock()
	m.Reap(t.Context())
	if got, _ := m.Get(t.Context(), sb.ID); got.State != "paused" {
		t.Fatalf("after reap: %s", got.State)
	}
	call("GET", "/v1/sandboxes/"+sb.ID+"/api/health", "", "mk")
	if got, _ := m.Get(t.Context(), sb.ID); got.State != "running" {
		t.Fatalf("after request: %s", got.State)
	}

	_, body = call("GET", "/v1/sandboxes", "", "mk")
	if !strings.Contains(body, sb.ID) {
		t.Fatalf("list: %s", body)
	}
	if resp, _ := call("DELETE", "/v1/sandboxes/"+sb.ID, "", "mk"); resp.StatusCode != 200 {
		t.Fatalf("delete: %d", resp.StatusCode)
	}
	if len(f.containers) != 0 || len(f.volumes) != 0 {
		t.Fatalf("leftovers: %v %v", f.containers, f.volumes)
	}
	if resp, _ := call("GET", "/v1/sandboxes/"+sb.ID, "", "mk"); resp.StatusCode != 404 {
		t.Fatalf("get deleted: %d", resp.StatusCode)
	}
}

func TestPreviewHost(t *testing.T) {
	s := &Server{cfg: HTTPConfig{PreviewDomain: "sandbox.example.com"}}
	cases := map[string][3]string{
		"3000-abc123.sandbox.example.com":      {"3000", "abc123", "y"},
		"5173-abc123.sandbox.example.com:8443": {"5173", "abc123", "y"},
		"3000-abc123.other.com":                {"", "", ""},
		"x-abc123.sandbox.example.com":         {"", "", ""},
		"3000-ab.c.sandbox.example.com":        {"", "", ""},
		"99999-abc.sandbox.example.com":        {"", "", ""},
		"sandbox.example.com":                  {"", "", ""},
	}
	for host, want := range cases {
		port, id, ok := s.previewHost(host)
		if (want[2] == "y") != ok || port != want[0] || id != want[1] {
			t.Errorf("%s: got %q %q %v", host, port, id, ok)
		}
	}
}

// memBackend keeps sandboxes in memory; sandboxd is a test server.
type memBackend struct {
	mu  sync.Mutex
	url string
	sbs map[string]*Sandbox
}

func (b *memBackend) Name() string                    { return "mem" }
func (b *memBackend) Check(ctx context.Context) error { return nil }
func (b *memBackend) Create(ctx context.Context, sp Spec) (*Sandbox, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	sb := &Sandbox{ID: sp.ID, SandboxdURL: b.url, State: "running"}
	b.sbs[sp.ID] = sb
	return sb, nil
}
func (b *memBackend) Get(ctx context.Context, id string) (*Sandbox, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if sb, ok := b.sbs[id]; ok {
		return sb, nil
	}
	return nil, ErrNotFound
}
func (b *memBackend) List(ctx context.Context) ([]*Sandbox, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []*Sandbox
	for _, sb := range b.sbs {
		out = append(out, sb)
	}
	return out, nil
}
func (b *memBackend) Delete(ctx context.Context, id string, keep bool) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.sbs, id)
	return nil
}
func (b *memBackend) Pause(ctx context.Context, id string) error  { return nil }
func (b *memBackend) PauseKeepsMemory() bool                      { return true }
func (b *memBackend) Resume(ctx context.Context, id string) error { return nil }

func TestMaxSandboxesConcurrent(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	defer ts.Close()
	b := &memBackend{url: ts.URL, sbs: map[string]*Sandbox{}}
	m := NewWithBackend(Config{MaxSandboxes: 3, AllowRuntimes: []string{"runc"}, Runtime: "runc"}, b, nil)
	var wg sync.WaitGroup
	var mu sync.Mutex
	ok, full := 0, 0
	for range 20 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := m.Create(context.Background(), CreateRequest{})
			mu.Lock()
			defer mu.Unlock()
			switch {
			case err == nil:
				ok++
			case errors.Is(err, ErrNodeFull):
				full++
			default:
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if ok > 3 || ok == 0 || ok+full != 20 {
		t.Fatalf("created %d, refused %d", ok, full)
	}
	// Delete frees a slot and drops the per-sandbox bookkeeping.
	sbs, _ := m.List(context.Background())
	m.mu.Lock()
	m.resuming[sbs[0].ID] = &sync.Mutex{}
	m.mu.Unlock()
	if err := m.Delete(context.Background(), sbs[0].ID, false); err != nil {
		t.Fatal(err)
	}
	m.mu.Lock()
	_, left := m.resuming[sbs[0].ID]
	m.mu.Unlock()
	if left {
		t.Fatal("resuming entry left after delete")
	}
	if _, err := m.Create(context.Background(), CreateRequest{}); err != nil {
		t.Fatal(err)
	}
}
