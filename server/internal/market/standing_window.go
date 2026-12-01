package market

import (
	"encoding/json"
	"errors"

	"fiatjaf.com/nostr"
	"fiatjaf.com/nostr/nip44"
)

// StandingWindowProof is private. A taker's signed consent is retained in
// trade details, so only the encrypted envelope may appear in that consent.
type StandingWindowProof struct {
	Key       string                `json:"key"`
	Purpose   string                `json:"purpose"`
	Signature string                `json:"signature"`
	Initial   *StandingPresentation `json:"initial,omitempty"`
	WriterKey string                `json:"-"`
}

type StandingWindowEnvelope struct {
	Sender string `json:"sender"`
	Box    string `json:"box"`
}

func StandingWindowBytes(key, purpose, trade, actor string, initial *StandingPresentation) []byte {
	var credential []any
	if initial != nil {
		credential = []any{initial.New, initial.Count, initial.Serial, initial.Signature}
	}
	b, _ := json.Marshal([]any{"arket.standing-window.v1", Network, Coordinator, key, purpose, trade, actor, credential})
	return b
}

// Authenticate both possession of the temporary standing key and the exact
// trade persona this proof admits. The surrounding command independently
// authenticates the trade persona and all escrow terms.
func OpenStandingWindowProof(envelope StandingWindowEnvelope, recipient nostr.SecretKey, trade, actor string) (StandingWindowProof, error) {
	invalid := errors.New("invalid private standing proof")
	var proof StandingWindowProof
	if !ValidKey(envelope.Sender) || !ValidKey(actor) || !ValidID(trade) || len(envelope.Box) == 0 || len(envelope.Box) > 4096 {
		return proof, invalid
	}
	sender, err := nostr.PubKeyFromHex(envelope.Sender)
	if err != nil {
		return proof, invalid
	}
	key, err := nip44.GenerateConversationKey(sender, recipient)
	if err != nil {
		return proof, invalid
	}
	cleartext, err := nip44.Decrypt(envelope.Box, key)
	if err != nil || json.Unmarshal([]byte(cleartext), &proof) != nil {
		return StandingWindowProof{}, invalid
	}
	switch proof.Purpose {
	case "open":
		if proof.Initial == nil || proof.Initial.Window != nil || (!proof.Initial.DeclaresNew() && !proof.Initial.PresentsPass()) {
			return StandingWindowProof{}, invalid
		}
	case "join", "close":
		if proof.Initial != nil {
			return StandingWindowProof{}, invalid
		}
	default:
		return StandingWindowProof{}, invalid
	}
	if !Verify(proof.Key, proof.Signature, StandingWindowBytes(proof.Key, proof.Purpose, trade, actor, proof.Initial)) {
		return StandingWindowProof{}, invalid
	}
	return proof, nil
}
