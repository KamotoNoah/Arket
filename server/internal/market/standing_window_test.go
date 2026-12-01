package market

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"fiatjaf.com/nostr"
	"fiatjaf.com/nostr/nip44"
)

func TestPrivateStandingProof(t *testing.T) {
	const trade = "00000000-0000-4000-a000-000000000001"
	actor := strings.Repeat("a", 64)
	recipient := nostr.Generate()
	sender := nostr.Generate()
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	key := hex.EncodeToString(pub)
	proof := StandingWindowProof{Key: key, Purpose: "join", Signature: hex.EncodeToString(ed25519.Sign(priv, StandingWindowBytes(key, "join", trade, actor, nil)))}
	shared, err := nip44.GenerateConversationKey(recipient.Public(), sender)
	if err != nil {
		t.Fatal(err)
	}
	body, err := json.Marshal(proof)
	if err != nil {
		t.Fatal(err)
	}
	box, err := nip44.Encrypt(string(body), shared)
	if err != nil {
		t.Fatal(err)
	}
	envelope := StandingWindowEnvelope{sender.Public().Hex(), box}
	if vector := os.Getenv("ARKET_STANDING_PROOF_VECTOR"); vector != "" {
		// The browser's actual sealer can supply a fresh interoperability vector.
		if err := json.Unmarshal([]byte(vector), &envelope); err != nil {
			t.Fatal(err)
		}
		recipient = nostr.SecretKey{31: 1}
		key = "8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c"
	}
	got, err := OpenStandingWindowProof(envelope, recipient, trade, actor)
	if err != nil || got.Key != key || got.Purpose != "join" {
		t.Fatalf("private proof did not authenticate: %v", err)
	}
	wrongTrade := "00000000-0000-4000-a000-000000000002"
	if _, err := OpenStandingWindowProof(envelope, recipient, wrongTrade, actor); err == nil {
		t.Fatal("proof was accepted on a different trade")
	}
	if _, err := OpenStandingWindowProof(envelope, recipient, trade, strings.Repeat("b", 64)); err == nil {
		t.Fatal("proof was accepted for a different persona")
	}
	if _, err := OpenStandingWindowProof(envelope, nostr.Generate(), trade, actor); err == nil {
		t.Fatal("a different recipient decrypted the proof")
	}
}
