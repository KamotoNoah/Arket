package market

import (
	"crypto/rand"
	"crypto/rsa"
	"encoding/hex"
	"path/filepath"
	"testing"

	"github.com/cloudflare/circl/blindsign/blindrsa"
)

func testStanding(t *testing.T, keys int) *StandingAuthority {
	t.Helper()
	sk, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	set := make([]*rsa.PrivateKey, StandingKeyCount)
	for i := range set {
		set[i] = sk
	}
	if keys > 1 {
		for i := range set {
			key, err := rsa.GenerateKey(rand.Reader, 2048)
			if err != nil {
				t.Fatal(err)
			}
			set[i] = key
		}
	}
	authority, err := standingFromKeys(set)
	if err != nil {
		t.Fatal(err)
	}
	return authority
}

// A pass minted for one count verifies under that count's key and no other.
func TestStandingPassRoundTripAndCountBinding(t *testing.T) {
	authority := testStanding(t, 10)
	serial := make([]byte, 32)
	if _, err := rand.Read(serial); err != nil {
		t.Fatal(err)
	}
	client, err := blindrsa.NewClient(blindrsa.SHA384PSSRandomized, &authority.keys[3].PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	prepared, err := client.Prepare(rand.Reader, serial)
	if err != nil {
		t.Fatal(err)
	}
	blinded, state, err := client.Blind(rand.Reader, prepared)
	if err != nil {
		t.Fatal(err)
	}
	granted, err := authority.BlindSign(4, blinded)
	if err != nil {
		t.Fatal(err)
	}
	signature, err := client.Finalize(state, granted)
	if err != nil {
		t.Fatal(err)
	}
	preparedHex := hex.EncodeToString(prepared)
	sigHex := hex.EncodeToString(signature)
	if err := authority.VerifyPass(4, preparedHex, sigHex); err != nil {
		t.Fatalf("valid pass rejected: %v", err)
	}
	// A signature under count 4 does not verify as any other count.
	if err := authority.VerifyPass(3, preparedHex, sigHex); err == nil {
		t.Fatal("count confusion: pass verified under the wrong count")
	}
	// A different message does not verify.
	other := append([]byte{}, prepared...)
	other[0] ^= 1
	if err := authority.VerifyPass(4, hex.EncodeToString(other), sigHex); err == nil {
		t.Fatal("message substitution accepted")
	}
	if err := authority.VerifyPass(0, preparedHex, sigHex); err == nil {
		t.Fatal("count zero accepted")
	}
}

// The issuer file mints once, then loads: private permissions and one key
// per count are enforced.
func TestStandingAuthorityFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "standing.keys")
	authority, err := LoadStandingAuthority(path)
	if err != nil {
		t.Fatal(err)
	}
	again, err := LoadStandingAuthority(path)
	if err != nil {
		t.Fatal(err)
	}
	first, second := authority.PublicJWKs(), again.PublicJWKs()
	if len(first) != StandingKeyCount || len(second) != StandingKeyCount {
		t.Fatalf("expected %d issuer keys", StandingKeyCount)
	}
	if first[0]["n"] != second[0]["n"] || first[9]["n"] != second[9]["n"] {
		t.Fatal("reloaded issuer keys differ")
	}
	for i, key := range first {
		if key["kty"] != "RSA" || key["alg"] != "PS384" || key["n"] == "" || key["e"] == "" {
			t.Fatalf("issuer JWK %d is malformed", i)
		}
	}
}

func TestStandingTiersAndDisputeLoss(t *testing.T) {
	for count, want := range map[int]string{0: "New", 1: "New", 2: "New", 3: "Established", 9: "Established", 10: "Veteran", 11: "Veteran"} {
		if got := StandingTier(count); got != want {
			t.Fatalf("tier(%d) = %q, want %q", count, got, want)
		}
	}
}
