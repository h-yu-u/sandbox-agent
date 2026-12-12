package controlplane

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/h-yu-u/sandbox-agent/internal/manager"
)

// Server is the control plane's HTTP API.
type Server struct {
	svc *Service
	mux *http.ServeMux
	// Extra is mounted at "/" (e.g. the web workbench). May be nil.
	Extra http.Handler
}

type ctxKey struct{}

func NewServer(svc *Service) *Server {
	s := &Server{svc: svc, mux: http.NewServeMux()}
	m := s.mux
	m.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, map[string]string{"status": "ok"}) })

	// Organization API (API key: "Bearer sk_...").
	m.HandleFunc("GET /v1/me", s.org(s.handleMe))
	m.HandleFunc("POST /v1/sandboxes", s.org(s.handleCreate))
	m.HandleFunc("GET /v1/sandboxes", s.org(s.handleList))
	m.HandleFunc("GET /v1/sandboxes/{id}", s.org(s.handleGet))
	m.HandleFunc("DELETE /v1/sandboxes/{id}", s.org(s.handleDelete))
	m.HandleFunc("POST /v1/sandboxes/{id}/pause", s.org(s.handlePause))
	m.HandleFunc("POST /v1/sandboxes/{id}/resume", s.org(s.handleResume))
	m.HandleFunc("POST /v1/sandboxes/{id}/keepalive", s.org(s.handleKeepalive))
	m.HandleFunc("POST /v1/sandboxes/{id}/access-token", s.org(s.handleToken))
	m.HandleFunc("GET /v1/templates", s.org(s.handleTemplates))
	m.HandleFunc("GET /v1/usage", s.org(s.handleUsage))
	m.HandleFunc("GET /v1/audit", s.org(s.handleAudit))
	m.HandleFunc("GET /v1/egress", s.org(s.handleGetEgress))
	m.HandleFunc("GET /v1/credentials", s.org(s.handleListCredentials))
	m.HandleFunc("PUT /v1/credentials/{name}", s.org(s.handlePutCredential))
	m.HandleFunc("DELETE /v1/credentials/{name}", s.org(s.handleDeleteCredential))

	// Admin API ("Bearer $ADMIN_API_KEY").
	m.HandleFunc("POST /v1/admin/orgs", s.admin(s.handleCreateOrg))
	m.HandleFunc("GET /v1/admin/orgs", s.admin(s.handleListOrgs))
	m.HandleFunc("PATCH /v1/admin/orgs/{id}", s.admin(s.handleUpdateOrg))
	m.HandleFunc("POST /v1/admin/orgs/{id}/api-keys", s.admin(s.handleCreateKey))
	m.HandleFunc("GET /v1/admin/orgs/{id}/api-keys", s.admin(s.handleListKeys))
	m.HandleFunc("DELETE /v1/admin/api-keys/{id}", s.admin(s.handleRevokeKey))
	m.HandleFunc("GET /v1/admin/nodes", s.admin(s.handleListNodes))
	m.HandleFunc("POST /v1/admin/nodes/{name}/drain", s.admin(s.handleDrain))
	m.HandleFunc("PUT /v1/admin/templates/{name}", s.admin(s.handlePutTemplate))
	m.HandleFunc("DELETE /v1/admin/templates/{name}", s.admin(s.handleDeleteTemplate))
	m.HandleFunc("GET /v1/admin/sandboxes", s.admin(s.handleAdminSandboxes))
	m.HandleFunc("DELETE /v1/admin/sandboxes/{id}", s.admin(s.handleAdminDelete))
	m.HandleFunc("GET /v1/admin/audit", s.admin(s.handleAdminAudit))

	// Internal API for nodes and gateways ("Bearer $INTERNAL_SECRET").
	m.HandleFunc("POST /internal/nodes/heartbeat", s.internal(s.handleHeartbeat))
	m.HandleFunc("POST /internal/sandboxes/{id}/wake", s.internal(s.handleWake))
	m.HandleFunc("GET /internal/sandboxes/{id}/egress", s.internal(s.handleInternalEgress))
	m.HandleFunc("POST /internal/audit", s.internal(s.handleInternalAudit))
	return s
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if s.Extra != nil && !strings.HasPrefix(r.URL.Path, "/v1/") && !strings.HasPrefix(r.URL.Path, "/internal/") && r.URL.Path != "/healthz" {
		s.Extra.ServeHTTP(w, r)
		return
	}
	s.mux.ServeHTTP(w, r)
}

func bearer(r *http.Request) string {
	h := r.Header.Get("Authorization")
	if strings.HasPrefix(h, "Bearer ") {
		return strings.TrimPrefix(h, "Bearer ")
	}
	return ""
}

