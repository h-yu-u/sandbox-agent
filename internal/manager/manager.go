// Package manager creates, tracks and reaps the sandboxes of one node,
// running them on Docker (one host) or Kubernetes. State lives with the
// workloads (container labels, pod labels), so the manager can restart
// without losing sandboxes. Standalone it is a small control plane; as a
// node it reports to internal/controlplane.
package manager

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/h-yu-u/sandbox-agent/internal/docker"
	"github.com/h-yu-u/sandbox-agent/internal/egress"
	"github.com/h-yu-u/sandbox-agent/internal/metrics"
)

const (
	labelManaged = "sandbox-agent.managed"
	labelID      = "sandbox-agent.id"
	labelToken   = "sandbox-agent.token"
	labelTimeout = "sandbox-agent.timeout"
	labelOnIdle  = "sandbox-agent.on-idle"
	labelMeta    = "sandbox-agent.meta."
	sandboxdPort = "49983/tcp"
)

// Config is the manager's configuration.
type Config struct {
	Image          string        // default sandbox image
	Runtime        string        // container runtime, e.g. "runsc" (gVisor) or "runc"
	AllowRuntimes  []string      // runtimes a request may pick; default: just Runtime
	BindHost       string        // host IP sandboxd ports are published on (default 127.0.0.1)
	Network        string        // docker network (default: bridge)
	MemoryMB       int64         // default memory limit
	CPUs           float64       // default CPU limit
	PidsLimit      int64         // default PID limit
	ShmMB          int64         // /dev/shm size (Chromium needs >= 1 GB)
	IdleTimeout    time.Duration // default idle timeout
	OnIdle         string        // "pause" (default) or "delete"
	StartupTimeout time.Duration // how long to wait for sandboxd to answer
	ReapInterval   time.Duration
	// EgressProxy (e.g. "http://egress:3128") turns on egress control:
	// sandboxes get HTTP(S)_PROXY with their own credentials and are
	// expected to sit on an internal Network with no other route out.
	// Ports are then not published; the manager reaches sandboxd at the
	// container's address on that network.
	EgressProxy  string
	EgressSecret []byte
	// MaxSandboxes caps the sandboxes on this node (0: no cap). The control
	// plane schedules within it too; this is the node's own guard.
	MaxSandboxes int
}

func (c *Config) setDefaults() {
	if c.Image == "" {
		c.Image = "sandbox-agent/sandbox:dev"
	}
	if c.Runtime == "" {
		c.Runtime = "runsc"
	}
	if len(c.AllowRuntimes) == 0 {
		c.AllowRuntimes = []string{c.Runtime}
	}
	if c.BindHost == "" {
		c.BindHost = "127.0.0.1"
	}
	if c.MemoryMB == 0 {
		c.MemoryMB = 4096
	}
	if c.CPUs == 0 {
		c.CPUs = 2
	}
	if c.PidsLimit == 0 {
		c.PidsLimit = 2048
	}
	if c.ShmMB == 0 {
		c.ShmMB = 1024
	}
	if c.IdleTimeout == 0 {
		c.IdleTimeout = 15 * time.Minute
	}
	// A negative idle timeout disables the node's own reaper (a control
	// plane decides when to pause).
	if c.OnIdle == "" {
		c.OnIdle = "pause"
	}
	if c.StartupTimeout == 0 {
		c.StartupTimeout = 90 * time.Second
	}
	if c.ReapInterval == 0 {
		c.ReapInterval = 30 * time.Second
	}
}

// Sandbox is the public view of a sandbox.
type Sandbox struct {
	ID    string `json:"id"`
	State string `json:"state"` // starting | running | paused | hibernated | stopped
	// PauseKeepsMemory: pause freezes processes (true, Docker) or keeps
	// only the workspace (false, Kubernetes: the state is then "hibernated").
	PauseKeepsMemory bool              `json:"pause_keeps_memory"`
	Image            string            `json:"image"`
	Runtime          string            `json:"runtime"`
	CreatedAt        time.Time         `json:"created_at"`
	LastActive       time.Time         `json:"last_active"`
	IdleTimeout      int               `json:"idle_timeout_s"`
	OnIdle           string            `json:"on_idle"`
	Metadata         map[string]string `json:"metadata,omitempty"`
	// SandboxdURL is the sandbox's direct API address on the host.
	SandboxdURL string `json:"sandboxd_url,omitempty"`
	// Token authenticates against sandboxd (Bearer, ?token= or cookie).
	Token string `json:"token,omitempty"`

	ref string // backend handle (container ID, pod name)
}

