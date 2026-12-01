package market

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"

	"arket/server/internal/wire"
)

// This is an opaque, operation-sized use of the existing command store. It is
// not a wallet backup service: neither the server nor its receipt decrypts data
// or establishes that an Ark effect completed.
const MaxCoordinatorRecoveryBytes = 256 << 10

var RecoveryActions = []string{"draft", "match", "pair_bond", "publish", "funding", "lock", "payout", "release", "withdraw", "cancel_early", "return_cancelled", "cancel", "refund", "prepared", "accept_ruling", "standing", "bitcoin"}

func RecoveryBytes(r wire.CoordinatorRecovery) []byte {
	b, _ := json.Marshal([]string{"arket.market-recovery.v1", string(r.Network), r.Coordinator,
		r.Authority, r.Account, r.Actor, r.TradeId, r.Generation, r.OperationId, r.Phase,
		r.RequestDigest, r.Recipient, r.Digest})
	return b
}

func RecoveryID(r wire.CoordinatorRecovery) string {
	b, _ := json.Marshal([]string{r.Authority, r.TradeId, r.Generation, r.OperationId, r.Phase})
	h := sha256.Sum256(b)
	return "recovery:" + hex.EncodeToString(h[:])
}

func RecoveryDigest(r wire.CoordinatorRecovery) string {
	h := sha256.Sum256(RecoveryBytes(r))
	return hex.EncodeToString(h[:])
}

func ValidateRecovery(r wire.CoordinatorRecovery, authority string) error {
	if r.Network != Network || r.Coordinator != Coordinator || r.Authority != authority ||
		!ValidKey(r.Account) || !ValidKey(r.Actor) || !ValidKey(r.Recipient) ||
		!ValidID(r.TradeId) || !ValidID(r.Generation) ||
		(!ValidID(r.OperationId) && !ValidKey(r.OperationId)) || len(r.Phase) == 0 || len(r.Phase) > 32 ||
		!ValidKey(r.RequestDigest) || !ValidKey(r.Digest) || len(r.Payload) == 0 || len(r.Payload) > MaxCoordinatorRecoveryBytes {
		return errors.New("invalid recovery binding or size")
	}
	h := sha256.Sum256([]byte(r.Payload))
	if hex.EncodeToString(h[:]) != r.Digest || !json.Valid([]byte(r.Payload)) ||
		!Verify(r.Account, r.Signature, RecoveryBytes(r)) || !Verify(r.Actor, r.ActorSignature, RecoveryBytes(r)) {
		return errors.New("invalid recovery digest or authorization")
	}
	return nil
}

func (a *Authority) RecoveryReceipt(ctx context.Context, r wire.CoordinatorRecovery) (wire.StoredCoordinatorRecovery, error) {
	h := sha256.Sum256(RecoveryBytes(r))
	signature, err := a.Identity.SignMessage(ctx, h[:])
	return wire.StoredCoordinatorRecovery{Recovery: r, Signature: signature}, err
}
