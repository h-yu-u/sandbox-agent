// Package controlplane is the multi-tenant control plane: organizations and
// API keys, sandbox scheduling across nodes, the Redis routing table read by
// the gateway, idle reaping, usage metering and the audit log.
package controlplane

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/h-yu-u/sandbox-agent/internal/accesstoken"
	"github.com/h-yu-u/sandbox-agent/internal/manager"
	"github.com/h-yu-u/sandbox-agent/internal/metrics"
	"github.com/h-yu-u/sandbox-agent/internal/routes"
)

// Config configures the control plane.
type Config struct {
	AdminAPIKey    string
	InternalSecret string // shared with nodes and gateways
	SigningKey     []byte // shared with gateways (access tokens)
	// CredentialKeys seal stored credentials, newest first. Empty: derived
	// from SigningKey (development only; rotating SigningKey then breaks them).
	CredentialKeys []CredentialKey
	// SandboxDomain is the gateway's base host, e.g. "sandbox.example.com"
	// or "sandbox.localhost:8000"; sandboxes live at {id}.<domain>.
	SandboxDomain     string
	GatewayScheme     string // http | https
	DefaultTemplate   string
	DefaultImage      string // image for the "default" template created on first start
	AllowCustomImages bool   // let API callers pass any image (not just templates)
	IdleTimeout       time.Duration
	OnIdle            string
	TokenTTL          time.Duration
	ReapInterval      time.Duration
	// DefaultEgressAllow applies to orgs without their own allowlist
	// (only enforced on nodes that run the egress proxy). Default ["*"].
	DefaultEgressAllow []string
}

func (c *Config) setDefaults() {
	if c.DefaultEgressAllow == nil {
		c.DefaultEgressAllow = []string{"*"}
	}
	if c.GatewayScheme == "" {
		c.GatewayScheme = "http"
	}
	if c.SandboxDomain == "" {
		c.SandboxDomain = "sandbox.localhost:8000"
	}
	if c.DefaultTemplate == "" {
		c.DefaultTemplate = "default"
	}
	if c.IdleTimeout == 0 {
		c.IdleTimeout = 15 * time.Minute
	}
	if c.OnIdle == "" {
		c.OnIdle = "pause"
	}
	if c.TokenTTL == 0 {
		c.TokenTTL = time.Hour
	}
	if c.ReapInterval == 0 {
		c.ReapInterval = 30 * time.Second
	}
}

// Service holds the control plane's logic.
type Service struct {
	cfg    Config
	store  *Store
	routes *routes.Store
	nodes  *nodeClient
	log    *slog.Logger
}

func NewService(cfg Config, store *Store, rt *routes.Store, log *slog.Logger) *Service {
	cfg.setDefaults()
	if log == nil {
		log = slog.Default()
	}
	return &Service{cfg: cfg, store: store, routes: rt, log: log,
		nodes: &nodeClient{secret: cfg.InternalSecret, hc: &http.Client{}}}
}

// Bootstrap creates the default template on first start.
func (s *Service) Bootstrap(ctx context.Context) error {
	if s.cfg.DefaultImage == "" {
		return nil
	}
	if _, err := s.store.GetTemplate(ctx, s.cfg.DefaultTemplate); errors.Is(err, ErrNotFound) {
		s.log.Info("creating default template", "name", s.cfg.DefaultTemplate, "image", s.cfg.DefaultImage)
		return s.store.PutTemplate(ctx, Template{Name: s.cfg.DefaultTemplate, Image: s.cfg.DefaultImage,
			Description: "Ubuntu 24.04, Node.js, Python, Chromium + noVNC, code-server"})
	} else {
		return err
	}
}

// ---- errors with HTTP status ----

type apiErr struct {
	code int
	msg  string
}

func (e *apiErr) Error() string { return e.msg }

func badRequest(format string, a ...any) error {
	return &apiErr{http.StatusBadRequest, fmt.Sprintf(format, a...)}
}

// ---- sandboxes ----

// CreateRequest is the public create call.
type CreateRequest struct {
	Template    string            `json:"template,omitempty"`
	Image       string            `json:"image,omitempty"`
	Runtime     string            `json:"runtime,omitempty"`
	MemoryMB    int               `json:"memory_mb,omitempty"`
	CPUs        float64           `json:"cpus,omitempty"`
	IdleTimeout int               `json:"idle_timeout_s,omitempty"`
	OnIdle      string            `json:"on_idle,omitempty"`
	Env         map[string]string `json:"env,omitempty"`
	Metadata    map[string]string `json:"metadata,omitempty"`
	// EgressAllow narrows the org's egress allowlist for this sandbox.
	EgressAllow []string `json:"egress_allow,omitempty"`
}