func secretEq(a, b string) bool {
	return b != "" && subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func (s *Server) org(h func(http.ResponseWriter, *http.Request, Actor)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		key := bearer(r)
		if !strings.HasPrefix(key, "sk_") {
			writeError(w, http.StatusUnauthorized, errors.New("missing or invalid API key"))
			return
		}
		keyID, orgID, err := s.svc.store.AuthAPIKey(r.Context(), key)
		if err != nil {
			writeError(w, http.StatusUnauthorized, errors.New("missing or invalid API key"))
			return
		}
		h(w, r, Actor{OrgID: orgID, ID: keyID})
	}
}

func (s *Server) admin(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !secretEq(bearer(r), s.svc.cfg.AdminAPIKey) {
			writeError(w, http.StatusUnauthorized, errors.New("admin API key required"))
			return
		}
		h(w, r)
	}
}

func (s *Server) internal(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !secretEq(bearer(r), s.svc.cfg.InternalSecret) {
			writeError(w, http.StatusUnauthorized, errors.New("internal secret required"))
			return
		}
		h(w, r)
	}
}

// ---- responses ----

type sandboxView struct {
	SandboxRecord
	AccessToken          string       `json:"access_token,omitempty"`
	AccessTokenExpiresAt *time.Time   `json:"access_token_expires_at,omitempty"`
	URLs                 *SandboxURLs `json:"urls,omitempty"`
}

func (s *Server) view(sb SandboxRecord, withToken bool) sandboxView {
	v := sandboxView{SandboxRecord: sb}
	if withToken {
		tok, exp := s.svc.AccessToken(sb, 0)
		urls := s.svc.URLs(sb.ID, tok)
		v.AccessToken, v.AccessTokenExpiresAt, v.URLs = tok, &exp, &urls
	}
	return v
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}

func writeError(w http.ResponseWriter, code int, err error) {
	writeJSON(w, code, map[string]string{"error": err.Error()})
}

func (s *Server) fail(w http.ResponseWriter, err error) {
	var ae *apiErr
	switch {
	case errors.As(err, &ae):
		writeError(w, ae.code, ae)
	case errors.Is(err, ErrNotFound):
		writeError(w, http.StatusNotFound, err)
	case errors.Is(err, context.Canceled):
		writeError(w, 499, err)
	default:
		s.svc.log.Error("request failed", "err", err)
		writeError(w, http.StatusInternalServerError, errors.New("internal error"))
	}
}

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	if r.ContentLength == 0 {
		return true
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		writeError(w, http.StatusBadRequest, fmt.Errorf("invalid JSON body: %w", err))
		return false
	}
	return true
}

// ---- org handlers ----

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request, a Actor) {
	o, err := s.svc.store.GetOrg(r.Context(), a.OrgID)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"org": o, "api_key_id": a.ID, "sandbox_domain": s.svc.cfg.SandboxDomain})
}

func (s *Server) handleCreate(w http.ResponseWriter, r *http.Request, a Actor) {
	var req CreateRequest
	if !decode(w, r, &req) {
		return
	}
	sb, err := s.svc.Create(r.Context(), a, req)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, s.view(sb, true))
}

func (s *Server) handleList(w http.ResponseWriter, r *http.Request, a Actor) {
	sbs, err := s.svc.store.ListSandboxes(r.Context(), a.OrgID, "")
	if err != nil {
		s.fail(w, err)
		return
	}
	out := make([]sandboxView, 0, len(sbs))
	for _, sb := range sbs {
		out = append(out, s.view(sb, false))
	}
	writeJSON(w, 200, map[string]any{"sandboxes": out})
}

func (s *Server) handleGet(w http.ResponseWriter, r *http.Request, a Actor) {
	sb, err := s.svc.store.GetSandbox(r.Context(), a.OrgID, r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, s.view(sb, true))
}

func (s *Server) handleDelete(w http.ResponseWriter, r *http.Request, a Actor) {
	if err := s.svc.Delete(r.Context(), a, a.OrgID, r.PathValue("id")); err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]string{"deleted": r.PathValue("id")})
}

func (s *Server) handlePause(w http.ResponseWriter, r *http.Request, a Actor) {
	sb, err := s.svc.Pause(r.Context(), a, a.OrgID, r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, s.view(sb, false))
}

func (s *Server) handleResume(w http.ResponseWriter, r *http.Request, a Actor) {
	sb, err := s.svc.Resume(r.Context(), a, a.OrgID, r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, s.view(sb, true))
}