// CreateRequest are the options for a new sandbox. Zero values use defaults.
type CreateRequest struct {
	// ID may be chosen by a control plane; it must be a DNS label of
	// lowercase letters and digits. Empty: generated.
	ID          string            `json:"id,omitempty"`
	Image       string            `json:"image,omitempty"`
	Runtime     string            `json:"runtime,omitempty"`
	MemoryMB    int64             `json:"memory_mb,omitempty"`
	CPUs        float64           `json:"cpus,omitempty"`
	IdleTimeout int               `json:"idle_timeout_s,omitempty"`
	OnIdle      string            `json:"on_idle,omitempty"` // pause | delete
	Env         map[string]string `json:"env,omitempty"`
	Metadata    map[string]string `json:"metadata,omitempty"`
}

// isPaused: a state Resume brings back. "paused" keeps memory (Docker
// freeze), "hibernated" only the workspace (Kubernetes), "stopped" is a
// container that exited.
func isPaused(state string) bool {
	return state == "paused" || state == "hibernated" || state == "stopped"
}

// ErrNotFound is returned for unknown sandbox IDs.
var ErrNotFound = errors.New("sandbox not found")

// ErrNodeFull is returned when the node already runs MaxSandboxes.
var ErrNodeFull = errors.New("node is at capacity")

// Manager owns the sandboxes of one node: it validates requests, waits for
// sandboxd, tracks activity and pauses idle sandboxes. The workloads
// themselves run on a Backend (Docker or Kubernetes).
type Manager struct {
	cfg Config
	b   Backend
	log *slog.Logger

	mu       sync.Mutex
	activity map[string]time.Time // last activity per sandbox
	inflight map[string]int       // open proxied requests (terminals, log follows)
	resuming map[string]*sync.Mutex
	creating int // Create calls past the capacity check
}

// New returns a manager for one Docker host.
func New(cfg Config, d *docker.Client, log *slog.Logger) *Manager {
	cfg.setDefaults()
	return NewWithBackend(cfg, &dockerBackend{cfg: cfg, d: d}, log)
}

// NewWithBackend returns a manager running sandboxes on b.
func NewWithBackend(cfg Config, b Backend, log *slog.Logger) *Manager {
	cfg.setDefaults()
	if log == nil {
		log = slog.Default()
	}
	return &Manager{cfg: cfg, b: b, log: log, activity: map[string]time.Time{},
		inflight: map[string]int{}, resuming: map[string]*sync.Mutex{}}
}

// Config returns the effective configuration.
func (m *Manager) Config() Config { return m.cfg }

// Check verifies the backend is usable.
func (m *Manager) Check(ctx context.Context) error { return m.b.Check(ctx) }

func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

// newID returns a DNS-label-safe ID (used in {port}-{id}.domain).
func newID() string {
	const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
	b := make([]byte, 12)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	for i := range b {
		b[i] = alphabet[int(b[i])%len(alphabet)]
	}
	b[0] = alphabet[int(b[0])%26] // start with a letter
	return string(b)
}

func containerName(id string) string { return "sandbox-" + id }
func volumeName(id string) string    { return "sandbox-" + id + "-workspace" }

