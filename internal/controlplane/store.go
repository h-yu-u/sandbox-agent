package controlplane

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

// Store is the PostgreSQL persistence layer.
type Store struct {
	db   *pgxpool.Pool
	keys keyCache
}

// ErrNotFound is returned when a row does not exist (or is not visible).
var ErrNotFound = errors.New("not found")

func OpenStore(ctx context.Context, url string) (*Store, error) {
	db, err := pgxpool.New(ctx, url)
	if err != nil {
		return nil, err
	}
	// The database may still be starting (docker compose).
	var pingErr error
	for i := 0; i < 30; i++ {
		if pingErr = db.Ping(ctx); pingErr == nil {
			break
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(time.Second):
		}
	}
	if pingErr != nil {
		return nil, fmt.Errorf("postgres: %w", pingErr)
	}
	s := &Store{db: db}
	return s, s.migrate(ctx)
}

func (s *Store) Close() { s.db.Close() }

// migrate applies embedded migrations in name order, each once.
func (s *Store) migrate(ctx context.Context) error {
	if _, err := s.db.Exec(ctx, `CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`); err != nil {
		return err
	}
	names, err := fs.Glob(migrationsFS, "migrations/*.sql")
	if err != nil {
		return err
	}
	sort.Strings(names)
	for _, n := range names {
		var done bool
		if err := s.db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE name=$1)`, n).Scan(&done); err != nil {
			return err
		}
		if done {
			continue
		}
		sql, _ := migrationsFS.ReadFile(n)
		err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
			// Serialize concurrent starters.
			if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, lockMigrations); err != nil {
				return err
			}
			var again bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE name=$1)`, n).Scan(&again); err != nil || again {
				return err
			}
			if _, err := tx.Exec(ctx, string(sql)); err != nil {
				return fmt.Errorf("%s: %w", n, err)
			}
			_, err := tx.Exec(ctx, `INSERT INTO schema_migrations(name) VALUES ($1)`, n)
			return err
		})
		if err != nil {
			return err
		}
	}
	return nil
}

func newID(prefix string, n int) string {
	const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	for i := range b {
		b[i] = alphabet[int(b[i])%len(alphabet)]
	}
	b[0] = alphabet[int(b[0])%26]
	return prefix + string(b)
}

// ---- orgs and API keys ----

type Org struct {
	ID           string    `json:"id"`
	Name         string    `json:"name"`
	MaxSandboxes int       `json:"max_sandboxes"`
	CreatedAt    time.Time `json:"created_at"`
}

func (s *Store) CreateOrg(ctx context.Context, name string, maxSandboxes int) (Org, error) {
	o := Org{ID: newID("org_", 10), Name: name, MaxSandboxes: maxSandboxes}
	err := s.db.QueryRow(ctx, `INSERT INTO orgs(id,name,max_sandboxes) VALUES ($1,$2,$3) RETURNING created_at`,
		o.ID, o.Name, o.MaxSandboxes).Scan(&o.CreatedAt)
	return o, err
}

func (s *Store) GetOrg(ctx context.Context, id string) (Org, error) {
	var o Org
	err := s.db.QueryRow(ctx, `SELECT id,name,max_sandboxes,created_at FROM orgs WHERE id=$1`, id).
		Scan(&o.ID, &o.Name, &o.MaxSandboxes, &o.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return o, ErrNotFound
	}
	return o, err
}

func (s *Store) ListOrgs(ctx context.Context) ([]Org, error) {
	rows, err := s.db.Query(ctx, `SELECT id,name,max_sandboxes,created_at FROM orgs ORDER BY created_at`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Org, error) {
		var o Org
		return o, r.Scan(&o.ID, &o.Name, &o.MaxSandboxes, &o.CreatedAt)
	})
}

func (s *Store) UpdateOrgLimit(ctx context.Context, id string, maxSandboxes int) error {
	t, err := s.db.Exec(ctx, `UPDATE orgs SET max_sandboxes=$2 WHERE id=$1`, id, maxSandboxes)
	if err == nil && t.RowsAffected() == 0 {
		return ErrNotFound
	}
	return err
}

type APIKey struct {
	ID         string     `json:"id"`
	OrgID      string     `json:"org_id"`
	Name       string     `json:"name"`
	Prefix     string     `json:"prefix"`
	CreatedAt  time.Time  `json:"created_at"`
	LastUsedAt *time.Time `json:"last_used_at,omitempty"`
	RevokedAt  *time.Time `json:"revoked_at,omitempty"`
}

