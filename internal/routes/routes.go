// Package routes is the Redis contract between the control plane (writer)
// and the gateway (reader):
//
//	sbx:route:{id}   JSON Route          where a sandbox lives
//	sbx:active:{id}  unix seconds        last traffic seen by a gateway
//	sbx:audit        stream              sandbox API calls seen by gateways
package routes

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"time"

	"github.com/redis/go-redis/v9"
)

// Route tells the gateway how to reach a sandbox.
type Route struct {
	SandboxID string `json:"sandbox_id"`
	OrgID     string `json:"org_id"`
	NodeURL   string `json:"node_url"`
	State     string `json:"state"` // running | paused | stopped | creating
}

const AuditStream = "sbx:audit"

func routeKey(id string) string  { return "sbx:route:" + id }
func activeKey(id string) string { return "sbx:active:" + id }

// ErrNoRoute means the sandbox is unknown (or deleted).
var ErrNoRoute = errors.New("no route for sandbox")

// Store wraps a Redis client.
type Store struct{ R *redis.Client }

func New(url string) (*Store, error) {
	opt, err := redis.ParseURL(url)
	if err != nil {
		return nil, err
	}
	return &Store{R: redis.NewClient(opt)}, nil
}

func (s *Store) Ping(ctx context.Context) error { return s.R.Ping(ctx).Err() }

func (s *Store) Put(ctx context.Context, r Route) error {
	b, _ := json.Marshal(r)
	return s.R.Set(ctx, routeKey(r.SandboxID), b, 0).Err()
}

func (s *Store) Get(ctx context.Context, id string) (Route, error) {
	var r Route
	b, err := s.R.Get(ctx, routeKey(id)).Bytes()
	if errors.Is(err, redis.Nil) {
		return r, ErrNoRoute
	}
	if err != nil {
		return r, err
	}
	err = json.Unmarshal(b, &r)
	return r, err
}

func (s *Store) Delete(ctx context.Context, id string) error {
	return s.R.Del(ctx, routeKey(id), activeKey(id)).Err()
}

// Touch records traffic for a sandbox.
func (s *Store) Touch(ctx context.Context, id string) error {
	return s.R.Set(ctx, activeKey(id), time.Now().Unix(), 7*24*time.Hour).Err()
}

// LastActive returns the last traffic time (zero if none).
func (s *Store) LastActive(ctx context.Context, id string) (time.Time, error) {
	v, err := s.R.Get(ctx, activeKey(id)).Result()
	if errors.Is(err, redis.Nil) {
		return time.Time{}, nil
	}
	if err != nil {
		return time.Time{}, err
	}
	n, _ := strconv.ParseInt(v, 10, 64)
	return time.Unix(n, 0), nil
}

// AuditEvent is a sandbox API call recorded by a gateway.
type AuditEvent struct {
	SandboxID string `json:"sandbox_id"`
	OrgID     string `json:"org_id"`
	Method    string `json:"method"`
	Path      string `json:"path"`
	Status    int    `json:"status"`
	RemoteIP  string `json:"remote_ip"`
	At        int64  `json:"at"`
	// Set by other writers (the egress proxy); empty means a gateway API call.
	Action string `json:"action,omitempty"`
	Actor  string `json:"actor,omitempty"`
	Host   string `json:"host,omitempty"`
	Detail string `json:"detail,omitempty"`
}

// Audit appends an event to the audit stream (capped).
func (s *Store) Audit(ctx context.Context, e AuditEvent) error {
	b, _ := json.Marshal(e)
	return s.R.XAdd(ctx, &redis.XAddArgs{Stream: AuditStream, MaxLen: 100000, Approx: true, Values: map[string]any{"e": b}}).Err()
}