// Create starts a new sandbox and waits until sandboxd answers.
func (m *Manager) Create(ctx context.Context, req CreateRequest) (*Sandbox, error) {
	runtime := req.Runtime
	if runtime == "" {
		runtime = m.cfg.Runtime
	}
	if !slices.Contains(m.cfg.AllowRuntimes, runtime) {
		return nil, fmt.Errorf("runtime %q is not allowed (allowed: %v)", runtime, m.cfg.AllowRuntimes)
	}
	image := req.Image
	if image == "" {
		image = m.cfg.Image
	}
	mem := req.MemoryMB
	if mem <= 0 {
		mem = m.cfg.MemoryMB
	}
	cpus := req.CPUs
	if cpus <= 0 {
		cpus = m.cfg.CPUs
	}
	idle := time.Duration(req.IdleTimeout) * time.Second
	if idle <= 0 {
		idle = m.cfg.IdleTimeout
	}
	if idle < 0 {
		idle = 0 // reaping disabled on this node
	}
	onIdle := req.OnIdle
	if onIdle == "" {
		onIdle = m.cfg.OnIdle
	}
	if onIdle != "pause" && onIdle != "delete" {
		return nil, fmt.Errorf("on_idle must be pause or delete")
	}

	id, token := req.ID, randomHex(32)
	if id == "" {
		id = newID()
	} else if !validID(id) {
		return nil, fmt.Errorf("invalid sandbox id %q", id)
	}
	env := []string{"SANDBOXD_TOKEN=" + token, "SANDBOX_ID=" + id}
	for k, v := range req.Env {
		if strings.HasPrefix(k, "SANDBOXD_") {
			return nil, fmt.Errorf("env %s is reserved", k)
		}
		env = append(env, k+"="+v)
	}

	if m.cfg.EgressProxy != "" {
		pu := egress.ProxyURL(m.cfg.EgressProxy, m.cfg.EgressSecret, id)
		noProxy := "localhost,127.0.0.1,::1,.localhost"
		env = append(env, "HTTP_PROXY="+pu, "HTTPS_PROXY="+pu, "http_proxy="+pu, "https_proxy="+pu,
			"NO_PROXY="+noProxy, "no_proxy="+noProxy)
	}

	if m.cfg.MaxSandboxes > 0 {
		m.mu.Lock()
		m.creating++
		pending := m.creating - 1
		m.mu.Unlock()
		defer func() { m.mu.Lock(); m.creating--; m.mu.Unlock() }()
		all, err := m.b.List(ctx)
		if err != nil {
			return nil, err
		}
		// Pending creates may already be listed: counting them twice errs
		// on the side of refusing.
		if len(all)+pending >= m.cfg.MaxSandboxes {
			return nil, ErrNodeFull
		}
	}

	sb, err := m.b.Create(ctx, Spec{ID: id, Token: token, Image: image, Runtime: runtime, MemoryMB: mem, CPUs: cpus,
		Env: env, IdleTimeout: int(idle.Seconds()), OnIdle: onIdle, Metadata: req.Metadata})
	if err != nil {
		return nil, err
	}
	m.touch(id)
	m.withActivity(sb)
	if err := m.waitReady(ctx, sb); err != nil {
		_ = m.b.Delete(context.WithoutCancel(ctx), id, false)
		return nil, err
	}
	sb.State = "running"
	m.log.Info("sandbox created", "id", id, "backend", m.b.Name(), "runtime", runtime, "image", image)
	return sb, nil
}

func (m *Manager) waitReady(ctx context.Context, sb *Sandbox) error {
	ctx, cancel := context.WithTimeout(ctx, m.cfg.StartupTimeout)
	defer cancel()
	hc := &http.Client{Timeout: 2 * time.Second}
	for {
		if sb.SandboxdURL == "" { // e.g. a pod without an IP yet
			if cur, err := m.b.Get(ctx, sb.ID); err == nil {
				sb.SandboxdURL = cur.SandboxdURL
			}
		}
		if sb.SandboxdURL == "" {
			// wait below
		} else if resp, err := hc.Get(sb.SandboxdURL + "/health"); err == nil {
			resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return nil
			}
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("sandbox %s did not become ready within %s", sb.ID, m.cfg.StartupTimeout)
		case <-time.After(300 * time.Millisecond):
		}
	}
}

func (m *Manager) withActivity(sb *Sandbox) {
	sb.PauseKeepsMemory = m.b.PauseKeepsMemory()
	m.mu.Lock()
	sb.LastActive = m.activity[sb.ID]
	if sb.LastActive.IsZero() {
		sb.LastActive = time.Now() // unknown after a manager restart: start the clock now
		m.activity[sb.ID] = sb.LastActive
	}
	m.mu.Unlock()
}