func hashKey(key string) []byte {
	h := sha256.Sum256([]byte(key))
	return h[:]
}

// CreateAPIKey returns the new secret key (shown once) and its record.
func (s *Store) CreateAPIKey(ctx context.Context, orgID, name string) (string, APIKey, error) {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		return "", APIKey{}, err
	}
	key := "sk_" + hex.EncodeToString(b)
	k := APIKey{ID: newID("key_", 10), OrgID: orgID, Name: name, Prefix: key[:10]}
	err := s.db.QueryRow(ctx, `INSERT INTO api_keys(id,org_id,name,hash,prefix) VALUES ($1,$2,$3,$4,$5) RETURNING created_at`,
		k.ID, orgID, name, hashKey(key), k.Prefix).Scan(&k.CreatedAt)
	return key, k, err
}

func (s *Store) ListAPIKeys(ctx context.Context, orgID string) ([]APIKey, error) {
	rows, err := s.db.Query(ctx, `SELECT id,org_id,name,prefix,created_at,last_used_at,revoked_at FROM api_keys WHERE org_id=$1 ORDER BY created_at`, orgID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (APIKey, error) {
		var k APIKey
		return k, r.Scan(&k.ID, &k.OrgID, &k.Name, &k.Prefix, &k.CreatedAt, &k.LastUsedAt, &k.RevokedAt)
	})
}

func (s *Store) RevokeAPIKey(ctx context.Context, id string) error {
	t, err := s.db.Exec(ctx, `UPDATE api_keys SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL`, id)
	s.keys.forget(id)
	if err == nil && t.RowsAffected() == 0 {
		return ErrNotFound
	}
	return err
}

// ---- nodes ----

type Node struct {
	Name     string    `json:"name"`
	URL      string    `json:"url"`
	Capacity int       `json:"capacity"`
	Running  int       `json:"running"`
	Runtimes []string  `json:"runtimes"`
	Draining bool      `json:"draining"`
	LastSeen time.Time `json:"last_seen"`
	Online   bool      `json:"online"`
	// PauseKeepsMemory: pause freezes processes (Docker). False: pause
	// keeps only the disk and the sandbox is "hibernated" (Kubernetes).
	PauseKeepsMemory bool `json:"pause_keeps_memory"`
}

const nodeOfflineAfter = 45 * time.Second

func (s *Store) UpsertNode(ctx context.Context, n Node) error {
	_, err := s.db.Exec(ctx, `
		INSERT INTO nodes(name,url,capacity,running,runtimes,pause_keeps_memory,last_seen) VALUES ($1,$2,$3,$4,$5,$6,now())
		ON CONFLICT (name) DO UPDATE SET url=$2, capacity=$3, running=$4, runtimes=$5, pause_keeps_memory=$6, last_seen=now()`,
		n.Name, n.URL, n.Capacity, n.Running, n.Runtimes, n.PauseKeepsMemory)
	return err
}

func scanNode(r pgx.CollectableRow) (Node, error) {
	var n Node
	err := r.Scan(&n.Name, &n.URL, &n.Capacity, &n.Running, &n.Runtimes, &n.Draining, &n.LastSeen, &n.PauseKeepsMemory)
	n.Online = time.Since(n.LastSeen) < nodeOfflineAfter
	return n, err
}

func (s *Store) ListNodes(ctx context.Context) ([]Node, error) {
	rows, err := s.db.Query(ctx, `SELECT name,url,capacity,running,runtimes,draining,last_seen,pause_keeps_memory FROM nodes ORDER BY name`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scanNode)
}

func (s *Store) GetNode(ctx context.Context, name string) (Node, error) {
	rows, err := s.db.Query(ctx, `SELECT name,url,capacity,running,runtimes,draining,last_seen,pause_keeps_memory FROM nodes WHERE name=$1`, name)
	if err != nil {
		return Node{}, err
	}
	n, err := pgx.CollectExactlyOneRow(rows, scanNode)
	if errors.Is(err, pgx.ErrNoRows) {
		return n, ErrNotFound
	}
	return n, err
}

func (s *Store) SetDraining(ctx context.Context, name string, draining bool) error {
	t, err := s.db.Exec(ctx, `UPDATE nodes SET draining=$2 WHERE name=$1`, name, draining)
	if err == nil && t.RowsAffected() == 0 {
		return ErrNotFound
	}
	return err
}

