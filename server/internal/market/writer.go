package market

import (
	"arket/server/internal/wire"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
)

func WriterBytes(c wire.WriterCommand) []byte {
	trade, generation, actor := "", "", ""
	if c.Scope != nil {
		trade, generation, actor = c.Scope.TradeId, c.Scope.Generation, c.Scope.Actor
	}
	b, _ := json.Marshal([]string{"arket.writer.v2", string(c.Network), c.Coordinator, c.Key, c.Device, c.CommandId, string(c.Action), c.ExpectedFence, c.OperationId, string(c.Phase), c.Digest, trade, generation, actor})
	return b
}

// SQL lease identity is scoped; the signing account remains the root public key
// used to authenticate its encrypted archive. Unrelated trades share no lease.
func WriterKey(c wire.WriterCommand) string {
	if c.Scope == nil {
		return c.Key
	}
	return TradeWriterKey(c.Key, c.Scope.TradeId, c.Scope.Generation)
}

func TradeWriterKey(account, trade, generation string) string {
	b, _ := json.Marshal([]string{"arket.trade-authority.v1", account, trade, generation})
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}
func WriterDigest(c wire.WriterCommand) string {
	h := sha256.Sum256(WriterBytes(c))
	return hex.EncodeToString(h[:])
}
func ValidateWriter(c wire.WriterCommand) error {
	if c.Network != Network || c.Coordinator != Coordinator || !ValidKey(c.Key) || !ValidKey(c.Device) || !ValidID(c.CommandId) {
		return errors.New("invalid writer domain or identity")
	}
	if c.Scope != nil && (!ValidID(c.Scope.TradeId) || !ValidID(c.Scope.Generation) || !ValidKey(c.Scope.Actor) || c.Action == "archive") {
		return errors.New("invalid trade authority scope")
	}
	if _, err := Decimal(c.ExpectedFence); err != nil {
		return errors.New("invalid writer fence")
	}
	switch c.Action {
	case "archive":
		if c.Phase != "" || c.Digest != "" || c.OperationId != "" && !ValidKey(c.OperationId) {
			return errors.New("invalid recovery archive cursor")
		}
	case "status", "claim", "release":
		if c.OperationId != "" || c.Phase != "" || c.Digest != "" {
			return errors.New("unexpected writer operation")
		}
	case "authorize", "dispatch", "receipt", "reconcile", "resume", "cancel":
		phase := string(c.Phase)
		if !ValidKey(c.OperationId) || !ValidKey(c.Digest) || (phase != "submit" && phase != "finalize" && phase != "confirm" && phase != "nonces" && phase != "signatures" && phase != "abort") {
			return errors.New("invalid writer operation")
		}
		if c.Scope != nil && phase != "submit" && phase != "finalize" {
			return errors.New("scoped execution supports only Ark submission and finalization")
		}
		if (c.Action == "reconcile" || c.Action == "resume" || c.Action == "cancel") && c.Phase != "submit" {
			return errors.New("recovery must bind the exact submission")
		}
	default:
		return errors.New("invalid writer action")
	}
	return nil
}