// Actor identifies who performs an action (for the audit log).
type Actor struct {
	OrgID string
	ID    string // api key id, "admin", "system", "gateway"
}

func (s *Service) audit(ctx context.Context, a Actor, action, sandboxID string, detail map[string]any) {
	if err := s.store.AddAudit(ctx, AuditEvent{OrgID: a.OrgID, Actor: a.ID, Action: action, SandboxID: sandboxID, Detail: detail}); err != nil {
		s.log.Warn("audit", "err", err)
	}
}

func (s *Service) pickNode(ctx context.Context, runtime string, skip map[string]bool) (Node, error) {
	nodes, err := s.store.ListNodes(ctx)
	if err != nil {
		return Node{}, err
	}
	load, err := s.store.NodeLoad(ctx)
	if err != nil {
		return Node{}, err
	}
	var best *Node
	bestScore := 2.0
	for i := range nodes {
		n := &nodes[i]
		if !n.Online || n.Draining || n.Capacity <= 0 || load[n.Name] >= n.Capacity || skip[n.Name] {
			continue
		}
		if runtime != "" && !contains(n.Runtimes, runtime) {
			continue
		}
		if score := float64(load[n.Name]) / float64(n.Capacity); score < bestScore {
			best, bestScore = n, score
		}
	}
	if best == nil {
		return Node{}, &apiErr{http.StatusServiceUnavailable, "no node with free capacity" + map[bool]string{true: " for runtime " + runtime}[runtime != ""]}
	}
	return *best, nil
}

func contains(xs []string, x string) bool {
	for _, v := range xs {
		if v == x {
			return true
		}
	}
	return false
}

