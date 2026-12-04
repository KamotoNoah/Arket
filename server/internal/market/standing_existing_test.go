package market

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestExistingStandingIssuerRequiresProvisioning(t *testing.T) {
	path := filepath.Join(t.TempDir(), "standing")
	if _, err := LoadExistingStandingAuthority(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected missing issuer, got %v", err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected issuer file: %v", err)
	}
}
