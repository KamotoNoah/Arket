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
	Penalty      *MakerPenalty           `json:"penalty,omitempty"`
	Consent      wire.SignedTradeCommand `json:"consent"`
	Returns      map[string]EarlyReturn  `json:"returns"`
	MakerTimeout bool                    `json:"makerTimeout,omitempty"`
}
type EarlyReturn struct {
	Swept       bool                    `json:"swept,omitempty"`
	Automatic   bool                    `json:"automatic,omitempty"`
	Batch       bool                    `json:"batch,omitempty"`
	Consent     wire.SignedTradeCommand `json:"consent"`
	Payout      Submission              `json:"payout"`
	Preparation *PayoutPreparation      `json:"preparation,omitempty"`
	Observed    string                  `json:"observed,omitempty"`
}

// TimeoutReturnApproval carries only the detached consent. The match already
// retains the exact payout, and the two original contributions fix the inputs.
type TimeoutReturnApproval = wire.TimeoutReturnApproval

// The seller's return is unchanged. A retired or completed delegation advances
// the revision once, but only a completed pairing replaces the deposit outpoint.
func timeoutConsents(t wire.Trade, d TradeDetails, original []Lock) (ordinary, retired wire.SignedTradeCommand) {
	if d.TakerConsent == nil || t.Taker == nil || len(original) != 2 {
		return
	}
	match := d.TakerConsent.Command
	p, err := DecodeTradePayload(match.Payload)
	if err != nil || p.TimeoutReturn == nil || p.Payout == nil || p.Generation != d.Generation ||
		len(p.Locks) != 1 || p.Locks[0] != original[1] || match.Actor != *t.Taker || match.Action != "match" || match.TradeId != t.Id ||
		!ValidateTradeCommand(match) || !Verify(match.Actor, d.TakerConsent.Signature, TradeCommandBytes(match)) {
		return
	}
	// Field order is shared with prepareTakeContribution. Rebuild only the
	// separately signed command, never reserialize the original match.
	payload, err := json.Marshal(struct {
		Timeout    bool        `json:"makerTimeout"`
		Generation string      `json:"generation"`
		Previous   string      `json:"previousState"`
		Locks      []Lock      `json:"locks"`
		Payout     *Submission `json:"payout"`
	}{true, d.Generation, "matched", original, p.Payout})
	if err != nil {
		return
	}
	rev, _ := Decimal(match.ExpectedRevision)
	c := match
	c.Action, c.ExpectedRevision, c.CommandId, c.Payload = "cancel_early", strconv.FormatInt(rev+1, 10), p.TimeoutReturn.ID, string(payload)
	ordinary = wire.SignedTradeCommand{Command: c, Signature: p.TimeoutReturn.Signature}
	if p.Take != nil && p.Take.Joint != nil {
		// The match already contains both paired outputs. There is no
		// subsequent pairing or conflict revision to authorize.
		if !d.MakerBondPaired || d.OfflinePairing == nil || !d.OfflinePairing.Joint ||
			original[0].Txid != p.Operation || original[0].Vout != 0 || original[1].Txid != p.Operation || original[1].Vout != 1 ||
			d.OfflinePairing.Operation != p.Operation || p.TimeoutReturn.PairedSignature != "" || p.TimeoutReturn.ConflictSignature != "" {
			return wire.SignedTradeCommand{}, wire.SignedTradeCommand{}
		}
		return ordinary, wire.SignedTradeCommand{}
	}
	if d.OfflinePairing != nil {
		c.ExpectedRevision = strconv.FormatInt(rev+2, 10)
		if d.pairedBuyer(t) {
			if original[0].Txid != d.OfflinePairing.Operation || original[0].Vout != 0 {
				return wire.SignedTradeCommand{}, wire.SignedTradeCommand{}
			}
			return wire.SignedTradeCommand{Command: c, Signature: p.TimeoutReturn.PairedSignature}, wire.SignedTradeCommand{}
		}
		retired = wire.SignedTradeCommand{Command: c, Signature: p.TimeoutReturn.ConflictSignature}
	}
	return ordinary, retired
}

func signedTimeout(s wire.SignedTradeCommand) bool {
	c := s.Command
	return ValidateTradeCommand(c) && Verify(c.Actor, s.Signature, TradeCommandBytes(c))
}

// Verify at match admission, before authorizing the maker inputs. The
// match may still have the listing revision until the store commits it.
func CanRecoverOfflinePairing(t wire.Trade, d TradeDetails) bool {
	_, ok := offlineTimeout(t, d)
	return ok
}

func offlineTimeout(t wire.Trade, d TradeDetails) (wire.SignedTradeCommand, bool) {
	ordinary, retired := timeoutConsents(t, d, d.Locks)
	return ordinary, signedTimeout(ordinary) && signedTimeout(retired)
}