// Create schedules and starts a sandbox.
func (s *Service) Create(ctx context.Context, a Actor, req CreateRequest) (SandboxRecord, error) {
	if req.Image != "" && !s.cfg.AllowCustomImages {
		return SandboxRecord{}, badRequest("custom images are disabled; use a template (GET /v1/templates)")
	}
	tname := req.Template
	if tname == "" && req.Image == "" {
		tname = s.cfg.DefaultTemplate
	}
	var tpl Template
	if tname != "" {
		var err error
		if tpl, err = s.store.GetTemplate(ctx, tname); errors.Is(err, ErrNotFound) {
			return SandboxRecord{}, badRequest("unknown template %q", tname)
		} else if err != nil {
			return SandboxRecord{}, err
		}
	}
	image := firstNonEmpty(req.Image, tpl.Image)
	runtime := firstNonEmpty(req.Runtime, tpl.Runtime)
	mem := firstPositive(req.MemoryMB, tpl.MemoryMB, 4096)
	cpus := req.CPUs
	if cpus <= 0 {
		cpus = tpl.CPUs
	}
	if cpus <= 0 {
		cpus = 2
	}
	if mem > 64<<10 || cpus > 32 {
		return SandboxRecord{}, badRequest("memory_mb must be <= 65536 and cpus <= 32")
	}
	idle := req.IdleTimeout
	if idle <= 0 {
		idle = int(s.cfg.IdleTimeout.Seconds())
	}
	onIdle := firstNonEmpty(req.OnIdle, s.cfg.OnIdle)
	if onIdle != "pause" && onIdle != "delete" {
		return SandboxRecord{}, badRequest("on_idle must be pause or delete")
	}
	env := map[string]string{}
	for k, v := range tpl.Env {
		env[k] = v
	}
	for k, v := range req.Env {
		if strings.HasPrefix(k, "SANDBOXD_") {
			return SandboxRecord{}, badRequest("env %s is reserved", k)
		}
		env[k] = v
	}

	var egressAllow []string
	if req.EgressAllow != nil {
		var err error
		if egressAllow, err = normalizeAllow(req.EgressAllow); err != nil {
			return SandboxRecord{}, err
		}
		orgAllow, err := s.store.OrgEgress(ctx, a.OrgID)
		if err != nil {
			return SandboxRecord{}, err
		}
		if err := checkNarrowing(egressAllow, s.effectiveAllow(nil, orgAllow)); err != nil {
			return SandboxRecord{}, err
		}
	}

	sb := SandboxRecord{
		ID: newID("", 12), OrgID: a.OrgID, Template: tname, Image: image, Runtime: runtime,
		MemoryMB: mem, CPUs: cpus, IdleTimeout: idle, OnIdle: onIdle, Metadata: req.Metadata, State: "creating",
	}
	// pickNode reads load outside the transaction; InsertSandbox re-checks
	// the node's capacity under a row lock, and we try the next node if it
	// filled up meanwhile.
	var node Node
	full := map[string]bool{}
	for {
		var err error
		if node, err = s.pickNode(ctx, runtime, full); err != nil {
			return SandboxRecord{}, err
		}
		sb.Node = node.Name
		err = s.store.InsertSandbox(ctx, sb)
		if errors.Is(err, ErrNodeFull) {
			full[node.Name] = true
			continue
		}
		if errors.Is(err, ErrQuota) {
			return sb, &apiErr{http.StatusTooManyRequests, err.Error()}
		}
		if err != nil {
			return sb, err
		}
		break
	}
	if egressAllow != nil {
		if err := s.store.SetSandboxEgress(ctx, sb.ID, egressAllow); err != nil {
			return sb, err
		}
	}
	_ = s.routes.Put(ctx, routes.Route{SandboxID: sb.ID, OrgID: sb.OrgID, NodeURL: node.URL, State: "creating"})

	start := time.Now()
	created, err := s.nodes.create(ctx, node.URL, nodeCreateRequest{
		ID: sb.ID, Image: image, Runtime: runtime, MemoryMB: mem, CPUs: cpus, Env: env,
		Metadata: map[string]string{"org": sb.OrgID},
	})
	if err != nil {
		metrics.Since(metrics.SandboxCreate.WithLabelValues("error"), start)
		bg := context.WithoutCancel(ctx)
		_ = s.store.SetSandboxState(bg, sb.ID, "failed", "", err.Error())
		_ = s.store.MarkDeleted(bg, sb.ID, "failed")
		_ = s.routes.Delete(bg, sb.ID)
		_ = s.nodes.delete(bg, node.URL, sb.ID) // in case it half-started
		s.audit(bg, a, "sandbox.create_failed", sb.ID, map[string]any{"node": node.Name, "error": err.Error()})
		return sb, &apiErr{http.StatusBadGateway, "could not start sandbox: " + err.Error()}
	}
	metrics.Since(metrics.SandboxCreate.WithLabelValues("ok"), start)
	if err := s.store.SetSandboxCreated(ctx, sb.ID, created.Image, created.Runtime); err != nil {
		return sb, err
	}
	sb.State, sb.Image, sb.Runtime = "running", created.Image, created.Runtime
	if err := s.routes.Put(ctx, routes.Route{SandboxID: sb.ID, OrgID: sb.OrgID, NodeURL: node.URL, State: "running"}); err != nil {
		return sb, err
	}
	_ = s.routes.Touch(ctx, sb.ID)
	_ = s.store.StartUsage(ctx, sb)
	s.audit(ctx, a, "sandbox.create", sb.ID, map[string]any{"node": node.Name, "template": tname, "image": sb.Image, "runtime": sb.Runtime})
	s.log.Info("sandbox created", "id", sb.ID, "org", sb.OrgID, "node", node.Name)
	return s.store.GetSandbox(ctx, sb.OrgID, sb.ID)
}

func (s *Service) nodeFor(ctx context.Context, sb SandboxRecord) (Node, error) {
	if sb.Node == "" {
		return Node{}, &apiErr{http.StatusConflict, "sandbox has no node"}
	}
	return s.store.GetNode(ctx, sb.Node)
}

// Delete removes a sandbox everywhere.
func (s *Service) Delete(ctx context.Context, a Actor, orgID, id string) error {
	sb, err := s.store.GetSandbox(ctx, orgID, id)
	if err != nil {
		return err
	}
	if n, err := s.nodeFor(ctx, sb); err == nil {
		if err := s.nodes.delete(ctx, n.URL, id); err != nil {
			return &apiErr{http.StatusBadGateway, err.Error()}
		}
	}
	_ = s.routes.Delete(ctx, id)
	_ = s.store.StopUsage(ctx, id)
	if err := s.store.MarkDeleted(ctx, id, "deleted"); err != nil {
		return err
	}
	s.audit(ctx, a, "sandbox.delete", id, nil)
	return nil
}

