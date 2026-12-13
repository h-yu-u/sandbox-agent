package manager

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/h-yu-u/sandbox-agent/internal/kube"
)

// fakeKube stores objects in memory and makes every pod Running and Ready
// at 127.0.0.1.
type fakeKube struct {
	mu   sync.Mutex
	objs map[string]map[string]map[string]any // resource -> name -> object
}

func (f *fakeKube) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/api/v1/namespaces/sandboxes/"), "/")
	res := parts[0]
	if f.objs[res] == nil {
		f.objs[res] = map[string]map[string]any{}
	}
	notFound := func() { w.WriteHeader(404); w.Write([]byte(`{"reason":"NotFound","message":"not found"}`)) }
	switch {
	case r.Method == "POST" && len(parts) == 1:
		var o map[string]any
		json.NewDecoder(r.Body).Decode(&o)
		name := o["metadata"].(map[string]any)["name"].(string)
		if _, ok := f.objs[res][name]; ok {
			w.WriteHeader(409)
			w.Write([]byte(`{"reason":"AlreadyExists"}`))
			return
		}
		if res == "pods" {
			o["status"] = map[string]any{"phase": "Running", "podIP": "127.0.0.1",
				"conditions": []any{map[string]any{"type": "Ready", "status": "True"}}}
		}
		f.objs[res][name] = o
		w.WriteHeader(201)
		json.NewEncoder(w).Encode(o)
	case r.Method == "GET" && len(parts) == 1:
		items := []any{}
		for _, o := range f.objs[res] {
			items = append(items, o)
		}
		json.NewEncoder(w).Encode(map[string]any{"items": items})
	case r.Method == "GET":
		o, ok := f.objs[res][parts[1]]
		if !ok {
			notFound()
			return
		}
		json.NewEncoder(w).Encode(o)
	case r.Method == "DELETE":
		if _, ok := f.objs[res][parts[1]]; !ok {
			notFound()
			return
		}
		delete(f.objs[res], parts[1])
		w.Write([]byte(`{}`))
	default:
		w.WriteHeader(405)
	}
}

func (f *fakeKube) count(res string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.objs[res])
}

func (f *fakeKube) get(res, name string) map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.objs[res][name]
}

func TestK8sBackendLifecycle(t *testing.T) {
	health := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) }))
	defer health.Close()
	port, _ := strconv.Atoi(health.URL[strings.LastIndex(health.URL, ":")+1:])
	fk := &fakeKube{objs: map[string]map[string]map[string]any{}}
	api := httptest.NewServer(fk)
	defer api.Close()

	cfg := Config{Runtime: "runsc", IdleTimeout: time.Hour, StartupTimeout: 5 * time.Second}
	b := NewK8sBackend(cfg, K8sConfig{RuntimeClass: map[string]string{"runsc": "gvisor"}, SandboxdPort: port}, kube.New(api.URL))
	m := NewWithBackend(cfg, b, nil)
	ctx := context.Background()

	sb, err := m.Create(ctx, CreateRequest{Env: map[string]string{"FOO": "bar"}, Metadata: map[string]string{"task": "t1"}})
	if err != nil {
		t.Fatal(err)
	}
	if sb.State != "running" || sb.SandboxdURL != health.URL || sb.Token == "" {
		t.Fatalf("created: %+v", sb)
	}
	pod := fk.get("pods", "sandbox-"+sb.ID)
	spec := pod["spec"].(map[string]any)
	if spec["runtimeClassName"] != "gvisor" || spec["automountServiceAccountToken"] != false {
		t.Errorf("pod spec: %v", spec)
	}
	podJSON, _ := json.Marshal(pod)
	if strings.Contains(string(podJSON), sb.Token) {
		t.Error("token must come from the Secret, not the pod spec")
	}
	if !strings.Contains(string(podJSON), `"FOO"`) || !strings.Contains(string(podJSON), "secretKeyRef") {
		t.Errorf("env: %s", podJSON)
	}
	if fk.count("persistentvolumeclaims") != 1 || fk.count("secrets") != 1 {
		t.Fatal("pvc or secret missing")
	}

	// Pause deletes the pod and keeps the workspace; resume recreates it.
	if sb, err = m.Pause(ctx, sb.ID); err != nil || sb.State != "hibernated" || sb.PauseKeepsMemory {
		t.Fatalf("pause: %v %+v", err, sb)
	}
	if fk.count("pods") != 0 || fk.count("persistentvolumeclaims") != 1 {
		t.Fatal("pause should delete only the pod")
	}
	list, _ := m.List(ctx)
	if len(list) != 1 || list[0].State != "hibernated" || list[0].Metadata["task"] != "t1" {
		t.Fatalf("list while paused: %+v", list)
	}
	if sb, err = m.Ensure(ctx, sb.ID); err != nil || sb.State != "running" {
		t.Fatalf("ensure: %v %+v", err, sb)
	}
	if fk.count("pods") != 1 {
		t.Fatal("resume should recreate the pod")
	}

	// A fresh manager (restart) finds the sandbox from the Secret.
	m2 := NewWithBackend(cfg, NewK8sBackend(cfg, K8sConfig{SandboxdPort: port}, kube.New(api.URL)), nil)
	if got, err := m2.Get(ctx, sb.ID); err != nil || got.Token != sb.Token {
		t.Fatalf("after restart: %v", err)
	}

	if err := m.Delete(ctx, sb.ID, false); err != nil {
		t.Fatal(err)
	}
	if fk.count("pods")+fk.count("persistentvolumeclaims")+fk.count("secrets") != 0 {
		t.Fatal("delete left objects behind")
	}
	if _, err := m.Get(ctx, sb.ID); err != ErrNotFound {
		t.Fatalf("get after delete: %v", err)
	}
}
