package market

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"

	"arket/server/internal/wire"
	btcwire "github.com/btcsuite/btcd/wire"
)

// A cancellation retains the original inputs, signed returns and any separate
// publication-bond claim. Each leg records its own settlement evidence.
type EarlyCancellation struct {
	Penalty      *MakerPenalty           `json:"penalty,omitempty"`
	Consent      wire.SignedTradeCommand `json:"consent"`
	Returns      map[string]EarlyReturn  `json:"returns"`
	MakerTimeout bool                    `json:"makerTimeout,omitempty"`
}
type EarlyReturn struct {
	Batch       bool                    `json:"batch,omitempty"`
	Consent     wire.SignedTradeCommand `json:"consent"`
	Payout      Submission              `json:"payout"`
	Preparation *PayoutPreparation      `json:"preparation,omitempty"`
	Observed    string                  `json:"observed,omitempty"`
}

func LockOwner(t wire.Trade, role string) string {
	if t.MakerRole != "buyer" && t.MakerRole != "seller" {
		return ""
	}
	switch role {
	case "maker_bond":
		return string(t.MakerRole)
	case "taker_bond":
		if t.MakerRole == "seller" {
			return "buyer"
		}
		return "seller"
	default:
		return ""
	}
}

func CanCancelEarly(t wire.Trade, d TradeDetails, actor string) bool {
	role := Role(t, actor)
	return role != "" && t.State == "matched" && d.Taker != nil && d.Outcome == "" &&
		d.Payout == nil && d.Released == nil && d.EarlyCancellation == nil &&
		d.PaymentReadyAt == 0 && d.Deadline == 0 && d.TimingProof == nil && len(d.Funding) == 0 &&
		escrowPair(d.Locks)
}

func CanCloseMakerTimeout(t wire.Trade, d TradeDetails, actor string, now int64) bool {
	return !d.MakerBondPaired && t.Taker != nil && actor == *t.Taker && d.DirectFunding != nil && d.TakerConsent != nil &&
		d.FundingDeadline > 0 && now >= d.FundingDeadline && d.FundingDeadline == d.MatchedAt+d.DirectFunding.FundingWindow &&
		CanCancelEarly(t, d, actor) && VerifyMatch(t.Id, d, d.Arbiter) == nil
}

// A transient execution view, not a second stored trade. Canonical details keep
// every original lock and both exact receipts until independently observed.
func EarlyReturnPlan(t wire.Trade, d TradeDetails, actor string) (TradeDetails, error) {
	role := Role(t, actor)
	if d.Outcome != "early_refund" || d.EarlyCancellation == nil || role == "" {
		return d, errors.New("early cancellation is missing")
	}
	if d.EarlyCancellation.MakerTimeout && actor == t.Maker {
		return d, errors.New("maker bond is reserved for the timeout claim")
	}
	d.Executor = role
	d.Locks = slices.DeleteFunc(slices.Clone(d.Locks), func(l Lock) bool { return LockOwner(t, l.Role) != role })
	d.Payout, d.Released, d.Preparation = nil, nil, nil
	if r, ok := d.EarlyCancellation.Returns[actor]; ok {
		d.Released, d.ReleaseConsent = &r.Payout, &r.Consent
		if r.Batch {
			d.Released = nil
		}
		d.Preparation = r.Preparation
	}
	if len(d.Locks) != 1 {
		return d, errors.New("this trader has no locked contribution to return")
	}
	return d, nil
}

func earlyReturnOutputs(t wire.Trade, d TradeDetails) ([]*btcwire.TxOut, error) {
	if d.EarlyCancellation == nil || d.Taker == nil || !slices.Contains([]string{"buyer", "seller"}, d.Executor) || len(d.Locks) != 1 {
		return nil, errors.New("invalid early return")
	}
	l := d.Locks[0]
	pk, err := ContractScript(t, d, l.Role)
	if LockOwner(t, l.Role) != d.Executor || !ValidKey(l.Txid) || l.Value <= 0 || l.Value != LockValue(t, d, l.Role) || err != nil || hex.EncodeToString(pk) != l.Script {
		return nil, errors.New("early return contribution differs")
	}
	amounts := map[string]int64{d.Executor: l.Value}
	if !d.EarlyCancellation.MakerTimeout && Role(t, d.EarlyCancellation.Consent.Command.Actor) == d.Executor {
		bond := Bond(t, l.Role)
		e := economics(t.Economics)
		if d.Executor == string(t.MakerRole) {
			bond = makerPenalty(t)
		} else {
			bond = ceilBps(bond, e.SlashBps)
		}
		if bond < minimumSplit(e) {
			return nil, errors.New("invalid deposit penalty")
		}
		amounts[d.Executor] -= bond
		peer := "buyer"
		if d.Executor == "buyer" {
			peer = "seller"
		}
		amounts["coordinator"] = bond * e.SlashPlatformBps / 10000
		amounts[peer] = bond - amounts["coordinator"]
	}
	out := []*btcwire.TxOut{}
	for _, owner := range []string{"buyer", "seller", "coordinator"} {
		if amounts[owner] == 0 {
			continue
		}
		if amounts[owner] < dust {
			return nil, errors.New("early return below 330 sats")
		}
		address := d.FeeAddress
		if owner != "coordinator" {
			address = Person(t, d, owner).Address
		}
		pk, err := AddressScript(address, d.Operator)
		if err != nil {
			return nil, err
		}
		out = append(out, btcwire.NewTxOut(amounts[owner], pk))
	}
	return out, nil
}