// ---- templates ----

type Template struct {
	Name        string            `json:"name"`
	Image       string            `json:"image"`
	Runtime     string            `json:"runtime,omitempty"`
	MemoryMB    int               `json:"memory_mb,omitempty"`
	CPUs        float64           `json:"cpus,omitempty"`
	Env         map[string]string `json:"env,omitempty"`
	Description string            `json:"description,omitempty"`
	CreatedAt   time.Time         `json:"created_at"`
}

func (s *Store) PutTemplate(ctx context.Context, t Template) error {
	env, _ := json.Marshal(nonNil(t.Env))
	_, err := s.db.Exec(ctx, `
		INSERT INTO templates(name,image,runtime,memory_mb,cpus,env,description) VALUES ($1,$2,$3,$4,$5,$6,$7)
		ON CONFLICT (name) DO UPDATE SET image=$2, runtime=$3, memory_mb=$4, cpus=$5, env=$6, description=$7`,
		t.Name, t.Image, t.Runtime, t.MemoryMB, t.CPUs, env, t.Description)
	return err
}

func scanTemplate(r pgx.CollectableRow) (Template, error) {
	var t Template
	var env []byte
	err := r.Scan(&t.Name, &t.Image, &t.Runtime, &t.MemoryMB, &t.CPUs, &env, &t.Description, &t.CreatedAt)
	_ = json.Unmarshal(env, &t.Env)
	return t, err
}

func (s *Store) GetTemplate(ctx context.Context, name string) (Template, error) {
	rows, err := s.db.Query(ctx, `SELECT name,image,runtime,memory_mb,cpus,env,description,created_at FROM templates WHERE name=$1`, name)
	if err != nil {
		return Template{}, err
	}
	t, err := pgx.CollectExactlyOneRow(rows, scanTemplate)
	if errors.Is(err, pgx.ErrNoRows) {
		return t, ErrNotFound
	}
	return t, err
}

func (s *Store) ListTemplates(ctx context.Context) ([]Template, error) {
	rows, err := s.db.Query(ctx, `SELECT name,image,runtime,memory_mb,cpus,env,description,created_at FROM templates ORDER BY name`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scanTemplate)
}

func (s *Store) DeleteTemplate(ctx context.Context, name string) error {
	t, err := s.db.Exec(ctx, `DELETE FROM templates WHERE name=$1`, name)
	if err == nil && t.RowsAffected() == 0 {
		return ErrNotFound
	}
	return err
}

// ---- sandboxes ----

type SandboxRecord struct {
	ID          string            `json:"id"`
	OrgID       string            `json:"org_id"`
	Node        string            `json:"node,omitempty"`
	Template    string            `json:"template,omitempty"`
	Image       string            `json:"image"`
	Runtime     string            `json:"runtime"`
	MemoryMB    int               `json:"memory_mb"`
	CPUs        float64           `json:"cpus"`
	State       string            `json:"state"`
	Error       string            `json:"error,omitempty"`
	IdleTimeout int               `json:"idle_timeout_s"`
	OnIdle      string            `json:"on_idle"`
	Metadata    map[string]string `json:"metadata,omitempty"`
	CreatedAt   time.Time         `json:"created_at"`
	UpdatedAt   time.Time         `json:"updated_at"`
	LastActive  time.Time         `json:"last_active"`
	// PauseKeepsMemory says what pause does on this sandbox's node: true
	// freezes it (processes and dev servers survive, ~50 ms to resume);
	// false hibernates it (state "hibernated": only /workspace survives,
	// resuming is a cold start).
	PauseKeepsMemory bool `json:"pause_keeps_memory"`
}

const sandboxCols = `id,org_id,COALESCE(node,''),template,image,runtime,memory_mb,cpus,state,error,idle_timeout_s,on_idle,metadata,created_at,updated_at,last_active,
	COALESCE((SELECT pause_keeps_memory FROM nodes WHERE nodes.name=sandboxes.node),true)`

