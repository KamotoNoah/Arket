package market

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"slices"
	"testing"
	"time"

	"arket/server/internal/wire"
)

func TestJointReadinessTerms(t *testing.T) {
	f := wire.DirectFundingTerms{FundingWindow: DefaultFundingWindow, ReadyOnJoint: true}
	p := TradePayload{MakerRole: "buyer", DirectFunding: &f}
	if validPairingTerms(p) {
		t.Fatal("readiness without automatic buyer pairing")
	}
	f.AutoPairBuyer = true
	if !validPairingTerms(p) {
		t.Fatal("automatic buyer cannot opt in")
	}
	p.MakerRole = "seller"
	if validPairingTerms(p) {
		t.Fatal("seller opted into joint buyer readiness")
	}
	f.AutoPairBuyer = false
	p.Minimum, p.Principal, p.MinimumFiat, p.Fiat = "100000", "100000", "10000", "10000"
	if !validPairingTerms(p) {
		t.Fatal("fixed seller cannot opt in")
	}
	p.MinimumFiat = "5000"
	if validPairingTerms(p) {
		t.Fatal("range offer opted into seller joint readiness")
	}
}

func checkJointReadiness(t *testing.T, a *Authority, offer wire.Trade, listed TradeDetails, g OfflineGrant, p TradePayload, maker, taker ed25519.PrivateKey, f jointFixture) {
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	ctx := t.Context()
	sign := func(c wire.TradeCommand, key ed25519.PrivateKey, payload any) wire.SignedTradeCommand {
		raw, err := json.Marshal(payload)
		check(err)
		c.Payload = string(raw)
		return wire.SignedTradeCommand{Command: c, Signature: hex.EncodeToString(ed25519.Sign(key, TradeCommandBytes(c)))}
	}
	window := int(listed.OfferWindow())
	offer.TradeWindow, offer.Taker = &window, nil
	listed.Taker, listed.AcceptedRate = nil, nil
	listed.DirectFunding.ReadyOnJoint = true
	p.DirectFunding = &listed.DirectFunding
	p.Take = &wire.TakeTerms{Role: "seller", ReturnAddress: p.Person.Address, Rail: "ark", AccountBinding: p.Person.Actor, Joint: &f.Joint}
	if offer.MakerRole == "seller" {
		p.Take.Role = "buyer"
	}
	p.TimeoutReturn, p.ReturnIfCancelled = nil, true
	p.Locks, p.Operation, p.Payout = []Lock{f.Lock}, f.Lock.Txid, &f.Payout
	bond, err := JointBond(offer, f.Lock)
	check(err)
	renewal := wire.TradeCommand{Network: Network, Coordinator: Coordinator, Actor: p.Person.Actor, TradeId: offer.Id,
		Action: "renew_escrow", ExpectedRevision: offer.Revision, CommandId: "fbe85839-d890-46fa-b295-2b49d16bc544"}
	match := renewal
	match.Action, match.CommandId = "match", "43290525-1caf-4b2c-aac7-53d3dcd53576"
	approval := struct {
		Generation string          `json:"generation"`
		Locks      []Lock          `json:"locks"`
		Refresh    *DisputeRefresh `json:"refresh"`
	}{p.Generation, []Lock{bond, f.Lock}, &f.Refresh}
	nested := sign(renewal, taker, approval)
	p.JointRenewal = &nested
	signed := sign(match, taker, p)
	draft, err := DecodeTradePayload(listed.MakerConsent.Command.Payload)
	check(err)
	draft.DirectFunding.ReadyOnJoint = false
	listed.MakerConsent = sign(listed.MakerConsent.Command, maker, draft)
	PutDetails(&offer, listed)
	if _, _, _, err := a.ValidateTakeReturn(offer, signed); err == nil {
		t.Fatal("accepted a readiness flag missing from the signed draft")
	}
	draft.DirectFunding = p.DirectFunding
	listed.MakerConsent = sign(listed.MakerConsent.Command, maker, draft)
	PutDetails(&offer, listed)
	candidate, terms, _, err := a.ValidateTakeReturn(offer, signed)
	check(err)
	plan := terms
	plan.Locks, plan.TakerConsent = []Lock{listed.Locks[0], f.Lock}, &signed
	packet, err := a.PrepareJointFunding(ctx, candidate, plan, g, f.Request)
	check(err)
	check(a.VerifyJointFunding(candidate, plan, g, packet))
	if offer.MakerRole == "seller" {
		inputs, err := JointFundingInputs(f.Request)
		check(err)
		sale, err := a.ApprovedSaleCoin(offer, listed, SaleSource{})
		check(err)
		tx, err := ParsePSBT(packet.SignedArkTx)
		check(err)
		outputs := tx.UnsignedTx.TxOut
		if len(inputs) != 1+len(f.Joint.Checkpoints) || inputs[0] != sale || len(outputs) < 5 ||
			outputs[0].Value != 105000 || outputs[1].Value != 5000 || outputs[2].Value != 10330 ||
			f.Joint.Change > 0 && (len(outputs) != 6 || outputs[3].Value != f.Joint.Change) {
			t.Fatal("seller funding did not preserve the exact sale input, escrows and change")
		}
		bad := plan
		bad.SalePermit = ""
		if _, err := a.PrepareJointFunding(ctx, candidate, bad, g, f.Request); err == nil {
			t.Fatal("seller supplied no public permit")
		}
		replaced := g
		replaced.SalePublication = g.Publication
		if _, err := a.PrepareJointFunding(ctx, candidate, plan, replaced, f.Request); err == nil {
			t.Fatal("accepted alternate sale parent")
		}
		tx.Inputs[1].TaprootScriptSpendSig = nil
		altered := packet
		altered.SignedArkTx, err = tx.B64Encode()
		check(err)
		if a.VerifyJointFunding(candidate, plan, g, altered) == nil {
			t.Fatal("resumed without a signature on the sale input")
		}
	}

	at, err := time.Parse(time.RFC3339Nano, p.Rate.AsOf)
	check(err)
	take := FundedTake{Review: TakeReview{Candidate: candidate, Terms: terms, ActiveSigner: listed.Operator},
		JointConsent: &g.Consent, Authority: a, Consent: signed, ObservedAt: at,
		MakerExpiry: at.Add(7 * 24 * time.Hour), TakerExpiry: at.Add(8 * 24 * time.Hour)}
	trade, failure := take.Commit(ctx, offer, listed, false, 0, at)
	if failure.Code != "" || trade.State != "funded" {
		t.Fatalf("joint commit did not open payment: %+v", failure)
	}
	d, err := ReadDetails(trade)
	check(err)
	check(VerifyMatch(trade.Id, d, a.PublicKey))
	check(VerifyTiming(trade.Id, d, a.PublicKey))
	if !d.MakerBondPaired || d.PaymentReadyAt != at.Unix() || d.MatchedAt != d.PaymentReadyAt || d.Deadline != d.MatchedAt+MinWindow ||
		d.Payout != nil || d.ReadinessProof != nil || !slices.Equal(d.Locks, approval.Locks) ||
		d.EscrowExpiresAt != take.MakerExpiry.Unix() || d.FollowUpAt != d.Deadline || !CanWriteTradeChat(trade, d, match.Actor) {
		t.Fatal("incorrect joint payment clock, escrow, payout or chat")
	}
	if saved, ok := CurrentEscrowRenewal(d); !ok || saved.Consent.Signature != nested.Signature {
		t.Fatal("lost the taker's renewal")
	}
	if _, ok := AutomaticTimeout(trade, d, d.FundingDeadline); ok || CanCancelEarly(trade, d, match.Actor) || CanCancelEarly(trade, d, trade.Maker) {
		t.Fatal("payment-ready joint escrow can still be cancelled unilaterally")
	}
	if _, err := a.SignJointRefund(ctx, trade, d); err == nil {
		t.Fatal("neutral refund after match")
	}
	t.Run("reject before dispatch and at locked match", func(t *testing.T) {
		for name, change := range map[string]func(*TradePayload){
			"missing renewal":     func(p *TradePayload) { p.JointRenewal = nil },
			"forged renewal":      func(p *TradePayload) { p.JointRenewal.Signature = signed.Signature },
			"missing return":      func(p *TradePayload) { p.ReturnIfCancelled = false },
			"paired penalty":      func(p *TradePayload) { p.PairedPenalty = &f.Penalty },
			"timeout":             func(p *TradePayload) { p.TimeoutReturn = &TimeoutReturnApproval{} },
			"private recovery":    func(p *TradePayload) { p.JointRenewal.Recovery = &wire.CoordinatorRecovery{} },
			"fabricated evidence": func(p *TradePayload) { p.JointRenewal.TakeObservation = &wire.TakeObservation{} },
			"stale revision": func(p *TradePayload) {
				c := renewal
				c.ExpectedRevision = "3"
				*p.JointRenewal = sign(c, taker, approval)
			},
			"same command id": func(p *TradePayload) {
				c := renewal
				c.CommandId = match.CommandId
				*p.JointRenewal = sign(c, taker, approval)
			},
			"different generation": func(p *TradePayload) {
				bad := approval
				bad.Generation = offer.Id
				*p.JointRenewal = sign(renewal, taker, bad)
			},
			"swapped locks": func(p *TradePayload) {
				bad := approval
				bad.Locks = []Lock{f.Lock, bond}
				*p.JointRenewal = sign(renewal, taker, bad)
			},
			"fee": func(p *TradePayload) {
				bad, refresh := approval, f.Refresh
				refresh.FeeSats = 1
				bad.Refresh = &refresh
				*p.JointRenewal = sign(renewal, taker, bad)
			},
			"unexpected fee and signer fields": func(p *TradePayload) {
				refresh := struct {
					DisputeRefresh
					FeeSats    int    `json:"feeSats"`
					NextSigner string `json:"nextSigner"`
				}{DisputeRefresh: f.Refresh}
				*p.JointRenewal = sign(renewal, taker, map[string]any{"generation": p.Generation, "locks": approval.Locks, "refresh": refresh})
			},
			"altered queue": func(p *TradePayload) {
				bad, refresh, queue := approval, f.Refresh, *f.Refresh.Queue
				queue.ExpiresAt++
				refresh.Queue, bad.Refresh = &queue, &refresh
				*p.JointRenewal = sign(renewal, taker, bad)
			},
		} {
			copy, err := DecodeTradePayload(signed.Command.Payload)
			check(err)
			change(&copy)
			bad := take
			bad.Consent = sign(match, taker, copy)
			if _, _, _, err := a.ValidateTakeReturn(offer, bad.Consent); err == nil {
				t.Errorf("admitted %s", name)
			}
			if next, failure := bad.Commit(ctx, offer, listed, false, 0, at); failure.Code == "" || next.State != "listed" {
				t.Errorf("committed %s", name)
			}
		}
	})
	t.Run("no queue coverage returns both outputs", func(t *testing.T) {
		late := take
		late.MakerExpiry = time.Unix(f.Refresh.Queue.ExpiresAt-queueMargin+1, 0)
		late.TakerExpiry = late.MakerExpiry
		if next, failure := late.Commit(ctx, offer, listed, false, 0, at); failure.Code != "take_expired" || next.State != "listed" {
			t.Fatal("committed without queue coverage")
		}
		returning := plan
		RecordPairing(&returning, bond)
		returning.OfflinePairing = d.OfflinePairing
		review := TakeReview{Candidate: candidate, Terms: returning, ActiveSigner: listed.Operator}
		if review.CanCommit(offer, listed, late.MakerExpiry, false, at) {
			t.Fatal("late consent blocked neutral recovery")
		}
		refund, err := a.SignJointRefund(ctx, candidate, returning)
		check(err)
		check(a.CheckJointRefund(candidate, returning, refund))
	})
	t.Run("separate funding still waits for buyer", func(t *testing.T) {
		split, err := DecodeTradePayload(signed.Command.Payload)
		check(err)
		split.Take.Joint, split.JointRenewal = nil, nil
		split.Locks[0].Vout, split.Payout = 0, &f.SplitReturn
		separate := take
		separate.Consent, separate.JointConsent = sign(match, taker, split), nil
		separate.Review.Candidate, separate.Review.Terms, _, err = a.ValidateTakeReturn(offer, separate.Consent)
		check(err)
		next, failure := separate.Commit(ctx, offer, listed, false, 0, at)
		terms, err := ReadDetails(next)
		check(err)
		if failure.Code != "" || next.State != "matched" || terms.PaymentReadyAt != 0 || terms.TimingProof != nil || terms.ReadinessRenewal != nil {
			t.Fatal("separate funding opened payment")
		}
	})
	buyer, buyerActor, sellerActor := maker, trade.Maker, match.Actor
	if trade.MakerRole == "seller" {
		buyer, buyerActor, sellerActor = taker, match.Actor, trade.Maker
	}
	t.Run("cooperative cancellation and delayed payout", func(t *testing.T) {
		if !CanRestorePayment(trade, d) || !CanReplacePayout(trade, d, buyerActor) || CanReplacePayout(trade, d, sellerActor) {
			t.Fatal("wrong initial cancellation or payout permissions")
		}
		cancelled, proposal := trade, d
		request := match
		request.Action = "cancel"
		cancel := sign(request, taker, TradePayload{PreviousState: "funded"})
		cancelled.State, proposal.CancellationState, proposal.Cancellation = "cancelling", "funded", &cancel
		check(ApplyRecordedCommand(&cancelled, &proposal, wire.SignedTradeCommand{Command: wire.TradeCommand{Action: "decline", Actor: trade.Maker}}, TradePayload{}, at.Unix()))
		if cancelled.State != "funded" || proposal.Payout != nil || proposal.Deadline != d.Deadline {
			t.Fatal("decline did not restore original payment")
		}
		paid := match
		paid.Action, paid.Actor, paid.CommandId = "paid", buyerActor, "b9cd2c9a-4126-4218-b70c-bd377f9c7bed"
		digest, err := RenewedReleaseDigest(trade, d)
		check(err)
		report := TradePayload{RenewedRelease: digest}
		check(ApplyRecordedCommand(&cancelled, &proposal, sign(paid, buyer, report), report, at.Unix()))
		if !CanReplacePayout(cancelled, proposal, buyerActor) {
			t.Fatal("missing initial payout could not be recovered after report")
		}
		invalid := proposal
		invalid.PaymentReport = &signed
		if CanReplacePayout(cancelled, invalid, buyerActor) {
			t.Fatal("unauthenticated report allowed late attachment")
		}
		if _, err := a.ReleaseRenewed(ctx, cancelled, proposal, signed); err == nil {
			t.Fatal("renewal approval substituted for a renewal proof")
		}
		proposal.Payout = &f.BuyerPayout
		if CanReplacePayout(cancelled, proposal, buyerActor) {
			t.Fatal("existing buyer payout can be overwritten")
		}
		_, err = a.Release(ctx, cancelled, proposal, f.BuyerPayout)
		check(err)
	})
}
