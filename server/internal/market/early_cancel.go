package market

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strconv"

	"arket/server/internal/wire"
	btcwire "github.com/btcsuite/btcd/wire"
)

// A cancellation retains the original inputs, signed returns and any separate
// publication-bond claim. Each leg records its own settlement evidence.
type EarlyCancellation struct {
	Penalty       *MakerPenalty           `json:"penalty,omitempty"`
	Consent       wire.SignedTradeCommand `json:"consent"`
	Returns       map[string]EarlyReturn  `json:"returns"`
	MakerTimeout  bool                    `json:"makerTimeout,omitempty"`
	SellerDefault bool                    `json:"sellerDefault,omitempty"`
}
type EarlyReturn struct {
	Batch       bool                    `json:"batch,omitempty"`
	Consent     wire.SignedTradeCommand `json:"consent"`
	Payout      Submission              `json:"payout"`
	Preparation *PayoutPreparation      `json:"preparation,omitempty"`
	Observed    string                  `json:"observed,omitempty"`
}

func LockOwner(t wire.Trade, role string) string {
	if role == "maker_bond" {
		return string(t.MakerRole)
	}
	if role == "taker_bond" && t.MakerRole == "seller" {
		return "buyer"
	}
	return "seller"
}

func CanCancelEarly(t wire.Trade, d TradeDetails, actor string) bool {
	role := Role(t, actor)
	return role != "" && t.State == "matched" && d.Taker != nil && d.Outcome == "" &&
		d.Payout == nil && d.Released == nil && d.EarlyCancellation == nil &&
		d.PaymentReadyAt == 0 && d.Deadline == 0 && d.TimingProof == nil && len(d.Funding) == 0 &&
		slices.ContainsFunc(d.Locks, func(l Lock) bool { return l.Role != "principal" && LockOwner(t, l.Role) == role })
}

// Post-match pairing applies to the signed funded-take terms for new offers.
func PostMatchPairing(d TradeDetails) bool {
	return d.DirectFunding != nil
}

func fundingClosureDue(t wire.Trade, d TradeDetails, actor string, now int64) bool {
	return d.DirectFunding != nil && d.TakerConsent != nil && d.FundingDeadline > 0 && now >= d.FundingDeadline &&
		d.FundingDeadline == d.MatchedAt+d.DirectFunding.FundingWindow && CanCancelEarly(t, d, actor) &&
		VerifyMatch(t.Id, d, d.Arbiter) == nil
}

func CanCloseMakerTimeout(t wire.Trade, d TradeDetails, actor string, now int64) bool {
	return !d.MakerBondPaired && t.Taker != nil && actor == *t.Taker && fundingClosureDue(t, d, actor, now)
}

// This route applies to the wallet-only seller-maker case. A retained
// admission keeps closure pending even after its original deadline.
func CanCloseSellerDefault(t wire.Trade, d TradeDetails, actor string, now int64) bool {
	return t.MakerRole == "seller" && Role(t, actor) == "buyer" && d.MakerBondPaired && len(d.Locks) == 2 &&
		slices.ContainsFunc(d.Locks, func(l Lock) bool { return l.Role == "maker_bond" }) &&
		slices.ContainsFunc(d.Locks, func(l Lock) bool { return l.Role == "taker_bond" }) && fundingClosureDue(t, d, actor, now)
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
	if d.EarlyCancellation.SellerDefault {
		if role != "buyer" || t.MakerRole != "seller" || !d.MakerBondPaired {
			return d, errors.New("seller default requires the paired buyer")
		}
	} else {
		d.Locks = slices.DeleteFunc(slices.Clone(d.Locks), func(l Lock) bool { return LockOwner(t, l.Role) != role })
	}
	d.Payout, d.Released, d.Preparation = nil, nil, nil
	if r, ok := d.EarlyCancellation.Returns[actor]; ok {
		d.Released, d.ReleaseConsent = &r.Payout, &r.Consent
		if r.Batch {
			d.Released = nil
		}
		d.Preparation = r.Preparation
	}
	if len(d.Locks) == 0 {
		return d, errors.New("this trader has no locked contribution to return")
	}
	return d, nil
}