// Get returns one sandbox.
func (m *Manager) Get(ctx context.Context, id string) (*Sandbox, error) {
	if !validID(id) {
		return nil, ErrNotFound
	}
	sb, err := m.b.Get(ctx, id)
	if err != nil {
		return nil, err
	}
	m.withActivity(sb)
	return sb, nil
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

// List returns all sandboxes, newest first.
func (m *Manager) List(ctx context.Context) ([]*Sandbox, error) {
	out, err := m.b.List(ctx)
	if err != nil {
		return nil, err
	}
	for _, sb := range out {
		m.withActivity(sb)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	return out, nil
}

// Delete removes the sandbox; the workspace too unless keepWorkspace. The
// workspace of a sandbox whose workload is already gone is still removed.
func (m *Manager) Delete(ctx context.Context, id string, keepWorkspace bool) error {
	if !validID(id) {
		return ErrNotFound
	}
	if err := m.b.Delete(ctx, id, keepWorkspace); err != nil {
		return err
	}
	m.mu.Lock()
	delete(m.activity, id)
	delete(m.inflight, id)
	delete(m.resuming, id)
	m.mu.Unlock()
	m.log.Info("sandbox deleted", "id", id, "kept_workspace", keepWorkspace)
	return nil
}

// Pause freezes all processes of the sandbox (memory is kept).
func (m *Manager) Pause(ctx context.Context, id string) (*Sandbox, error) {
	sb, err := m.Get(ctx, id)
	if err != nil {
		return nil, err
	}
	if sb.State == "running" || sb.State == "starting" {
		if err := m.b.Pause(ctx, id); err != nil {
			return nil, err
		}
		m.log.Info("sandbox paused", "id", id)
	}
	return m.Get(ctx, id)
}

// Resume unfreezes a paused sandbox, or starts a stopped one.
func (m *Manager) Resume(ctx context.Context, id string) (*Sandbox, error) {
	m.mu.Lock()
	lk, ok := m.resuming[id]
	if !ok {
		lk = &sync.Mutex{}
		m.resuming[id] = lk
	}
	m.mu.Unlock()
	lk.Lock()
	defer lk.Unlock()

	sb, err := m.Get(ctx, id)
	if err != nil {
		return nil, err
	}
	if was := sb.State; isPaused(was) {
		start := time.Now()
		if err := m.b.Resume(ctx, id); err != nil {
			return nil, err
		}
		if sb, err = m.Get(ctx, id); err != nil {
			return nil, err
		}
		if err := m.waitReady(ctx, sb); err != nil {
			return nil, err
		}
		metrics.Since(metrics.Resume.WithLabelValues(was), start)
		m.log.Info("sandbox resumed", "id", id, "was", was)
	}
	m.touch(id)
	return m.Get(ctx, id)
}

// Ensure returns a running sandbox, resuming it if needed (used by the proxy,
// so the first request after an idle pause wakes it up transparently).
func (m *Manager) Ensure(ctx context.Context, id string) (*Sandbox, error) {
	sb, err := m.Get(ctx, id)
	if err != nil {
		return nil, err
	}
	if isPaused(sb.State) {
		return m.Resume(ctx, id)
	}
	return sb, nil
}

func (m *Manager) touch(id string) {
	m.mu.Lock()
	m.activity[id] = time.Now()
	m.mu.Unlock()
}

// Begin marks a proxied request as in flight; call the returned func when done.
func (m *Manager) Begin(id string) func() {
	m.mu.Lock()
	m.inflight[id]++
	m.activity[id] = time.Now()
	m.mu.Unlock()
	return func() {
		m.mu.Lock()
		m.inflight[id]--
		m.activity[id] = time.Now()
		m.mu.Unlock()
	}
}

// Keepalive resets the idle timer.
func (m *Manager) Keepalive(ctx context.Context, id string) (*Sandbox, error) {
	if _, err := m.Get(ctx, id); err != nil {
		return nil, err
	}
	m.touch(id)
	return m.Get(ctx, id)
}

// Reap pauses or deletes sandboxes idle longer than their timeout.
func (m *Manager) Reap(ctx context.Context) {
	sbs, err := m.List(ctx)
	if err != nil {
		m.log.Warn("reap: list", "err", err)
		return
	}
	now := time.Now()
	for _, sb := range sbs {
		if sb.State != "running" {
			continue
		}
		m.mu.Lock()
		busy := m.inflight[sb.ID] > 0
		m.mu.Unlock()
		if busy || sb.IdleTimeout <= 0 || now.Sub(sb.LastActive) < time.Duration(sb.IdleTimeout)*time.Second {
			continue
		}
		m.log.Info("sandbox idle", "id", sb.ID, "idle", now.Sub(sb.LastActive).Round(time.Second), "action", sb.OnIdle)
		if sb.OnIdle == "delete" {
			err = m.Delete(ctx, sb.ID, false)
		} else {
			_, err = m.Pause(ctx, sb.ID)
		}
		if err != nil {
			m.log.Warn("reap", "id", sb.ID, "err", err)
		}
	}
}

// RunReaper reaps periodically until ctx ends.
func (m *Manager) RunReaper(ctx context.Context) {
	if m.cfg.IdleTimeout < 0 {
		return
	}
	t := time.NewTicker(m.cfg.ReapInterval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			m.Reap(ctx)
		}
	}
}