func (s *Service) transition(ctx context.Context, a Actor, orgID, id, action string) (SandboxRecord, error) {
	sb, err := s.store.GetSandbox(ctx, orgID, id)
	if err != nil {
		return sb, err
	}
	n, err := s.nodeFor(ctx, sb)
	if err != nil {
		return sb, err
	}
	res, err := s.nodes.action(ctx, n.URL, id, action)
	if errors.Is(err, errNodeNotFound) {
		return sb, &apiErr{http.StatusGone, "sandbox no longer exists on its node"}
	}
	if err != nil {
		return sb, &apiErr{http.StatusBadGateway, err.Error()}
	}
	if err := s.applyState(ctx, sb, n, res.State); err != nil {
		return sb, err
	}
	s.audit(ctx, a, "sandbox."+action, id, nil)
	return s.store.GetSandbox(ctx, orgID, id)
}

// applyState records a state change in Postgres, Redis and usage.
func (s *Service) applyState(ctx context.Context, sb SandboxRecord, n Node, state string) error {
	if err := s.store.SetSandboxState(ctx, sb.ID, state, "", ""); err != nil {
		return err
	}
	if err := s.routes.Put(ctx, routes.Route{SandboxID: sb.ID, OrgID: sb.OrgID, NodeURL: n.URL, State: state}); err != nil {
		return err
	}
	if state == "running" {
		_ = s.routes.Touch(ctx, sb.ID)
		_ = s.store.SetLastActive(ctx, sb.ID, time.Now())
		return s.store.StartUsage(ctx, sb)
	}
	return s.store.StopUsage(ctx, sb.ID)
}

func (s *Service) Pause(ctx context.Context, a Actor, orgID, id string) (SandboxRecord, error) {
	return s.transition(ctx, a, orgID, id, "pause")
}

func (s *Service) Resume(ctx context.Context, a Actor, orgID, id string) (SandboxRecord, error) {
	return s.transition(ctx, a, orgID, id, "resume")
}

// Keepalive resets the idle timer.
func (s *Service) Keepalive(ctx context.Context, orgID, id string) (SandboxRecord, error) {
	sb, err := s.store.GetSandbox(ctx, orgID, id)
	if err != nil {
		return sb, err
	}
	_ = s.routes.Touch(ctx, id)
	_ = s.store.SetLastActive(ctx, id, time.Now())
	return s.store.GetSandbox(ctx, orgID, id)
}

// isPaused: a state a sandbox can be resumed from. "paused" keeps memory
// (Docker freeze), "hibernated" only the disk (Kubernetes), "stopped" is a
// container that exited.
func isPaused(state string) bool {
	return state == "paused" || state == "hibernated" || state == "stopped"
}

// Wake is called by the gateway when traffic arrives for a paused sandbox.
func (s *Service) Wake(ctx context.Context, id string) error {
	sb, err := s.store.GetSandbox(ctx, "", id)
	if err != nil {
		return err
	}
	if sb.State == "running" {
		return nil
	}
	if !isPaused(sb.State) {
		return &apiErr{http.StatusConflict, "sandbox is " + sb.State}
	}
	_, err = s.transition(ctx, Actor{OrgID: sb.OrgID, ID: "gateway"}, "", id, "resume")
	return err
}

// AccessToken issues a gateway access token for a sandbox.
func (s *Service) AccessToken(sb SandboxRecord, ttl time.Duration) (string, time.Time) {
	if ttl <= 0 || ttl > 7*24*time.Hour {
		ttl = s.cfg.TokenTTL
	}
	return accesstoken.Issue(s.cfg.SigningKey, sb.ID, sb.OrgID, ttl)
}

// SandboxURLs are the gateway URLs of a sandbox.
type SandboxURLs struct {
	API     string `json:"api"`
	VNC     string `json:"vnc"`
	IDE     string `json:"ide"`
	Preview string `json:"preview"` // replace {port}
	CDP     string `json:"cdp"`
}

func (s *Service) URLs(id, token string) SandboxURLs {
	base := s.cfg.GatewayScheme + "://" + id + "." + s.cfg.SandboxDomain
	q := "access_token=" + token
	return SandboxURLs{
		API:     base,
		VNC:     base + "/vnc/vnc.html?" + q + "&autoconnect=1&resize=remote&path=vnc/websockify",
		IDE:     base + "/ide/?" + q,
		Preview: s.cfg.GatewayScheme + "://{port}-" + id + "." + s.cfg.SandboxDomain + "/?" + q,
		CDP:     base + "/cdp",
	}
}