func (s *Server) handleKeepalive(w http.ResponseWriter, r *http.Request, a Actor) {
	sb, err := s.svc.Keepalive(r.Context(), a.OrgID, r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, s.view(sb, false))
}

func (s *Server) handleToken(w http.ResponseWriter, r *http.Request, a Actor) {
	var req struct {
		TTL int `json:"ttl_s"`
	}
	if !decode(w, r, &req) {
		return
	}
	sb, err := s.svc.store.GetSandbox(r.Context(), a.OrgID, r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	tok, exp := s.svc.AccessToken(sb, time.Duration(req.TTL)*time.Second)
	s.svc.audit(r.Context(), a, "sandbox.access_token", sb.ID, map[string]any{"expires_at": exp})
	writeJSON(w, 200, map[string]any{"access_token": tok, "expires_at": exp, "urls": s.svc.URLs(sb.ID, tok)})
}

func (s *Server) handleTemplates(w http.ResponseWriter, r *http.Request, a Actor) {
	ts, err := s.svc.store.ListTemplates(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"templates": ts, "default": s.svc.cfg.DefaultTemplate})
}

// GET /v1/usage?from=RFC3339&to=RFC3339 (default: this calendar month, UTC)
func (s *Server) handleUsage(w http.ResponseWriter, r *http.Request, a Actor) {
	now := time.Now().UTC()
	from := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC)
	to := now
	var err error
	if v := r.URL.Query().Get("from"); v != "" {
		if from, err = time.Parse(time.RFC3339, v); err != nil {
			writeError(w, 400, errors.New("from must be RFC3339"))
			return
		}
	}
	if v := r.URL.Query().Get("to"); v != "" {
		if to, err = time.Parse(time.RFC3339, v); err != nil {
			writeError(w, 400, errors.New("to must be RFC3339"))
			return
		}
	}
	u, err := s.svc.store.Usage(r.Context(), a.OrgID, from, to)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, u)
}

func (s *Server) auditList(w http.ResponseWriter, r *http.Request, orgID string) {
	q := r.URL.Query()
	before, _ := strconv.ParseInt(q.Get("before"), 10, 64)
	limit, _ := strconv.Atoi(q.Get("limit"))
	evs, err := s.svc.store.ListAudit(r.Context(), orgID, q.Get("sandbox_id"), before, limit)
	if err != nil {
		s.fail(w, err)
		return
	}
	if evs == nil {
		evs = []AuditEvent{}
	}
	writeJSON(w, 200, map[string]any{"events": evs})
}

func (s *Server) handleAudit(w http.ResponseWriter, r *http.Request, a Actor) {
	s.auditList(w, r, a.OrgID)
}

// ---- admin handlers ----

func (s *Server) handleCreateOrg(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name         string `json:"name"`
		MaxSandboxes int    `json:"max_sandboxes"`
		WithKey      bool   `json:"with_api_key"`
	}
	if !decode(w, r, &req) {
		return
	}
	if req.Name == "" {
		writeError(w, 400, errors.New("name is required"))
		return
	}
	if req.MaxSandboxes <= 0 {
		req.MaxSandboxes = 10
	}
	o, err := s.svc.store.CreateOrg(r.Context(), req.Name, req.MaxSandboxes)
	if err != nil {
		s.fail(w, err)
		return
	}
	s.svc.audit(r.Context(), Actor{OrgID: o.ID, ID: "admin"}, "org.create", "", map[string]any{"name": o.Name})
	out := map[string]any{"org": o}
	if req.WithKey {
		key, rec, err := s.svc.store.CreateAPIKey(r.Context(), o.ID, "default")
		if err != nil {
			s.fail(w, err)
			return
		}
		out["api_key"], out["api_key_record"] = key, rec
	}
	writeJSON(w, http.StatusCreated, out)
}

func (s *Server) handleListOrgs(w http.ResponseWriter, r *http.Request) {
	os, err := s.svc.store.ListOrgs(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"orgs": os})
}

func (s *Server) handleUpdateOrg(w http.ResponseWriter, r *http.Request) {
	var req struct {
		MaxSandboxes *int `json:"max_sandboxes"`
		// EgressAllow: a list replaces the org's allowlist; [] blocks all
		// egress; null (or absent) leaves it unchanged. Use
		// "reset_egress": true to go back to the platform default.
		EgressAllow []string `json:"egress_allow"`
		ResetEgress bool     `json:"reset_egress"`
	}
	if !decode(w, r, &req) {
		return
	}
	if req.MaxSandboxes != nil {
		if *req.MaxSandboxes <= 0 {
			writeError(w, 400, errors.New("max_sandboxes must be positive"))
			return
		}
		if err := s.svc.store.UpdateOrgLimit(r.Context(), r.PathValue("id"), *req.MaxSandboxes); err != nil {
			s.fail(w, err)
			return
		}
	}
	if req.EgressAllow != nil || req.ResetEgress {
		var allow []string
		if !req.ResetEgress {
			var err error
			if allow, err = normalizeAllow(req.EgressAllow); err != nil {
				s.fail(w, err)
				return
			}
		}
		if err := s.svc.store.SetOrgEgress(r.Context(), r.PathValue("id"), allow); err != nil {
			s.fail(w, err)
			return
		}
	}
	o, err := s.svc.store.GetOrg(r.Context(), r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, o)
}

