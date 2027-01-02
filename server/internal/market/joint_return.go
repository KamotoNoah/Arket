package market

import (
	"context"
	"errors"
	"slices"

	"arket/server/internal/wire"
	btcwire "github.com/btcsuite/btcd/wire"
)

// JointBond derives the paired maker output from the signed taker lock.
// The two outputs have the same escrow script but distinct indexes.
func JointBond(t wire.Trade, contribution Lock) (Lock, error) {
	value := LockValue(t, TradeDetails{MakerBondPaired: true}, "maker_bond")
	if t.MakerRole != "buyer" && t.MakerRole != "seller" || value <= 0 || !ValidKey(contribution.Txid) || contribution.Role != "taker_bond" ||
		contribution.Vout != 1 || contribution.Value != LockValue(t, TradeDetails{}, "taker_bond") || contribution.Signer != "" || contribution.Script == "" {
		return Lock{}, errors.New("invalid joint contribution")
	}
	return Lock{Role: "maker_bond", Txid: contribution.Txid, Value: value, Script: contribution.Script}, nil
}

// The neutral return is always required. Only a match that still waits for
// buyer approval can have a timeout and a paired buyer penalty.
func (a *Authority) validateJointReturns(t wire.Trade, d TradeDetails, signed wire.SignedTradeCommand, p TradePayload) error {
	if d.OfflinePairing == nil || !d.OfflinePairing.Joint || p.ReturnIfOutbid ||
		t.MakerRole == "buyer" && d.BuyerPermit == "" ||
		t.MakerRole == "seller" && (!d.DirectFunding.ReadyOnJoint || !hexSignature.MatchString(d.SalePermit)) {
		return errors.New("missing joint return authorizations")
	}
	if t.MakerRole == "seller" {
		policy, err := offlinePolicy(t, d)
		price, priceErr := Decimal(t.PrincipalSats)
		if err != nil || priceErr != nil || price > policy.limit {
			return errors.New("joint sale exceeds its approval")
		}
	}
	terms := p.Take.Joint
	if len(terms.Checkpoints) == 0 || len(terms.Checkpoints)+JointMakerInputs(t) > 100 || terms.Change < 0 || terms.Change > 21e14 || terms.Change != 0 && terms.Change < dust {
		return errors.New("invalid joint funding terms")
	}
	seen := make(map[string]bool)
	for _, id := range terms.Checkpoints {
		if !ValidKey(id) || seen[id] {
			return errors.New("invalid joint checkpoint")
		}
		seen[id] = true
	}
	bond, err := JointBond(t, d.Locks[0])
	if err != nil {
		return err
	}
	d.Locks = []Lock{bond, d.Locks[0]}
	d.MakerBondPaired, d.TakerConsent = true, &signed
	approval := *d.OfflinePairing
	approval.Operation = p.Operation
	d.OfflinePairing = &approval
	if d.DirectFunding.ReadyOnJoint {
		if signed.Command.ExpectedRevision != t.Revision {
			return errors.New("joint renewal differs from the listing revision")
		}
		if err := validateJointRenewal(t, d, p); err != nil {
			return err
		}
	} else if _, err := a.checkPairedPenalty(t, d); err != nil {
		return err
	}
	_, err = a.jointRefund(t, d, p, nil)
	return err
}

func jointReturnSubmission(p wire.TakeReturnPayout) Submission {
	return Submission{SignedArkTx: p.SignedArkTx, CheckpointTxs: p.CheckpointTxs, PendingProof: p.PendingProof}
}

// Only the pre-match candidate can use this authorization. Once a match
// is stamped, the ordinary cancellation, timeout and release paths apply.
func (a *Authority) jointRefund(t wire.Trade, d TradeDetails, p TradePayload, signed *Submission) (Submission, error) {
	var empty Submission
	if d.Arbiter != a.PublicKey || d.MatchedAt != 0 || d.MatchProof != nil || d.PaymentReadyAt != 0 || d.Released != nil || d.Payout != nil ||
		d.OfflinePairing == nil || !d.OfflinePairing.Joint || !d.MakerBondPaired || d.OfflinePairing.Operation != p.Operation ||
		p.Take == nil || p.Take.Joint == nil || !validEscrows(t, d, d.Locks) || !slices.Equal(d.Locks[1:], p.Locks) ||
		d.Locks[0].Txid != p.Operation || d.Locks[0].Vout != 0 || d.Locks[1].Txid != p.Operation || d.Locks[1].Vout != 1 ||
		string(p.Take.Role) != Role(t, d.Taker.Actor) {
		return empty, errors.New("joint refund requires the original unmatched escrow")
	}
	var outputs []*btcwire.TxOut
	for i, person := range []Participant{d.Maker, *d.Taker} {
		script, err := AddressScript(person.Address, d.Operator)
		if err != nil {
			return empty, err
		}
		outputs = append(outputs, btcwire.NewTxOut(d.Locks[i].Value, script))
	}
	required := []string{d.Taker.Key}
	refund := jointReturnSubmission(p.Take.Joint.Refund)
	if signed != nil {
		authorized, err := ParsePSBT(refund.SignedArkTx)
		if err != nil {
			return empty, err
		}
		tx, err := ParsePSBT(signed.SignedArkTx)
		if err != nil || tx.UnsignedTx.TxID() != authorized.UnsignedTx.TxID() {
			return empty, errors.New("joint refund differs from the approved return")
		}
		refund = *signed
		required = append(required, a.PublicKey)
	}
	d.Outcome = "early_refund"
	return refund, validatePayout(t, d, refund, a.CheckpointScript, outputs, string(p.Take.Role), required...)
}

func (a *Authority) savedJointRefund(t wire.Trade, d TradeDetails, signed *Submission) (Submission, error) {
	if d.TakerConsent == nil || !authorizedMakerBond(t, d) || d.Taker == nil || t.Taker == nil || d.Taker.Actor != *t.Taker ||
		!signedBondTerms(t, d, *d.TakerConsent, "match", *d.Taker, t.PrincipalSats, t.FiatMinor) {
		return Submission{}, errors.New("missing signed joint contribution")
	}
	p, err := DecodeTradePayload(d.TakerConsent.Command.Payload)
	if err != nil {
		return Submission{}, err
	}
	return a.jointRefund(t, d, p, signed)
}

func (a *Authority) SignJointRefund(ctx context.Context, t wire.Trade, d TradeDetails) (Submission, error) {
	refund, err := a.savedJointRefund(t, d, nil)
	if err != nil {
		return Submission{}, err
	}
	return a.signPayout(ctx, refund)
}

func (a *Authority) CheckJointRefund(t wire.Trade, d TradeDetails, signed Submission) error {
	_, err := a.savedJointRefund(t, d, &signed)
	return err
}