// ---- node heartbeats and reconciliation ----

func (s *Service) Heartbeat(ctx context.Context, st manager.NodeStatus) error {
	if st.Name == "" || st.URL == "" {
		return badRequest("name and url are required")
	}
	running := 0
	reported := map[string]string{}
	for _, sb := range st.Sandboxes {
		reported[sb.ID] = sb.State
		if sb.State == "running" || sb.State == "starting" || isPaused(sb.State) {
			running++
		}
	}
	keeps := st.PauseKeepsMemory == nil || *st.PauseKeepsMemory // older nodes: Docker
	if err := s.store.UpsertNode(ctx, Node{Name: st.Name, URL: st.URL, Capacity: st.Capacity, Running: running, Runtimes: st.Runtimes, PauseKeepsMemory: keeps}); err != nil {
		return err
	}
	return s.reconcile(ctx, st.Name, reported)
}

func (s *Service) reconcile(ctx context.Context, nodeName string, reported map[string]string) error {
	n, err := s.store.GetNode(ctx, nodeName)
	if err != nil {
		return err
	}
	live, err := s.store.ListSandboxes(ctx, "", nodeName)
	if err != nil {
		return err
	}
	sys := Actor{ID: "system"}
	known := map[string]bool{}
	for _, sb := range live {
		known[sb.ID] = true
		st, ok := reported[sb.ID]
		switch {
		case sb.State == "creating":
			continue // a create call is in flight
		case !ok:
			if time.Since(sb.UpdatedAt) < time.Minute {
				continue
			}
			s.log.Warn("sandbox missing on its node", "id", sb.ID, "node", nodeName)
			_ = s.routes.Delete(ctx, sb.ID)
			_ = s.store.StopUsage(ctx, sb.ID)
			_ = s.store.MarkDeleted(ctx, sb.ID, "lost")
			// The container is gone; remove what is left (its workspace volume).
			go func(id string) { _ = s.nodes.delete(context.Background(), n.URL, id) }(sb.ID)
			s.audit(ctx, Actor{OrgID: sb.OrgID, ID: "system"}, "sandbox.lost", sb.ID, map[string]any{"node": nodeName})
		case st == "starting":
			// still booting after a restart
		case st != sb.State:
			s.log.Info("sandbox state changed on node", "id", sb.ID, "from", sb.State, "to", st)
			_ = s.applyState(ctx, sb, n, st)
		}
	}
	for id := range reported {
		if known[id] {
			continue
		}
		if deleted, err := s.store.WasDeleted(ctx, id); err == nil && deleted {
			s.log.Info("removing orphan sandbox", "id", id, "node", nodeName)
			go func() { _ = s.nodes.delete(context.Background(), n.URL, id) }()
			s.audit(ctx, sys, "sandbox.orphan_removed", id, map[string]any{"node": nodeName})
		}
	}
	return nil
}

// ---- idle reaping ----

// Reap pauses or deletes idle sandboxes. With several control plane
// replicas only the one holding the reaper lock does it on a given tick.
func (s *Service) Reap(ctx context.Context) {
	release, ok, err := s.store.TryLock(ctx, lockReaper)
	if err != nil {
		s.log.Warn("reap: lock", "err", err)
		return
	}
	if !ok {
		return // another replica is reaping
	}
	defer release()
	sbs, err := s.store.ListSandboxes(ctx, "", "")
	if err != nil {
		s.log.Warn("reap: list", "err", err)
		return
	}
	now := time.Now()
	for _, sb := range sbs {
		if sb.State != "running" {
			continue
		}
		last := sb.LastActive
		if t, err := s.routes.LastActive(ctx, sb.ID); err == nil && t.After(last) {
			last = t
			_ = s.store.SetLastActive(ctx, sb.ID, t)
		}
		if sb.IdleTimeout <= 0 || now.Sub(last) < time.Duration(sb.IdleTimeout)*time.Second {
			continue
		}
		a := Actor{OrgID: sb.OrgID, ID: "system"}
		s.log.Info("sandbox idle", "id", sb.ID, "idle", now.Sub(last).Round(time.Second), "action", sb.OnIdle)
		if sb.OnIdle == "delete" {
			err = s.Delete(ctx, a, "", sb.ID)
		} else {
			_, err = s.transition(ctx, a, "", sb.ID, "pause")
		}
		if err != nil {
			s.log.Warn("reap", "id", sb.ID, "err", err)
		} else {
			metrics.Reaped.WithLabelValues(sb.OnIdle).Inc()
		}
	}
}

