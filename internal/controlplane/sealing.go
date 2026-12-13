package controlplane

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

// Credentials are sealed with AES-256-GCM under a key-encryption key (KEK)
// that is separate from the token signing key. A ciphertext names its key:
//
//	"c1." + key id + "." + nonce + sealed bytes
//
// so keys can be rotated: put the new key first in CREDENTIALS_KEYS and keep
// the old ones after it; credentials move to the new key the next time an
// egress proxy reads them. Ciphertexts without the prefix come from before
// key ids existed and open with a key derived from the signing key.

// CredentialKey is one entry of the KEK ring.
type CredentialKey struct {
	ID     string
	Secret []byte
}

const sealedPrefix = "c1."

var keyID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)

// ParseCredentialKeys reads "id:secret,id:secret" (newest first).
func ParseCredentialKeys(spec string) ([]CredentialKey, error) {
	var out []CredentialKey
	for _, part := range strings.Split(spec, ",") {
		if part = strings.TrimSpace(part); part == "" {
			continue
		}
		id, secret, ok := strings.Cut(part, ":")
		if !ok || !keyID.MatchString(id) || len(secret) < 32 {
			return nil, fmt.Errorf("CREDENTIALS_KEYS: want id:secret with a secret of at least 32 bytes, got entry %q", id)
		}
		for _, k := range out {
			if k.ID == id {
				return nil, fmt.Errorf("CREDENTIALS_KEYS: key id %q appears twice", id)
			}
		}
		out = append(out, CredentialKey{ID: id, Secret: []byte(secret)})
	}
	return out, nil
}

func aeadFor(secret []byte) cipher.AEAD {
	k := sha256.Sum256(append([]byte("credentials:"), secret...))
	b, _ := aes.NewCipher(k[:])
	g, _ := cipher.NewGCM(b)
	return g
}

// keyring returns the configured keys, or one derived from the signing key
// when none are configured (development setups).
func (s *Service) keyring() []CredentialKey {
	if len(s.cfg.CredentialKeys) > 0 {
		return s.cfg.CredentialKeys
	}
	return []CredentialKey{{ID: "legacy", Secret: s.cfg.SigningKey}}
}

// ResealCredentials moves every credential sealed with an older key to the
// current one. It runs at start-up; the egress policy path also does it
// lazily. Returns how many were moved and how many could not be opened.
func (s *Service) ResealCredentials(ctx context.Context) (moved, broken int, err error) {
	creds, err := s.store.allSealedCredentials(ctx)
	if err != nil {
		return 0, 0, err
	}
	for _, c := range creds {
		h, stale, err := s.open(c.org, c.name, c.sealed)
		if err != nil {
			s.log.Warn("credential cannot be opened", "org", c.org, "name", c.name, "err", err)
			broken++
			continue
		}
		if !stale {
			continue
		}
		if err := s.store.ResealCredential(ctx, c.org, c.name, c.sealed, s.seal(c.org, c.name, h)); err != nil {
			return moved, broken, err
		}
		moved++
	}
	return moved, broken, nil
}

func (s *Service) seal(orgID, name string, headers map[string]string) []byte {
	plain, _ := json.Marshal(headers)
	k := s.keyring()[0]
	g := aeadFor(k.Secret)
	nonce := make([]byte, g.NonceSize())
	_, _ = rand.Read(nonce)
	out := []byte(sealedPrefix + k.ID + ".")
	out = append(out, nonce...)
	return g.Seal(out, nonce, plain, []byte(orgID+"/"+name))
}

// open decrypts a credential; stale reports that it was sealed with a key
// other than the current one.
func (s *Service) open(orgID, name string, sealed []byte) (headers map[string]string, stale bool, err error) {
	ring := s.keyring()
	var secret []byte
	kid := "legacy"
	body := sealed
	if bytes.HasPrefix(sealed, []byte(sealedPrefix)) {
		rest := sealed[len(sealedPrefix):]
		i := bytes.IndexByte(rest, '.')
		if i <= 0 {
			return nil, false, errors.New("credential: corrupt")
		}
		kid, body = string(rest[:i]), rest[i+1:]
		for _, k := range ring {
			if k.ID == kid {
				secret = k.Secret
			}
		}
		if secret == nil && kid == "legacy" {
			secret = s.cfg.SigningKey // sealed before CREDENTIALS_KEYS was set
		}
		if secret == nil {
			return nil, false, fmt.Errorf("credential: sealed with key %q, which is not in CREDENTIALS_KEYS", kid)
		}
	} else {
		secret = s.cfg.SigningKey // before key ids: derived from the signing key
	}
	g := aeadFor(secret)
	if len(body) < g.NonceSize() {
		return nil, false, errors.New("credential: corrupt")
	}
	plain, err := g.Open(nil, body[:g.NonceSize()], body[g.NonceSize():], []byte(orgID+"/"+name))
	if err != nil {
		return nil, false, fmt.Errorf("credential: cannot decrypt with key %q", kid)
	}
	stale = !bytes.HasPrefix(sealed, []byte(sealedPrefix+ring[0].ID+"."))
	return headers, stale, json.Unmarshal(plain, &headers)
}
