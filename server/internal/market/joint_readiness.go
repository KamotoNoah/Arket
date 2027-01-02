package market

import (
	"context"
	"errors"
	"slices"

	"arket/server/internal/wire"
)

// The wallet requires the initial grant to omit fee and signer migration
// fields altogether. Admit exactly the unsponsored registration and queue.
type jointRenewalTerms struct {
	Generation string `json:"generation"`
	Locks      []Lock `json:"locks"`
	Refresh    struct {
		Proof    string        `json:"proof"`
		Message  string        `json:"message"`
		Forfeits []string      `json:"forfeits"`
		Queue    *RenewalQueue `json:"queue"`
	} `json:"refresh"`
}

func validateJointRenewal(t wire.Trade, d TradeDetails, p TradePayload) error {
	invalid := errors.New("joint payment readiness needs an exact taker renewal")
	signed := p.JointRenewal
	if !d.DirectFunding.ReadyOnJoint || d.TakerConsent == nil || t.Taker == nil ||
		p.Take == nil || p.Take.Joint == nil || p.Payout == nil || !p.ReturnIfCancelled || p.ReturnIfOutbid ||
		p.TimeoutReturn != nil || p.PairedPenalty != nil || p.Refresh != nil ||
		signed == nil || signed.Recovery != nil || signed.TakeObservation != nil {
		return invalid
	}
	match, c := d.TakerConsent.Command, signed.Command
	var terms jointRenewalTerms
	if !ValidateTradeCommand(c) || c.Action != "renew_escrow" || c.Actor != match.Actor || c.Actor != *t.Taker ||
		string(p.Take.Role) != Role(t, c.Actor) ||
		c.TradeId != t.Id || c.ExpectedRevision != match.ExpectedRevision || c.CommandId == match.CommandId ||
		!Verify(c.Actor, signed.Signature, TradeCommandBytes(c)) || !decodeSignedObject(c.Payload, &terms) ||
		terms.Generation != d.Generation || !slices.Equal(terms.Locks, d.Locks) || terms.Refresh.Queue == nil {
		return invalid
	}
	r := terms.Refresh
	return ValidateDisputeRefresh(t, d, d.Locks, c.Actor, DisputeRefresh{Proof: r.Proof, Message: r.Message, Forfeits: r.Forfeits, Queue: r.Queue})
}

// Check lifetime at dispatch and again against the observed outputs under
// the match lock. Historical verification must still admit a neutral return
// if the queue grant no longer covers the escrow.
func (d TradeDetails) jointQueueCovers(now, expiry int64) bool {
	if !d.DirectFunding.ReadyOnJoint {
		return true
	}
	p, err := DecodeTradePayload(d.TakerConsent.Command.Payload)
	if err != nil || p.Take == nil {
		return false
	}
	if p.Take.Joint == nil {
		return true
	}
	var terms jointRenewalTerms
	return p.JointRenewal != nil && decodeSignedObject(p.JointRenewal.Command.Payload, &terms) &&
		terms.Refresh.Queue.Covers(now, expiry)
}

// The caller holds the listing and operation locks and has claimed the
// original maker approval. The paired match is persisted in one revision.
func (f FundedTake) commitJoint(ctx context.Context, t *wire.Trade, d *TradeDetails, p TradePayload, expiry int64) error {
	if f.JointConsent == nil || d.OfflinePairing == nil || !d.OfflinePairing.Joint || len(d.Locks) != EscrowLockCount ||
		!validJointConsent(*t, *d, *f.JointConsent) {
		return errors.New("missing joint pairing approval")
	}
	bond, err := JointBond(*t, d.Locks[1])
	if err != nil {
		return err
	}
	paired := *d.OfflinePairing
	paired.Operation = bond.Txid
	d.OfflinePairing, d.PairingConsent = &paired, f.JointConsent
	RecordPairing(d, bond)
	if !d.DirectFunding.ReadyOnJoint {
		return f.Authority.ValidatePairedTimeout(*t, *d, bond)
	}
	if !FullySecuredMatch(*t, *d) || !signedJointReadiness(*t, *d, p) {
		return errors.New("invalid joint payment terms")
	}
	d.ReadinessRenewal = p.JointRenewal
	if err = f.Authority.openPayment(ctx, t, d, nil, d.MatchedAt); err != nil {
		return err
	}
	SetEscrowFollowUp(d, expiry)
	return VerifyTiming(t.Id, *d, d.Arbiter)
}

func signedJointReadiness(t wire.Trade, d TradeDetails, p TradePayload) bool {
	return d.MakerBondPaired && d.OfflinePaired() && d.OfflinePairing.Joint && d.PairingConsent != nil &&
		d.Taker != nil && t.Taker != nil && d.Taker.Actor == *t.Taker && d.TakerConsent != nil &&
		authorizedMakerBond(t, d) && signedBondTerms(t, d, *d.TakerConsent, "match", *d.Taker, t.PrincipalSats, t.FiatMinor) &&
		len(d.Locks) == EscrowLockCount && p.Operation == d.OfflinePairing.Operation && p.Operation == d.Locks[0].Txid &&
		d.Locks[0].Vout == 0 && d.Locks[1].Txid == p.Operation && d.Locks[1].Vout == 1 &&
		slices.Equal(p.Locks, d.Locks[1:]) && validateJointRenewal(t, d, p) == nil
}

// Only the original joint pair can be payment-ready before the buyer's
// first payout. A completed renewal follows the ordinary proof chain.
func initialJointPayment(t wire.Trade, d TradeDetails) bool {
	if !d.DirectFunding.ReadyOnJoint || d.TakerConsent == nil || d.ReadinessRenewal == nil ||
		d.ReadinessProof != nil || len(d.RenewalHistory) != 0 || d.MatchedAt != d.PaymentReadyAt ||
		VerifyMatch(t.Id, d, d.Arbiter) != nil || VerifyTiming(t.Id, d, d.Arbiter) != nil {
		return false
	}
	p, err := DecodeTradePayload(d.TakerConsent.Command.Payload)
	return err == nil && signedJointReadiness(t, d, p) && validJointConsent(t, d, *d.PairingConsent) &&
		p.JointRenewal.Command == d.ReadinessRenewal.Command && p.JointRenewal.Signature == d.ReadinessRenewal.Signature
}
