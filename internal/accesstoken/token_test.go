package accesstoken

import (
	"testing"
	"time"
)

func TestRoundTrip(t *testing.T) {
	key := []byte("k")
	tok, exp := Issue(key, "abc", "org1", time.Hour)
	c, err := Verify(key, tok)
	if err != nil || c.SandboxID != "abc" || c.OrgID != "org1" || c.Expires != exp.Unix() {
		t.Fatalf("%+v %v", c, err)
	}
	if _, err := Verify([]byte("other"), tok); err != ErrSignature {
		t.Fatalf("wrong key: %v", err)
	}
	if _, err := Verify(key, tok[:len(tok)-2]+"AA"); err == nil {
		t.Fatal("tampered signature accepted")
	}
	forged := Sign([]byte("other"), Claims{SandboxID: "abc", Expires: time.Now().Add(time.Hour).Unix()})
	if _, err := Verify(key, forged); err != ErrSignature {
		t.Fatalf("forged: %v", err)
	}
	old := Sign(key, Claims{SandboxID: "abc", Expires: time.Now().Add(-time.Second).Unix()})
	if _, err := Verify(key, old); err != ErrExpired {
		t.Fatalf("expired: %v", err)
	}
	for _, bad := range []string{"", "sbx1.", "sbx1.x.y", "nope"} {
		if _, err := Verify(key, bad); err == nil {
			t.Fatalf("%q accepted", bad)
		}
	}
}