func timeoutCommand(t wire.Trade, d TradeDetails, original []Lock, revision string) (wire.SignedTradeCommand, bool) {
	ordinary, retired := timeoutConsents(t, d, original)
	if ordinary.Command.ExpectedRevision == revision && signedTimeout(ordinary) {
		return ordinary, true
	}
	if retired.Command.ExpectedRevision == revision && !d.OfflinePaired() && d.PairingConsent == nil && signedTimeout(retired) {
		return retired, true
	}
	return wire.SignedTradeCommand{}, false
}

// The store rechecks the deadline and revision under the same lock as
// pairing and payment approval.
func AutomaticTimeout(t wire.Trade, d TradeDetails, now int64) (wire.SignedTradeCommand, bool) {
	if t.Taker == nil || !CanCloseMakerTimeout(t, d, *t.Taker, now) {
		return wire.SignedTradeCommand{}, false
	}
	return timeoutCommand(t, d, d.Locks, t.Revision)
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

// Only an explicitly delegated buyer deposit keeps the funding deadline
// after pairing. The buyer has not yet authorized a payout or opened payment.
func (d TradeDetails) pairedBuyer(t wire.Trade) bool {
	return t.MakerRole == "buyer" && d.MakerBondPaired && d.OfflinePaired() && d.OfflinePairing.LimitSats == "0" && d.PairingConsent != nil
}

// The taker's contribution is unchanged when an approved buyer deposit
// pairs. The same trader may claim it on Ark or recover it in a batch.
func (d TradeDetails) timeoutClaimant(t wire.Trade, actor string) bool {
	return t.Taker != nil && actor == *t.Taker && (!d.MakerBondPaired && d.PairingConsent == nil || d.pairedBuyer(t))
}

func CanCloseMakerTimeout(t wire.Trade, d TradeDetails, actor string, now int64) bool {
	return d.timeoutClaimant(t, actor) && d.ValidFundingTerms() && d.TakerConsent != nil &&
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

func earlyBatchOutputs(t wire.Trade, d TradeDetails, locks []Lock, actor string) ([]*btcwire.TxOut, error) {
	early := d.EarlyCancellation
	if early == nil || Role(t, actor) != d.Executor || !slices.Equal(locks, d.Locks) {
		return nil, errors.New("batch return requires the independent contributor")
	}
	if early.MakerTimeout {
		if t.State != "refunding" || !d.timeoutClaimant(t, actor) || actor != early.Consent.Command.Actor || !authorizedPenalty(t, d) {
			return nil, errors.New("timeout batch requires the original eligible taker")
		}
	} else if actor == early.Consent.Command.Actor {
		return nil, errors.New("a cancellation penalty cannot be bypassed in a batch")
	}
	outputs, err := earlyReturnOutputs(t, d)
	if err != nil || len(outputs) != 1 {
		return nil, errors.New("batch return requires one exact wallet output")
	}
	return outputs, nil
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
			if d.EarlyCancellation.Returns[c.Actor].Automatic {
				approval, ok := timeoutCommand(t, d, original, c.ExpectedRevision)
				if !ok || approval.Signature != signed.Signature || !p.MakerTimeout {
					return errors.New("automatic return differs from the signed take")
				}
			}

			expected := slices.DeleteFunc(slices.Clone(original), func(l Lock) bool { return LockOwner(t, l.Role) != d.Executor })
			if !slices.Equal(expected, d.Locks) {
				return errors.New("early return changes the originally signed contributions")
			}
			continue
		}
		if Role(t, c.Actor) != d.Executor {
			return errors.New("wrong early return signer")
		}
		early := d.EarlyCancellation
		if c.Action == "match" {
			// Pairing may replace the maker's output. Only the taker's
			// unchanged contribution was approved for this full return.
			if !p.ReturnIfCancelled || early.MakerTimeout || early.Consent.Command.Actor != t.Maker ||
				!early.Returns[c.Actor].Automatic || t.Taker == nil || c.Actor != *t.Taker ||
				d.TakerConsent == nil || d.TakerConsent.Command != c || d.TakerConsent.Signature != signed.Signature ||
				!slices.Equal(p.Locks, original[1:]) || p.Operation != original[1].Txid {
				return errors.New("maker cancellation differs from the signed taker return")
			}
		} else if !slices.Equal(p.Locks, original) || c.Actor == early.Consent.Command.Actor && c.Action != "cancel_early" ||
			c.Actor != early.Consent.Command.Actor && (c.Action != "return_cancelled" || early.Returns[c.Actor].Automatic) {
			return errors.New("wrong early return authorization")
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
	if d.EarlyCancellation.Returns[d.ReleaseConsent.Command.Actor].Automatic ||
		d.EarlyCancellation.MakerTimeout && d.ReleaseConsent.Command.Actor == d.EarlyCancellation.Consent.Command.Actor {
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
