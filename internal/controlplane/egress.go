package controlplane

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/h-yu-u/sandbox-agent/internal/egress"
	"github.com/h-yu-u/sandbox-agent/internal/routes"
)

// ---- store ----

func (s *Store) OrgEgress(ctx context.Context, orgID string) ([]string, error) {
	var allow []string
	err := s.db.QueryRow(ctx, `SELECT egress_allow FROM orgs WHERE id=$1`, orgID).Scan(&allow)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	return allow, err
}

func (s *Store) SetOrgEgress(ctx context.Context, orgID string, allow []string) error {
	tag, err := s.db.Exec(ctx, `UPDATE orgs SET egress_allow=$2 WHERE id=$1`, orgID, allow)
	if err == nil && tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return err
}

func (s *Store) SandboxEgress(ctx context.Context, id string) (orgID string, allow []string, err error) {
	err = s.db.QueryRow(ctx, `SELECT org_id, egress_allow FROM sandboxes WHERE id=$1 AND deleted_at IS NULL`, id).Scan(&orgID, &allow)
	if errors.Is(err, pgx.ErrNoRows) {
		err = ErrNotFound
	}
	return
}

func (s *Store) SetSandboxEgress(ctx context.Context, id string, allow []string) error {
	_, err := s.db.Exec(ctx, `UPDATE sandboxes SET egress_allow=$2 WHERE id=$1`, id, allow)
	return err
}

// CredentialInfo is what the API shows: never the header values.
type CredentialInfo struct {
	Name        string    `json:"name"`
	Upstream    string    `json:"upstream"`
	HeaderNames []string  `json:"header_names"`
	URL         string    `json:"url"` // what sandboxes call
	UpdatedAt   time.Time `json:"updated_at"`
}

func (s *Store) PutCredential(ctx context.Context, orgID, name, upstream string, headerNames []string, sealed []byte) error {
	_, err := s.db.Exec(ctx, `INSERT INTO credentials(org_id,name,upstream,header_names,sealed) VALUES ($1,$2,$3,$4,$5)
		ON CONFLICT (org_id,name) DO UPDATE SET upstream=$3, header_names=$4, sealed=$5, updated_at=now()`,
		orgID, name, upstream, headerNames, sealed)
	return err
}

func (s *Store) ListCredentials(ctx context.Context, orgID string) ([]CredentialInfo, error) {
	rows, err := s.db.Query(ctx, `SELECT name, upstream, header_names, updated_at FROM credentials WHERE org_id=$1 ORDER BY name`, orgID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (CredentialInfo, error) {
		var c CredentialInfo
		err := r.Scan(&c.Name, &c.Upstream, &c.HeaderNames, &c.UpdatedAt)
		c.URL = "http://" + c.Name + ".cred"
		return c, err
	})
}

func (s *Store) DeleteCredential(ctx context.Context, orgID, name string) error {
	tag, err := s.db.Exec(ctx, `DELETE FROM credentials WHERE org_id=$1 AND name=$2`, orgID, name)
	if err == nil && tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return err
}

func (s *Store) sealedCredentials(ctx context.Context, orgID string) ([]sealedCred, error) {
	rows, err := s.db.Query(ctx, `SELECT name, upstream, sealed FROM credentials WHERE org_id=$1`, orgID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (sealedCred, error) {
		var c sealedCred
		return c, r.Scan(&c.name, &c.upstream, &c.sealed)
	})
}

type sealedCred struct {
	name, upstream string
	sealed         []byte
}

// ---- sealing ----

func (s *Service) aead() cipher.AEAD {
	k := sha256.Sum256(append([]byte("credentials:"), s.cfg.SigningKey...))
	b, _ := aes.NewCipher(k[:])
	g, _ := cipher.NewGCM(b)
	return g
}

func (s *Service) seal(orgID, name string, headers map[string]string) []byte {
	plain, _ := json.Marshal(headers)
	g := s.aead()
	nonce := make([]byte, g.NonceSize())
	_, _ = rand.Read(nonce)
	return g.Seal(nonce, nonce, plain, []byte(orgID+"/"+name))
}

func (s *Service) open(orgID, name string, sealed []byte) (map[string]string, error) {
	g := s.aead()
	if len(sealed) < g.NonceSize() {
		return nil, errors.New("credential: corrupt")
	}
	plain, err := g.Open(nil, sealed[:g.NonceSize()], sealed[g.NonceSize():], []byte(orgID+"/"+name))
	if err != nil {
		return nil, errors.New("credential: cannot decrypt (signing key changed?)")
	}
	var h map[string]string
	return h, json.Unmarshal(plain, &h)
}

// ---- policy ----

var hostPattern = regexp.MustCompile(`^(\*|(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*)$`)

func normalizeAllow(list []string) ([]string, error) {
	out := make([]string, 0, len(list))
	for _, p := range list {
		p = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(p), "."))
		if p == "" {
			continue
		}
		if !hostPattern.MatchString(p) {
			return nil, badRequest("egress_allow: %q is not a host, *.host or *", p)
		}
		if !slices.Contains(out, p) {
			out = append(out, p)
		}
	}
	return out, nil
}

