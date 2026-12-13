package controlplane

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

// API key authentication runs on every request, so it must not write to
// the database each time: a hot key would serialize on its row lock and
// churn WAL. Lookups are cached for keyCacheTTL and last_used_at is
// written at most once per keyTouchEvery per key, in the background.
//
// A revoked key stops working at once on the replica that revoked it and
// within keyCacheTTL on the others.
const (
	keyCacheTTL   = 10 * time.Second
	keyTouchEvery = time.Minute
)

type keyCache struct {
	mu      sync.Mutex
	byHash  map[string]cachedKey
	touched map[string]time.Time // key id -> last last_used_at write
	sweep   time.Time
}

type cachedKey struct {
	id, org string
	exp     time.Time
}

func (c *keyCache) get(hash string, now time.Time) (cachedKey, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	k, ok := c.byHash[hash]
	if !ok || now.After(k.exp) {
		return cachedKey{}, false
	}
	return k, true
}

func (c *keyCache) put(hash string, k cachedKey, now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.byHash == nil {
		c.byHash, c.touched = map[string]cachedKey{}, map[string]time.Time{}
	}
	c.byHash[hash] = k
	if now.Sub(c.sweep) > time.Minute { // keep the maps the size of the active keys
		for h, e := range c.byHash {
			if now.After(e.exp) {
				delete(c.byHash, h)
			}
		}
		for id, t := range c.touched {
			if now.Sub(t) >= keyTouchEvery {
				delete(c.touched, id)
			}
		}
		c.sweep = now
	}
}

// shouldTouch reports whether last_used_at is due for a write.
func (c *keyCache) shouldTouch(id string, now time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.touched == nil {
		c.byHash, c.touched = map[string]cachedKey{}, map[string]time.Time{}
	}
	if now.Sub(c.touched[id]) < keyTouchEvery {
		return false
	}
	c.touched[id] = now
	return true
}

func (c *keyCache) forget(id string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for h, e := range c.byHash {
		if e.id == id {
			delete(c.byHash, h)
		}
	}
}

// AuthAPIKey resolves a secret key to (key id, org id).
func (s *Store) AuthAPIKey(ctx context.Context, key string) (string, string, error) {
	h, now := hashKey(key), time.Now()
	k, ok := s.keys.get(string(h), now)
	if !ok {
		err := s.db.QueryRow(ctx, `SELECT id, org_id FROM api_keys WHERE hash=$1 AND revoked_at IS NULL`, h).Scan(&k.id, &k.org)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", "", ErrNotFound
		}
		if err != nil {
			return "", "", err
		}
		k.exp = now.Add(keyCacheTTL)
		s.keys.put(string(h), k, now)
	}
	if s.keys.shouldTouch(k.id, now) {
		go func(id string) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_, _ = s.db.Exec(ctx, `UPDATE api_keys SET last_used_at=now() WHERE id=$1`, id)
		}(k.id)
	}
	return k.id, k.org, nil
}