func (s *Server) handleCreateKey(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name string `json:"name"`
	}
	if !decode(w, r, &req) {
		return
	}
	orgID := r.PathValue("id")
	if _, err := s.svc.store.GetOrg(r.Context(), orgID); err != nil {
		s.fail(w, err)
		return
	}
	key, rec, err := s.svc.store.CreateAPIKey(r.Context(), orgID, req.Name)
	if err != nil {
		s.fail(w, err)
		return
	}
	s.svc.audit(r.Context(), Actor{OrgID: orgID, ID: "admin"}, "api_key.create", "", map[string]any{"key_id": rec.ID})
	writeJSON(w, http.StatusCreated, map[string]any{"api_key": key, "record": rec})
}

func (s *Server) handleListKeys(w http.ResponseWriter, r *http.Request) {
	ks, err := s.svc.store.ListAPIKeys(r.Context(), r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"api_keys": ks})
}

func (s *Server) handleRevokeKey(w http.ResponseWriter, r *http.Request) {
	if err := s.svc.store.RevokeAPIKey(r.Context(), r.PathValue("id")); err != nil {
		s.fail(w, err)
		return
	}
	s.svc.audit(r.Context(), Actor{ID: "admin"}, "api_key.revoke", "", map[string]any{"key_id": r.PathValue("id")})
	writeJSON(w, 200, map[string]string{"revoked": r.PathValue("id")})
}

func (s *Server) handleListNodes(w http.ResponseWriter, r *http.Request) {
	ns, err := s.svc.store.ListNodes(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	sortNodes(ns)
	writeJSON(w, 200, map[string]any{"nodes": ns})
}

func (s *Server) handleDrain(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Draining *bool `json:"draining"`
	}
	if !decode(w, r, &req) {
		return
	}
	d := true
	if req.Draining != nil {
		d = *req.Draining
	}
	if err := s.svc.store.SetDraining(r.Context(), r.PathValue("name"), d); err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"node": r.PathValue("name"), "draining": d})
}

func (s *Server) handlePutTemplate(w http.ResponseWriter, r *http.Request) {
	var t Template
	if !decode(w, r, &t) {
		return
	}
	t.Name = r.PathValue("name")
	if t.Image == "" {
		writeError(w, 400, errors.New("image is required"))
		return
	}
	if err := s.svc.store.PutTemplate(r.Context(), t); err != nil {
		s.fail(w, err)
		return
	}
	got, err := s.svc.store.GetTemplate(r.Context(), t.Name)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, got)
}

func (s *Server) handleDeleteTemplate(w http.ResponseWriter, r *http.Request) {
	if err := s.svc.store.DeleteTemplate(r.Context(), r.PathValue("name")); err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]string{"deleted": r.PathValue("name")})
}

func (s *Server) handleAdminSandboxes(w http.ResponseWriter, r *http.Request) {
	sbs, err := s.svc.store.ListSandboxes(r.Context(), r.URL.Query().Get("org_id"), r.URL.Query().Get("node"))
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"sandboxes": sbs})
}

func (s *Server) handleAdminDelete(w http.ResponseWriter, r *http.Request) {
	if err := s.svc.Delete(r.Context(), Actor{ID: "admin"}, "", r.PathValue("id")); err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]string{"deleted": r.PathValue("id")})
}

func (s *Server) handleAdminAudit(w http.ResponseWriter, r *http.Request) {
	s.auditList(w, r, r.URL.Query().Get("org_id"))
}

// ---- internal handlers ----

func (s *Server) handleHeartbeat(w http.ResponseWriter, r *http.Request) {
	var st manager.NodeStatus
	if !decode(w, r, &st) {
		return
	}
	if err := s.svc.Heartbeat(r.Context(), st); err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]string{"status": "ok"})
}

func (s *Server) handleWake(w http.ResponseWriter, r *http.Request) {
	if err := s.svc.Wake(r.Context(), r.PathValue("id")); err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]string{"status": "running"})
}