// effectiveAllow resolves sandbox -> org -> platform default.
func (s *Service) effectiveAllow(sandbox, org []string) []string {
	switch {
	case sandbox != nil:
		return sandbox
	case org != nil:
		return org
	}
	return s.cfg.DefaultEgressAllow
}

// checkNarrowing makes sure a sandbox's list only uses what its org allows.
func checkNarrowing(want, orgAllow []string) error {
	p := egress.Policy{Allow: orgAllow}
	for _, h := range want {
		if slices.Contains(orgAllow, h) || slices.Contains(orgAllow, "*") {
			continue
		}
		if strings.HasPrefix(h, "*.") || h == "*" || !p.Allows(h) {
			return badRequest("egress_allow: %q is not allowed for this organization", h)
		}
	}
	return nil
}

// EgressPolicy is what the egress proxy asks for.
func (s *Service) EgressPolicy(ctx context.Context, id string) (*egress.Policy, error) {
	orgID, sbAllow, err := s.store.SandboxEgress(ctx, id)
	if err != nil {
		return nil, err
	}
	orgAllow, err := s.store.OrgEgress(ctx, orgID)
	if err != nil {
		return nil, err
	}
	pol := &egress.Policy{Allow: s.effectiveAllow(sbAllow, orgAllow)}
	creds, err := s.store.sealedCredentials(ctx, orgID)
	if err != nil {
		return nil, err
	}
	for _, c := range creds {
		h, err := s.open(orgID, c.name, c.sealed)
		if err != nil {
			s.log.Warn("credential", "org", orgID, "name", c.name, "err", err)
			continue
		}
		pol.Credentials = append(pol.Credentials, egress.Credential{Name: c.name, Upstream: c.upstream, Headers: h})
	}
	return pol, nil
}

var credName = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?$`)

// ---- HTTP ----

func (s *Server) handleListCredentials(w http.ResponseWriter, r *http.Request, a Actor) {
	cs, err := s.svc.store.ListCredentials(r.Context(), a.OrgID)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"credentials": cs})
}

func (s *Server) handlePutCredential(w http.ResponseWriter, r *http.Request, a Actor) {
	name := r.PathValue("name")
	var req struct {
		Upstream string            `json:"upstream"`
		Headers  map[string]string `json:"headers"`
	}
	if !decode(w, r, &req) {
		return
	}
	u, err := url.Parse(req.Upstream)
	switch {
	case !credName.MatchString(name):
		err = badRequest("name must be lowercase letters, digits and dashes")
	case err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "":
		err = badRequest("upstream must be an https:// URL without credentials or query")
	case len(req.Headers) == 0:
		err = badRequest("headers are required, e.g. {\"x-api-key\": \"...\"}")
	}
	if err != nil {
		s.fail(w, err)
		return
	}
	names := make([]string, 0, len(req.Headers))
	for k := range req.Headers {
		names = append(names, http.CanonicalHeaderKey(k))
	}
	slices.Sort(names)
	if err := s.svc.store.PutCredential(r.Context(), a.OrgID, name, req.Upstream, names, s.svc.seal(a.OrgID, name, req.Headers)); err != nil {
		s.fail(w, err)
		return
	}
	s.svc.audit(r.Context(), a, "credential.put", "", map[string]any{"name": name, "upstream": req.Upstream})
	writeJSON(w, 200, CredentialInfo{Name: name, Upstream: req.Upstream, HeaderNames: names, URL: "http://" + name + ".cred", UpdatedAt: time.Now()})
}

func (s *Server) handleDeleteCredential(w http.ResponseWriter, r *http.Request, a Actor) {
	if err := s.svc.store.DeleteCredential(r.Context(), a.OrgID, r.PathValue("name")); err != nil {
		s.fail(w, err)
		return
	}
	s.svc.audit(r.Context(), a, "credential.delete", "", map[string]any{"name": r.PathValue("name")})
	writeJSON(w, 200, map[string]string{"deleted": r.PathValue("name")})
}

func (s *Server) handleGetEgress(w http.ResponseWriter, r *http.Request, a Actor) {
	allow, err := s.svc.store.OrgEgress(r.Context(), a.OrgID)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"egress_allow": s.svc.effectiveAllow(nil, allow), "inherited": allow == nil})
}

func (s *Server) handleInternalAudit(w http.ResponseWriter, r *http.Request) {
	var e routes.AuditEvent
	if !decode(w, r, &e) {
		return
	}
	if !strings.HasPrefix(e.Action, "egress.") {
		writeError(w, 400, errors.New("only egress.* events"))
		return
	}
	s.svc.recordAudit(r.Context(), e)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleInternalEgress(w http.ResponseWriter, r *http.Request) {
	p, err := s.svc.EgressPolicy(r.Context(), r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, p)
}