func scanSandbox(r pgx.CollectableRow) (SandboxRecord, error) {
	var sb SandboxRecord
	var meta []byte
	err := r.Scan(&sb.ID, &sb.OrgID, &sb.Node, &sb.Template, &sb.Image, &sb.Runtime, &sb.MemoryMB, &sb.CPUs,
		&sb.State, &sb.Error, &sb.IdleTimeout, &sb.OnIdle, &meta, &sb.CreatedAt, &sb.UpdatedAt, &sb.LastActive, &sb.PauseKeepsMemory)
	_ = json.Unmarshal(meta, &sb.Metadata)
	return sb, err
}

// Advisory lock keys (pg_advisory_lock namespace of this app).
const (
	lockMigrations = 4242
	lockReaper     = 4243
)

// TryLock takes a session-level advisory lock if nobody holds it. The lock
// lives as long as the returned release is not called (or the connection
// dies, which frees it for another control plane replica).
func (s *Store) TryLock(ctx context.Context, key int64) (release func(), ok bool, err error) {
	conn, err := s.db.Acquire(ctx)
	if err != nil {
		return nil, false, err
	}
	if err := conn.QueryRow(ctx, `SELECT pg_try_advisory_lock($1)`, key).Scan(&ok); err != nil || !ok {
		conn.Release()
		return nil, false, err
	}
	return func() {
		_, _ = conn.Exec(context.Background(), `SELECT pg_advisory_unlock($1)`, key)
		conn.Release()
	}, true, nil
}

// ErrQuota is returned when an org is at its sandbox limit.
var ErrQuota = errors.New("sandbox limit reached for this organization")

// ErrNodeFull is returned when the chosen node filled up before the insert.
var ErrNodeFull = errors.New("node is at capacity")