func earlyReturnOutputs(t wire.Trade, d TradeDetails) ([]*btcwire.TxOut, error) {
	if d.EarlyCancellation == nil || d.Taker == nil || !slices.Contains([]string{"buyer", "seller"}, d.Executor) || len(d.Locks) < 1 || len(d.Locks) > 2 {
		return nil, errors.New("invalid early return")
	}
	total, bond := int64(0), int64(0)
	roles, points := map[string]bool{}, map[string]bool{}
	for _, l := range d.Locks {
		want := Bond(t, l.Role)
		if l.Role == "principal" {
			want, _ = Decimal(t.PrincipalSats)
		}
		pk, err := ContractScript(t, d, l.Role)
		point := l.Txid + ":" + strconv.FormatUint(uint64(l.Vout), 10)
		if !slices.Contains([]string{"maker_bond", "taker_bond", "principal"}, l.Role) || !d.EarlyCancellation.SellerDefault && LockOwner(t, l.Role) != d.Executor || roles[l.Role] || points[point] || l.Value != want || err != nil || hex.EncodeToString(pk) != l.Script {
			return nil, errors.New("early return contribution differs")
		}
		roles[l.Role], points[point] = true, true
		total += l.Value
		if l.Role != "principal" {
			bond = l.Value
		}
	}
	amounts := map[string]int64{d.Executor: total}
	if d.EarlyCancellation.SellerDefault {
		if !d.MakerBondPaired || t.MakerRole != "seller" || d.Executor != "buyer" || !roles["maker_bond"] || !roles["taker_bond"] {
			return nil, errors.New("seller default needs the exact paired deposits")
		}
		compensation, platform, change, err := makerPenaltyAmounts(Bond(t, "maker_bond"), makerPenalty(t))
		if err != nil {
			return nil, err
		}
		amounts["coordinator"] = platform
		amounts["seller"] = change
		amounts["buyer"] = Bond(t, "taker_bond") + compensation
	} else if !d.EarlyCancellation.MakerTimeout && Role(t, d.EarlyCancellation.Consent.Command.Actor) == d.Executor {
		if bond == 0 {
			return nil, errors.New("cancelling trader's confirmed deposit is missing")
		}
		if d.Executor == string(t.MakerRole) {
			bond = makerPenalty(t)
			if bond < 660 {
				return nil, errors.New("invalid matched maker penalty")
			}
		}
		amounts[d.Executor] -= bond
		peer := "buyer"
		if d.Executor == "buyer" {
			peer = "seller"
		}
		amounts["coordinator"] = bond / 2
		amounts[peer] = bond - bond/2
	}
	out := []*btcwire.TxOut{}
	for _, owner := range []string{"buyer", "seller", "coordinator"} {
		if amounts[owner] == 0 {
			continue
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
		if !ValidateTradeCommand(c) || !Verify(c.Actor, signed.Signature, TradeCommandBytes(c)) || c.TradeId != t.Id || Role(t, c.Actor) == "" || json.Unmarshal([]byte(c.Payload), &p) != nil || p.Generation != d.Generation || p.Payout == nil || p.SellerDefault != d.EarlyCancellation.SellerDefault || p.MakerTimeout != (c.Action == "cancel_early" && d.EarlyCancellation.MakerTimeout) {
			return errors.New("invalid early cancellation consent")
		}
		if i == 0 {
			if c.Action != "cancel_early" || p.PreviousState != "matched" || len(p.Locks) < 1 || len(p.Locks) > 3 {
				return errors.New("cancellation was not before payment readiness")
			}
			original = p.Locks

			expected := original
			if !p.SellerDefault {
				expected = slices.DeleteFunc(slices.Clone(original), func(l Lock) bool { return LockOwner(t, l.Role) != d.Executor })
			} else if Role(t, c.Actor) != "buyer" || len(original) != 2 {
				return errors.New("seller default consent requires both exact deposits")
			}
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
	if d.EarlyCancellation.SellerDefault || d.EarlyCancellation.MakerTimeout && d.ReleaseConsent.Command.Actor == d.EarlyCancellation.Consent.Command.Actor {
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
	if !c.SellerDefault && !(c.Penalty != nil && c.Penalty.Observed) {
		for _, lock := range d.Locks {
			owner := Person(*t, *d, LockOwner(*t, lock.Role)).Actor
			if c.Returns[owner].Observed == "" {
				return
			}
		}
	}
	t.State = "refunded"
}