func EarlyReturnApproved(t wire.Trade, d TradeDetails, s Submission) error {
	if d.EarlyCancellation == nil || d.ReleaseConsent == nil || d.PaymentReadyAt != 0 || d.TimingProof != nil || !slices.Contains([]string{"refunding", "refunded"}, string(t.State)) {
		return errors.New("early return is not authorized")
	}
	var original []Lock
	for i, signed := range []wire.SignedTradeCommand{d.EarlyCancellation.Consent, *d.ReleaseConsent} {
		c := signed.Command
		var p TradePayload
		if !ValidateTradeCommand(c) || !Verify(c.Actor, signed.Signature, TradeCommandBytes(c)) || c.TradeId != t.Id || Role(t, c.Actor) == "" || json.Unmarshal([]byte(c.Payload), &p) != nil || p.Generation != d.Generation || p.Payout == nil || p.MakerTimeout != (c.Action == "cancel_early" && d.EarlyCancellation.MakerTimeout) {
			return errors.New("invalid early cancellation consent")
		}
		if i == 0 {
			if c.Action != "cancel_early" || p.PreviousState != "matched" || !validEscrows(t, d, p.Locks) {
				return errors.New("cancellation was not before payment readiness")
			}
			original = p.Locks

			expected := slices.DeleteFunc(slices.Clone(original), func(l Lock) bool { return LockOwner(t, l.Role) != d.Executor })
			if !slices.Equal(expected, d.Locks) {
				return errors.New("early return changes the originally signed contributions")
			}
			continue
		}
		if !slices.Equal(p.Locks, original) || Role(t, c.Actor) != d.Executor || c.Actor == d.EarlyCancellation.Consent.Command.Actor && c.Action != "cancel_early" || c.Actor != d.EarlyCancellation.Consent.Command.Actor && c.Action != "return_cancelled" {
			return errors.New("wrong early return signer")
		}
		if len(p.Payout.CheckpointTxs) != len(s.CheckpointTxs) {
			return errors.New("early return checkpoints differ")
		}
		left := append([]string{p.Payout.SignedArkTx, p.Payout.PendingProof}, p.Payout.CheckpointTxs...)
		right := append([]string{s.SignedArkTx, s.PendingProof}, s.CheckpointTxs...)
		for j, encoded := range left {
			a, e := ParsePSBT(encoded)
			b, f := ParsePSBT(right[j])
			if e != nil || f != nil || a.UnsignedTx.TxHash() != b.UnsignedTx.TxHash() {
				return errors.New("early return differs from exact consent")
			}
		}
	}
	return nil
}

func (a *Authority) ReturnEarly(ctx context.Context, t wire.Trade, d TradeDetails, s Submission) (Submission, error) {
	if d.Arbiter != a.PublicKey {
		return s, errors.New("wrong early return authority")
	}
	if err := EarlyReturnApproved(t, d, s); err != nil {
		return s, err
	}
	var required []string
	if d.EarlyCancellation.MakerTimeout && d.ReleaseConsent.Command.Actor == d.EarlyCancellation.Consent.Command.Actor {
		required = []string{Person(t, d, d.Executor).Key}
	}
	if err := ValidatePayout(t, d, s, a.CheckpointScript, required...); err != nil {
		return s, err
	}
	return a.signPayout(ctx, s)
}

// ObserveEarlyReturn records one independently verified leg. The other
// contributor may still be offline when this trader's participation ends.
func ObserveEarlyReturn(t *wire.Trade, d *TradeDetails, actor, operation string) {
	c := d.EarlyCancellation
	leg := c.Returns[actor]
	leg.Observed = operation
	c.Returns[actor] = leg
	if c.Penalty == nil || !c.Penalty.Observed {
		for _, lock := range d.Locks {
			owner := Person(*t, *d, LockOwner(*t, lock.Role)).Actor
			if c.Returns[owner].Observed == "" {
				return
			}
		}
	}
	t.State = "refunded"
}