// InsertSandbox reserves a sandbox row in state "creating", enforcing the
// org's limit atomically.
func (s *Store) InsertSandbox(ctx context.Context, sb SandboxRecord) error {
	meta, _ := json.Marshal(nonNil(sb.Metadata))
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var max, live int
		if err := tx.QueryRow(ctx, `SELECT max_sandboxes FROM orgs WHERE id=$1 FOR UPDATE`, sb.OrgID).Scan(&max); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM sandboxes WHERE org_id=$1 AND deleted_at IS NULL AND state NOT IN ('failed','lost')`, sb.OrgID).Scan(&live); err != nil {
			return err
		}
		if live >= max {
			return ErrQuota
		}
		if sb.Node != "" {
			// Lock the node row so concurrent creates can't overfill it.
			var capacity, load int
			if err := tx.QueryRow(ctx, `SELECT capacity FROM nodes WHERE name=$1 FOR UPDATE`, sb.Node).Scan(&capacity); err != nil {
				return err
			}
			if err := tx.QueryRow(ctx, `SELECT count(*) FROM sandboxes WHERE node=$1 AND deleted_at IS NULL
				AND state IN ('creating','running','paused','hibernated')`, sb.Node).Scan(&load); err != nil {
				return err
			}
			if load >= capacity {
				return ErrNodeFull
			}
		}
		_, err := tx.Exec(ctx, `INSERT INTO sandboxes(id,org_id,node,template,image,runtime,memory_mb,cpus,state,idle_timeout_s,on_idle,metadata)
			VALUES ($1,$2,NULLIF($3,''),$4,$5,$6,$7,$8,'creating',$9,$10,$11)`,
			sb.ID, sb.OrgID, sb.Node, sb.Template, sb.Image, sb.Runtime, sb.MemoryMB, sb.CPUs, sb.IdleTimeout, sb.OnIdle, meta)
		return err
	})
}

// GetSandbox returns a live sandbox; orgID "" means any org.
func (s *Store) GetSandbox(ctx context.Context, orgID, id string) (SandboxRecord, error) {
	rows, err := s.db.Query(ctx, `SELECT `+sandboxCols+` FROM sandboxes WHERE id=$1 AND ($2='' OR org_id=$2) AND deleted_at IS NULL`, id, orgID)
	if err != nil {
		return SandboxRecord{}, err
	}
	sb, err := pgx.CollectExactlyOneRow(rows, scanSandbox)
	if errors.Is(err, pgx.ErrNoRows) {
		return sb, ErrNotFound
	}
	return sb, err
}

// ListSandboxes returns live sandboxes; orgID "" means all; node filters by node.
func (s *Store) ListSandboxes(ctx context.Context, orgID, node string) ([]SandboxRecord, error) {
	rows, err := s.db.Query(ctx, `SELECT `+sandboxCols+` FROM sandboxes
		WHERE deleted_at IS NULL AND ($1='' OR org_id=$1) AND ($2='' OR node=$2) ORDER BY created_at DESC`, orgID, node)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scanSandbox)
}

// SetSandboxState updates the state (and node / error when non-empty).
func (s *Store) SetSandboxState(ctx context.Context, id, state, node, errMsg string) error {
	_, err := s.db.Exec(ctx, `UPDATE sandboxes SET state=$2, node=COALESCE(NULLIF($3,''),node), error=$4, updated_at=now() WHERE id=$1`,
		id, state, node, errMsg)
	return err
}

func (s *Store) MarkDeleted(ctx context.Context, id, state string) error {
	_, err := s.db.Exec(ctx, `UPDATE sandboxes SET state=$2, deleted_at=now(), updated_at=now() WHERE id=$1 AND deleted_at IS NULL`, id, state)
	return err
}

func (s *Store) SetLastActive(ctx context.Context, id string, t time.Time) error {
	_, err := s.db.Exec(ctx, `UPDATE sandboxes SET last_active=GREATEST(last_active,$2) WHERE id=$1`, id, t)
	return err
}

// ---- usage ----

// StartUsage opens a running period unless one is open.
func (s *Store) StartUsage(ctx context.Context, sb SandboxRecord) error {
	_, err := s.db.Exec(ctx, `INSERT INTO usage_periods(sandbox_id,org_id,cpus,memory_mb)
		SELECT $1,$2,$3,$4 WHERE NOT EXISTS (SELECT 1 FROM usage_periods WHERE sandbox_id=$1 AND ended_at IS NULL)`,
		sb.ID, sb.OrgID, sb.CPUs, sb.MemoryMB)
	return err
}

func (s *Store) StopUsage(ctx context.Context, sandboxID string) error {
	_, err := s.db.Exec(ctx, `UPDATE usage_periods SET ended_at=now() WHERE sandbox_id=$1 AND ended_at IS NULL`, sandboxID)
	return err
}

// Usage is an org's resource use in a time window.
type Usage struct {
	OrgID            string    `json:"org_id"`
	From             time.Time `json:"from"`
	To               time.Time `json:"to"`
	SandboxSeconds   float64   `json:"sandbox_seconds"`
	CPUSeconds       float64   `json:"cpu_seconds"`       // allocated vCPU × seconds
	MemoryGBSeconds  float64   `json:"memory_gb_seconds"` // allocated GB × seconds
	SandboxesCreated int       `json:"sandboxes_created"`
	BySandbox        []struct {
		SandboxID string  `json:"sandbox_id"`
		Seconds   float64 `json:"seconds"`
	} `json:"by_sandbox"`
}

func (s *Store) Usage(ctx context.Context, orgID string, from, to time.Time) (Usage, error) {
	u := Usage{OrgID: orgID, From: from, To: to}
	// Each period is clipped to [from, to]; open periods count until now.
	const clip = `GREATEST(0, EXTRACT(EPOCH FROM (LEAST(COALESCE(ended_at, now()), $3) - GREATEST(started_at, $2))))`
	err := s.db.QueryRow(ctx, `SELECT COALESCE(sum(`+clip+`),0), COALESCE(sum(`+clip+`*cpus),0), COALESCE(sum(`+clip+`*memory_mb/1024.0),0)
		FROM usage_periods WHERE org_id=$1 AND started_at < $3 AND COALESCE(ended_at, now()) > $2`, orgID, from, to).
		Scan(&u.SandboxSeconds, &u.CPUSeconds, &u.MemoryGBSeconds)
	if err != nil {
		return u, err
	}
	if err := s.db.QueryRow(ctx, `SELECT count(*) FROM sandboxes WHERE org_id=$1 AND created_at >= $2 AND created_at < $3`, orgID, from, to).
		Scan(&u.SandboxesCreated); err != nil {
		return u, err
	}
	rows, err := s.db.Query(ctx, `SELECT sandbox_id, sum(`+clip+`) FROM usage_periods
		WHERE org_id=$1 AND started_at < $3 AND COALESCE(ended_at, now()) > $2 GROUP BY sandbox_id ORDER BY 2 DESC LIMIT 100`, orgID, from, to)
	if err != nil {
		return u, err
	}
	defer rows.Close()
	for rows.Next() {
		var e struct {
			SandboxID string  `json:"sandbox_id"`
			Seconds   float64 `json:"seconds"`
		}
		if err := rows.Scan(&e.SandboxID, &e.Seconds); err != nil {
			return u, err
		}
		u.BySandbox = append(u.BySandbox, e)
	}
	return u, rows.Err()
}

// ---- audit ----

type AuditEvent struct {
	ID        int64          `json:"id"`
	At        time.Time      `json:"at"`
	OrgID     string         `json:"org_id,omitempty"`
	Actor     string         `json:"actor"`
	Action    string         `json:"action"`
	SandboxID string         `json:"sandbox_id,omitempty"`
	Detail    map[string]any `json:"detail,omitempty"`
}

func (s *Store) AddAudit(ctx context.Context, e AuditEvent) error {
	d, _ := json.Marshal(nonNilAny(e.Detail))
	at := e.At
	if at.IsZero() {
		at = time.Now()
	}
	_, err := s.db.Exec(ctx, `INSERT INTO audit_events(at,org_id,actor,action,sandbox_id,detail) VALUES ($1,NULLIF($2,''),$3,$4,NULLIF($5,''),$6)`,
		at, e.OrgID, e.Actor, e.Action, e.SandboxID, d)
	return err
}

// ListAudit returns the newest events of an org (all orgs if orgID is "").
func (s *Store) ListAudit(ctx context.Context, orgID, sandboxID string, beforeID int64, limit int) ([]AuditEvent, error) {
	if limit <= 0 || limit > 1000 {
		limit = 100
	}
	if beforeID <= 0 {
		beforeID = 1<<62 - 1
	}
	rows, err := s.db.Query(ctx, `SELECT id,at,COALESCE(org_id,''),actor,action,COALESCE(sandbox_id,''),detail FROM audit_events
		WHERE ($1='' OR org_id=$1) AND ($2='' OR sandbox_id=$2) AND id < $3 ORDER BY id DESC LIMIT $4`, orgID, sandboxID, beforeID, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (AuditEvent, error) {
		var e AuditEvent
		var d []byte
		err := r.Scan(&e.ID, &e.At, &e.OrgID, &e.Actor, &e.Action, &e.SandboxID, &d)
		_ = json.Unmarshal(d, &e.Detail)
		return e, err
	})
}

func nonNil(m map[string]string) map[string]string {
	if m == nil {
		return map[string]string{}
	}
	return m
}

func nonNilAny(m map[string]any) map[string]any {
	if m == nil {
		return map[string]any{}
	}
	return m
}

func isUniqueViolation(err error) bool {
	return err != nil && strings.Contains(err.Error(), "SQLSTATE 23505")
}

// NodeLoad counts sandboxes holding resources on each node.
// CountByState counts live sandboxes per state.
func (s *Store) CountByState(ctx context.Context) (map[string]int, error) {
	rows, err := s.db.Query(ctx, `SELECT state, count(*) FROM sandboxes WHERE deleted_at IS NULL GROUP BY state`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]int{}
	for rows.Next() {
		var st string
		var n int
		if err := rows.Scan(&st, &n); err != nil {
			return nil, err
		}
		out[st] = n
	}
	return out, rows.Err()
}

func (s *Store) NodeLoad(ctx context.Context) (map[string]int, error) {
	rows, err := s.db.Query(ctx, `SELECT node, count(*) FROM sandboxes
		WHERE deleted_at IS NULL AND node IS NOT NULL AND state IN ('creating','running','paused','hibernated') GROUP BY node`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]int{}
	for rows.Next() {
		var n string
		var c int
		if err := rows.Scan(&n, &c); err != nil {
			return nil, err
		}
		out[n] = c
	}
	return out, rows.Err()
}

// SetSandboxCreated records what the node actually started.
func (s *Store) SetSandboxCreated(ctx context.Context, id, image, runtime string) error {
	_, err := s.db.Exec(ctx, `UPDATE sandboxes SET state='running', image=$2, runtime=$3, error='', updated_at=now(), last_active=now() WHERE id=$1`, id, image, runtime)
	return err
}

// WasDeleted reports whether id is a sandbox the control plane deleted.
func (s *Store) WasDeleted(ctx context.Context, id string) (bool, error) {
	var deleted bool
	err := s.db.QueryRow(ctx, `SELECT deleted_at IS NOT NULL FROM sandboxes WHERE id=$1`, id).Scan(&deleted)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return deleted, err
}
