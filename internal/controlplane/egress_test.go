package controlplane

import (
	"bytes"
	"slices"
	"testing"
	"time"
)

func TestCovers(t *testing.T) {
	cases := []struct {
		allow []string
		h     string
		want  bool
	}{
		{[]string{"*"}, "*", true},
		{[]string{"*.github.com"}, "*", false},
		{[]string{"*.github.com"}, "api.github.com", true},
		{[]string{"*.github.com"}, "github.com", false},
		{[]string{"*.github.com"}, "*.api.github.com", true},
		{[]string{"*.github.com"}, "*.github.com", true},
		{[]string{"*.github.com"}, "*.xgithub.com", false},
		{[]string{"api.github.com"}, "*.api.github.com", false},
		{[]string{"pypi.org"}, "pypi.org", true},
		{[]string{"pypi.org"}, "evil.org", false},
	}
	for _, c := range cases {
		if got := covers(c.allow, c.h); got != c.want {
			t.Errorf("covers(%v, %q) = %v, want %v", c.allow, c.h, got, c.want)
		}
	}
}

func TestEffectiveAllowFollowsOrg(t *testing.T) {
	s := &Service{cfg: Config{DefaultEgressAllow: []string{"*"}}}
	sb := []string{"pypi.org", "*.github.com", "example.com"}
	if got := s.effectiveAllow(sb, nil); !slices.Equal(got, sb) {
		t.Fatalf("default * should keep the sandbox list: %v", got)
	}
	// The org tightened its list after the sandbox was created.
	if got := s.effectiveAllow(sb, []string{"pypi.org", "*.github.com"}); !slices.Equal(got, []string{"pypi.org", "*.github.com"}) {
		t.Fatalf("sandbox list not cut to the org's: %v", got)
	}
	if got := s.effectiveAllow(sb, []string{}); len(got) != 0 {
		t.Fatalf("org with no egress must leave the sandbox none: %v", got)
	}
	if got := s.effectiveAllow(nil, []string{"pypi.org"}); !slices.Equal(got, []string{"pypi.org"}) {
		t.Fatal(got)
	}
}

func TestSealingRotation(t *testing.T) {
	signing := bytes.Repeat([]byte("s"), 32)
	h := map[string]string{"Authorization": "Bearer x"}
	legacy := &Service{cfg: Config{SigningKey: signing}}
	old := legacy.seal("org", "gh", h)
	// What versions before key ids stored: nonce + sealed bytes, no prefix.
	g := aeadFor(signing)
	nonce := bytes.Repeat([]byte{7}, g.NonceSize())
	unprefixed := g.Seal(append([]byte{}, nonce...), nonce, []byte(`{"Authorization":"Bearer x"}`), []byte("org/gh"))

	k1 := CredentialKey{ID: "k1", Secret: bytes.Repeat([]byte("1"), 32)}
	k2 := CredentialKey{ID: "k2", Secret: bytes.Repeat([]byte("2"), 32)}
	s1 := &Service{cfg: Config{SigningKey: signing, CredentialKeys: []CredentialKey{k1}}}
	got, stale, err := s1.open("org", "gh", old)
	if err != nil || !stale || got["Authorization"] != "Bearer x" {
		t.Fatalf("legacy ciphertext: %v %v %v", got, stale, err)
	}
	if got, stale, err := s1.open("org", "gh", unprefixed); err != nil || !stale || got["Authorization"] != "Bearer x" {
		t.Fatalf("unprefixed ciphertext: %v %v %v", got, stale, err)
	}
	c1 := s1.seal("org", "gh", h)
	if !bytes.HasPrefix(c1, []byte("c1.k1.")) {
		t.Fatalf("no key id: %q", c1[:8])
	}
	if _, stale, err := s1.open("org", "gh", c1); err != nil || stale {
		t.Fatal(stale, err)
	}
	if _, _, err := s1.open("org", "other", c1); err == nil {
		t.Fatal("credential opened under another name")
	}
	// Rotate: k2 is current, k1 still readable, and the signing key no longer matters.
	s2 := &Service{cfg: Config{SigningKey: bytes.Repeat([]byte("n"), 32), CredentialKeys: []CredentialKey{k2, k1}}}
	if got, stale, err := s2.open("org", "gh", c1); err != nil || !stale || got["Authorization"] != "Bearer x" {
		t.Fatal(got, stale, err)
	}
	// k1 dropped: a clear error that names it.
	s3 := &Service{cfg: Config{CredentialKeys: []CredentialKey{k2}}}
	if _, _, err := s3.open("org", "gh", c1); err == nil {
		t.Fatal("opened with a dropped key")
	}
}

func TestParseCredentialKeys(t *testing.T) {
	ks, err := ParseCredentialKeys(" 2026b:" + string(bytes.Repeat([]byte("b"), 32)) + ",2026a:" + string(bytes.Repeat([]byte("a"), 40)))
	if err != nil || len(ks) != 2 || ks[0].ID != "2026b" {
		t.Fatal(ks, err)
	}
	for _, bad := range []string{"short:abc", "noid", "a.b:" + string(bytes.Repeat([]byte("x"), 32)), "a:" + string(bytes.Repeat([]byte("x"), 32)) + ",a:" + string(bytes.Repeat([]byte("y"), 32))} {
		if _, err := ParseCredentialKeys(bad); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
}

func TestKeyCache(t *testing.T) {
	var c keyCache
	t0 := time.Now()
	if _, ok := c.get("h", t0); ok {
		t.Fatal("empty cache hit")
	}
	c.put("h", cachedKey{id: "k1", org: "o", exp: t0.Add(keyCacheTTL)}, t0)
	if k, ok := c.get("h", t0.Add(time.Second)); !ok || k.org != "o" {
		t.Fatal("miss")
	}
	if _, ok := c.get("h", t0.Add(keyCacheTTL+time.Second)); ok {
		t.Fatal("expired entry served")
	}
	c.forget("k1")
	if _, ok := c.get("h", t0); ok {
		t.Fatal("revoked key still cached")
	}
	if !c.shouldTouch("k1", t0) || c.shouldTouch("k1", t0.Add(time.Second)) || !c.shouldTouch("k1", t0.Add(keyTouchEvery)) {
		t.Fatal("last_used_at throttling")
	}
}
