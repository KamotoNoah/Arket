package market

import (
	"bytes"
	"encoding/hex"
	"errors"
	"slices"

	"arket/server/internal/wire"
)

// The maker's replacement output is identical for a wallet completion and
// for recovery without a connected wallet. Indexing is checked separately.
func PairingLock(t wire.Trade, d TradeDetails) (Lock, error) {
	if t.State != "matched" || d.Outcome != "pairing" || d.MakerBondPaired || d.Released == nil ||
		len(d.Locks) != EscrowLockCount || d.Locks[0].Role != "maker_bond" || d.Locks[1].Role != "taker_bond" {
		return Lock{}, errors.New("bond pairing is not pending")
	}
	tx, err := ParsePSBT(d.Released.SignedArkTx)
	if err != nil {
		return Lock{}, err
	}
	d.MakerBondPaired = true
	pk, err := ContractScript(t, d, "maker_bond")
	outputs := tx.UnsignedTx.TxOut
	// Every pairing has an escrow output and an anchor. An offline fill
	// also has the program packet, and only a seller can have change.
	count := 2
	if d.OfflinePaired() {
		count++
		if t.MakerRole == "seller" {
			count++
		}
	} else if t.MakerRole == "seller" && len(outputs) == 3 {
		count++
	}
	if err != nil || len(outputs) != count || !bytes.Equal(outputs[0].PkScript, pk) || outputs[0].Value != LockValue(t, d, "maker_bond") {
		return Lock{}, errors.New("paired deposit differs")
	}
	return Lock{Role: "maker_bond", Txid: tx.UnsignedTx.TxID(), Value: outputs[0].Value, Script: hex.EncodeToString(pk)}, nil
}

func RecordPairing(d *TradeDetails, lock Lock) {
	d.Locks = slices.Clone(d.Locks)
	d.Locks[0] = lock
	d.MakerBondPaired = true
	d.Outcome = ""
	d.Released = nil
}

// A match or an automatic-funding preference alone is never authority to
// move funds. Recheck the maker's approval and the actual retained spend.
func (a *Authority) VerifySavedPairing(t wire.Trade, d TradeDetails, lock Lock) error {
	if d.PairingConsent == nil || d.Released == nil || len(d.Locks) != EscrowLockCount ||
		d.Arbiter != a.PublicKey || t.Taker == nil || d.Taker == nil ||
		d.Maker.Actor != t.Maker || d.Taker.Actor != *t.Taker || d.Bitcoin != nil || len(d.Funding) != 0 ||
		!d.ValidFundingTerms() || VerifyMatch(t.Id, d, a.PublicKey) != nil || d.FundingDeadline != d.MatchedAt+d.DirectFunding.FundingWindow {
		return errors.New("missing paired funding authorization")
	}
	if d.OfflinePaired() {
		return a.verifySavedOfflinePairing(t, d, lock)
	}
	c := d.PairingConsent.Command
	before, err := Decimal(c.ExpectedRevision)
	after, revisionErr := Decimal(t.Revision)
	if err != nil || revisionErr != nil || before+1 != after {
		return errors.New("stale paired funding authorization")
	}
	t.Revision = c.ExpectedRevision
	d.Locks = d.Locks[:1]
	if t.MakerRole == "seller" {
		_, err := a.verifySellerPairing(t, d, TradePayload{Payout: d.Released, SecurePrincipal: t.PrincipalSats, PairingConsent: d.PairingConsent}, true)
		return err
	}
	if t.MakerRole != "buyer" || !ValidateTradeCommand(c) || c.Actor != t.Maker || c.TradeId != t.Id || c.Action != "pair_bond" ||
		!Verify(c.Actor, d.PairingConsent.Signature, TradeCommandBytes(c)) {
		return errors.New("invalid buyer pairing consent")
	}
	p, err := DecodeTradePayload(c.Payload)
	if err != nil || p.Generation != d.Generation || !slices.Equal(p.Locks, d.Locks) || p.Payout == nil {
		return errors.New("buyer pairing terms differ")
	}
	approved, err := ParsePSBT(p.Payout.SignedArkTx)
	if err != nil || approved.UnsignedTx.TxID() != lock.Txid {
		return errors.New("buyer pairing transaction differs")
	}
	return ValidatePayout(t, d, *d.Released, a.CheckpointScript, d.Maker.Key, a.PublicKey)
}
