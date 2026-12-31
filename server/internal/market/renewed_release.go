package market

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"

	"arket/server/internal/wire"
)

// RenewedReleaseDigest commits to the original inputs and the complete ordered
// payout. The buyer signs this digest in the payment report.
// Only a verified same-value renewal may change the outpoints.
func RenewedReleaseDigest(t wire.Trade, d TradeDetails) (string, error) {
	if t.PolicyId != PolicyID || !d.MakerBondPaired || d.Outcome != "" || d.Dispute != nil || d.Taker == nil ||
		d.PaymentReadyAt <= 0 || d.ReadinessRenewal == nil || len(d.Locks) != EscrowLockCount || !ValidID(d.Generation) {
		return "", errors.New("payment requires fully paired escrow")
	}
	locks := d.Locks
	if d.ReadinessProof != nil {
		replacements := make(map[string]bool)
		for i := len(d.RenewalHistory); i >= 0; i-- {
			consent, proof := d.ReadinessRenewal, d.ReadinessProof
			if i > 0 {
				record := &d.RenewalHistory[i-1]
				consent, proof = &record.Consent, &record.Proof
			}
			c := consent.Command
			var p TradePayload
			if c.TradeId != t.Id || !ValidateTradeCommand(c) || Role(t, c.Actor) == "" ||
				!(c.Action == "renew_escrow" || i == 0 && c.Action == "payout" && Role(t, c.Actor) == "buyer") ||
				!Verify(c.Actor, consent.Signature, TradeCommandBytes(c)) ||
				json.Unmarshal([]byte(c.Payload), &p) != nil || p.Generation != d.Generation || p.Refresh == nil || len(p.Locks) != EscrowLockCount {
				return "", errors.New("missing signed renewal consent")
			}
			step := d
			step.Locks, step.ReadinessRenewal, step.Renewal = locks, consent, nil
			if err := verifyRefreshContinuation(t, step, p.Locks, proof, p.Refresh.NextSigner); err != nil {
				return "", err
			}
			replacements[locks[0].Txid] = true
			if slices.ContainsFunc(p.Locks, func(l Lock) bool { return replacements[l.Txid] }) ||
				validateDisputeRefresh(t, step, p.Locks, c.Actor, *p.Refresh) != nil {
				return "", errors.New("invalid escrow renewal authorization")
			}
			locks = p.Locks
		}
	} else if len(d.RenewalHistory) != 0 {
		return "", errors.New("missing first escrow renewal")
	}
	// The report commits to the original recipients. Each migration above
	// proves the same keys and exit policy under the replacement signer.
	d.Locks = locks
	outputs, err := PayoutOutputs(t, d)
	if err != nil {
		return "", err
	}
	if !validEscrows(t, d, locks) || locks[0].Signer != "" {
		return "", errors.New("renewed release requires the original paired contributions")
	}
	fields := []any{"arket.renewed-release.v1", Network, Coordinator, PolicyID, releaseCodeHash, t.Id, d.Generation, d.PaymentReadyAt, Person(t, d, "seller").Actor}
	for _, l := range locks {
		fields = append(fields, []any{l.Role, l.Txid, l.Vout, l.Value, l.Script})
	}
	for _, out := range outputs {
		fields = append(fields, []any{out.Value, hex.EncodeToString(out.PkScript)})
	}
	raw, err := json.Marshal(fields)
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(raw)
	return hex.EncodeToString(digest[:]), nil
}

// A cooperative return can be proposed or declined even if a joint match
// awaits its first payout, or a renewal replaced the earlier payout inputs.
func CanRestorePayment(t wire.Trade, d TradeDetails) bool {
	if d.Payout != nil {
		return true
	}
	if d.ReadinessProof == nil {
		return initialJointPayment(t, d)
	}
	if VerifyTiming(t.Id, d, d.Arbiter) != nil {
		return false
	}
	_, err := RenewedReleaseDigest(t, d)
	return err == nil
}

// A delayed buyer can still supply the original exact payout after reporting
// payment. Renewed outputs keep their existing pre-report replacement rule.
func CanReplacePayout(t wire.Trade, d TradeDetails, actor string) bool {
	if !QuietEscrow(t, d) || d.Payout != nil || Role(t, actor) != "buyer" {
		return false
	}
	if t.State == "funded" && d.PaymentReport == nil {
		return d.ReadinessProof != nil || initialJointPayment(t, d)
	}
	if t.State == "payment_sent" && initialJointPayment(t, d) {
		_, err := paymentReportDigest(t, d)
		return err == nil
	}
	return false
}

// Both release paths require the buyer's signed report of payment, even
// when the buyer already signed the original transaction before paying.
func paymentReportDigest(t wire.Trade, d TradeDetails) (string, error) {
	report := d.PaymentReport
	if report == nil {
		return "", errors.New("missing payment report")
	}
	c := report.Command
	var p TradePayload
	if c.TradeId != t.Id || c.Action != "paid" || Role(t, c.Actor) != "buyer" || !ValidateTradeCommand(c) ||
		!Verify(c.Actor, report.Signature, TradeCommandBytes(c)) || json.Unmarshal([]byte(c.Payload), &p) != nil {
		return "", errors.New("invalid buyer payment report")
	}
	digest, err := RenewedReleaseDigest(t, d)
	if err != nil || p.RenewedRelease != digest {
		return "", errors.New("payment report differs from the agreed payout")
	}
	return digest, nil
}

// ReleaseRenewed uses the existing seller + arbitrator path. The caller
// observes the locks and reserves the seller's command under the trade lock.
func (a *Authority) ReleaseRenewed(ctx context.Context, t wire.Trade, d TradeDetails, seller wire.SignedTradeCommand) (Submission, error) {
	if t.State != "payment_sent" || d.Arbiter != a.PublicKey || d.ReadinessProof == nil ||
		d.Payout != nil || d.Released != nil || d.Cancellation != nil || d.Preparation != nil || d.Ruling != nil ||
		seller.Command.ExpectedRevision != t.Revision {
		return Submission{}, errors.New("renewed settlement is unavailable")
	}
	digest, err := paymentReportDigest(t, d)
	if err != nil {
		return Submission{}, err
	}
	c := seller.Command
	var release TradePayload
	if c.TradeId != t.Id || c.Action != "release" || Role(t, c.Actor) != "seller" || !ValidateTradeCommand(c) ||
		!Verify(c.Actor, seller.Signature, TradeCommandBytes(c)) || json.Unmarshal([]byte(c.Payload), &release) != nil ||
		release.RenewedRelease != digest {
		return Submission{}, errors.New("renewed payout differs from signed payment terms")
	}
	if release.Payout == nil {
		return Submission{}, errors.New("renewed release requires the exact transaction")
	}
	d.RenewedRelease = true
	if err = ValidatePayout(t, d, *release.Payout, a.CheckpointScript); err != nil {
		return Submission{}, err
	}
	return a.signPayout(ctx, *release.Payout)
}
