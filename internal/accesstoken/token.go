// Package accesstoken issues and verifies short-lived sandbox access tokens.
//
// The control plane signs them; the gateway verifies them without a
// database. A token grants access to one sandbox's API, VNC, IDE and
// previews until it expires. The real sandboxd token never leaves the node.
//
// Format: "sbx1." + base64url(JSON claims) + "." + base64url(HMAC-SHA256).
package accesstoken

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

const prefix = "sbx1."

// Claims are the token contents.
type Claims struct {
	SandboxID string `json:"sid"`
	OrgID     string `json:"org"`
	Expires   int64  `json:"exp"` // unix seconds
}

var (
	ErrMalformed = errors.New("malformed access token")
	ErrSignature = errors.New("invalid access token signature")
	ErrExpired   = errors.New("access token expired")
)

var b64 = base64.RawURLEncoding

// Sign creates a token for claims.
func Sign(key []byte, c Claims) string {
	body, _ := json.Marshal(c)
	payload := prefix + b64.EncodeToString(body)
	return payload + "." + b64.EncodeToString(mac(key, payload))
}

// Issue signs a token for sandbox id valid for ttl.
func Issue(key []byte, sandboxID, orgID string, ttl time.Duration) (string, time.Time) {
	exp := time.Now().Add(ttl).Truncate(time.Second)
	return Sign(key, Claims{SandboxID: sandboxID, OrgID: orgID, Expires: exp.Unix()}), exp
}

// Verify checks signature and expiry and returns the claims.
func Verify(key []byte, tok string) (Claims, error) {
	var c Claims
	if !strings.HasPrefix(tok, prefix) {
		return c, ErrMalformed
	}
	i := strings.LastIndexByte(tok, '.')
	if i <= len(prefix) {
		return c, ErrMalformed
	}
	payload, sig := tok[:i], tok[i+1:]
	got, err := b64.DecodeString(sig)
	if err != nil {
		return c, ErrMalformed
	}
	if !hmac.Equal(got, mac(key, payload)) {
		return c, ErrSignature
	}
	body, err := b64.DecodeString(strings.TrimPrefix(payload, prefix))
	if err != nil || json.Unmarshal(body, &c) != nil || c.SandboxID == "" {
		return c, ErrMalformed
	}
	if time.Now().Unix() >= c.Expires {
		return c, ErrExpired
	}
	return c, nil
}

func mac(key []byte, s string) []byte {
	h := hmac.New(sha256.New, key)
	h.Write([]byte(s))
	return h.Sum(nil)
}
