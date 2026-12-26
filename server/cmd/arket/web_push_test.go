package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/pem"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWebPushConfigurationIsOptIn(t *testing.T) {
	t.Setenv("ARKET_WEB_PUSH_KEY_FILE", "")
	t.Setenv("ARKET_WEB_PUSH_CONTACT", "")
	if s, err := configuredWebPush(); err != nil || s != nil {
		t.Fatal("enabled by default")
	}
	t.Setenv("ARKET_WEB_PUSH_CONTACT", "mailto:push@example.org")
	if _, err := configuredWebPush(); err == nil {
		t.Fatal("accepted missing key")
	}
	path := filepath.Join(t.TempDir(), "vapid")
	t.Setenv("ARKET_WEB_PUSH_KEY_FILE", path)
	if err := os.WriteFile(path, []byte("invalid-secret"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := configuredWebPush(); err == nil || strings.Contains(err.Error(), "invalid-secret") {
		t.Fatal("accepted or leaked invalid key")
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), 0600); err != nil {
		t.Fatal(err)
	}
	if s, err := configuredWebPush(); err != nil || s == nil || s.PublicKey == "" {
		t.Fatal("invalid sender", err)
	}
	if err = os.Chmod(path, 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := configuredWebPush(); err == nil {
		t.Fatal("accepted insecure key permissions")
	}
}