// RunStats refreshes the sandbox and node gauges every interval.
func (s *Service) RunStats(ctx context.Context, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		s.refreshStats(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (s *Service) refreshStats(ctx context.Context) {
	byState, err := s.store.CountByState(ctx)
	if err != nil {
		s.log.Warn("stats", "err", err)
		return
	}
	metrics.Sandboxes.Reset()
	for st, n := range byState {
		metrics.Sandboxes.WithLabelValues(st).Set(float64(n))
	}
	nodes, err := s.store.ListNodes(ctx)
	if err != nil {
		return
	}
	load, err := s.store.NodeLoad(ctx)
	if err != nil {
		return
	}
	metrics.NodeCapacity.Reset()
	metrics.NodeSandboxes.Reset()
	metrics.NodeOnline.Reset()
	for _, n := range nodes {
		metrics.NodeCapacity.WithLabelValues(n.Name).Set(float64(n.Capacity))
		metrics.NodeSandboxes.WithLabelValues(n.Name).Set(float64(load[n.Name]))
		online := 0.0
		if n.Online {
			online = 1
		}
		metrics.NodeOnline.WithLabelValues(n.Name).Set(online)
	}
}

func (s *Service) RunReaper(ctx context.Context) {
	t := time.NewTicker(s.cfg.ReapInterval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			s.Reap(ctx)
		}
	}
}

// ---- audit stream from gateways ----

// RunAuditConsumer moves gateway audit events from Redis into Postgres.
func (s *Service) RunAuditConsumer(ctx context.Context) {
	const group = "controlplane"
	r := s.routes.R
	if err := r.XGroupCreateMkStream(ctx, routes.AuditStream, group, "0").Err(); err != nil && !strings.Contains(err.Error(), "BUSYGROUP") {
		s.log.Warn("audit consumer group", "err", err)
	}
	consumer := "cp-" + newID("", 6)
	for ctx.Err() == nil {
		res, err := r.XReadGroup(ctx, &redis.XReadGroupArgs{Group: group, Consumer: consumer,
			Streams: []string{routes.AuditStream, ">"}, Count: 200, Block: 5 * time.Second}).Result()
		if errors.Is(err, redis.Nil) {
			continue
		}
		if err != nil {
			if ctx.Err() == nil {
				s.log.Warn("audit read", "err", err)
				time.Sleep(2 * time.Second)
			}
			continue
		}
		for _, st := range res {
			for _, m := range st.Messages {
				var e routes.AuditEvent
				if raw, ok := m.Values["e"].(string); ok && json.Unmarshal([]byte(raw), &e) == nil {
					s.recordAudit(ctx, e)
				}
				r.XAck(ctx, routes.AuditStream, group, m.ID)
			}
		}
	}
}

// recordAudit stores an event from the gateway (API calls) or the egress
// proxy (denials, credential use).
func (s *Service) recordAudit(ctx context.Context, e routes.AuditEvent) {
	if e.Action == "" {
		_ = s.store.AddAudit(ctx, AuditEvent{At: time.Unix(e.At, 0), OrgID: e.OrgID, Actor: "gateway",
			Action: "sandbox.api", SandboxID: e.SandboxID,
			Detail: map[string]any{"method": e.Method, "path": e.Path, "status": e.Status, "ip": e.RemoteIP}})
		return
	}
	if e.OrgID == "" {
		if sb, err := s.store.GetSandbox(ctx, "", e.SandboxID); err == nil {
			e.OrgID = sb.OrgID
		}
	}
	if e.At == 0 {
		e.At = time.Now().Unix()
	}
	_ = s.store.AddAudit(ctx, AuditEvent{At: time.Unix(e.At, 0), OrgID: e.OrgID, Actor: firstNonEmpty(e.Actor, "system"),
		Action: e.Action, SandboxID: e.SandboxID, Detail: map[string]any{"host": e.Host, "detail": e.Detail}})
}

// ---- helpers ----

func firstNonEmpty(xs ...string) string {
	for _, x := range xs {
		if x != "" {
			return x
		}
	}
	return ""
}

func firstPositive(xs ...int) int {
	for _, x := range xs {
		if x > 0 {
			return x
		}
	}
	return 0
}

// sortNodes is used by the admin view.
func sortNodes(ns []Node) { sort.Slice(ns, func(i, j int) bool { return ns[i].Name < ns[j].Name }) }
