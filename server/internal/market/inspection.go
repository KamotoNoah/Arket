package market

import (
	"encoding/json"
	"slices"
	"strconv"

	"arket/server/internal/wire"
)

// InspectionFees covers the full principal range retained in the trades table.
// Admission, signing and settlement continue to use Fees.
func InspectionFees(sats int64) (maker, taker int64, err error) {
	return fees(sats, 15_000)
}

// Read-only, allowlisted projection of retained financial records. No chat,
// evidence ciphertext, recovery payloads, provider calls or execution authority.
func InspectTrade(t wire.Trade) wire.AdminTrade {
	out := wire.AdminTrade{Id: t.Id, Revision: t.Revision, State: string(t.State), PolicyId: t.PolicyId,
		PrincipalSats: t.PrincipalSats, FiatMinor: t.FiatMinor, FiatCurrency: string(t.FiatCurrency), CurrentPolicy: t.PolicyId == PolicyID,
		Participants: []wire.AdminParticipant{}, Escrows: []wire.AdminEscrow{}, Signatures: []wire.AdminSignature{}, Transactions: []wire.AdminTransaction{}}
	d, err := ReadDetails(t)
	if err != nil {
		return out
	}
	out.DetailsAvailable = true
	if d.FollowUpFlaggedAt > 0 && slices.Contains([]string{"funded", "payment_sent", "cancelling", "disputed", "adjudicating"}, string(t.State)) {
		needed := true
		out.NeedsEscrowFollowUp = &needed
	}
	if d.Generation != "" {
		out.Generation = &d.Generation
	}
	if d.Outcome != "" {
		out.Outcome = &d.Outcome
	}
	out.MakerBondPaired = &d.MakerBondPaired
	participant := func(p Participant, role string, maker bool) {
		item := wire.AdminParticipant{Role: role, Actor: p.Actor, Key: p.Key, Maker: &maker}
		if p.Address != "" {
			item.Address = &p.Address
		}
		if ValidKey(p.Appearance) {
			item.Appearance = &p.Appearance
		}
		out.Participants = append(out.Participants, item)
	}
	participant(d.Maker, string(t.MakerRole), true)
	if d.Taker != nil {
		role := "buyer"
		if t.MakerRole == "buyer" {
			role = "seller"
		}
		participant(*d.Taker, role, false)
	}
	for _, service := range []struct{ role, key string }{{"arbiter", d.Arbiter}, {"Ark provider", d.Operator}} {
		if service.key != "" {
			out.Participants = append(out.Participants, wire.AdminParticipant{Role: service.role, Key: service.key, Actor: service.key})
		}
	}
	if out.CurrentPolicy {
		maker, taker := strconv.FormatInt(Bond(t, "maker_bond"), 10), strconv.FormatInt(Bond(t, "taker_bond"), 10)
		out.MakerBondSats = &maker
		out.TakerBondSats = &taker
		if sats, e := Decimal(t.PrincipalSats); e == nil {
			mf, tf, e := InspectionFees(sats)
			if e == nil {
				m, f := strconv.FormatInt(mf, 10), strconv.FormatInt(tf, 10)
				out.MakerFeeSats = &m
				out.TakerFeeSats = &f
			}
		}
	}
	escrow := func(lock Lock, recorded bool) {
		out.Escrows = append(out.Escrows, wire.AdminEscrow{Role: lock.Role, ValueSats: strconv.FormatInt(lock.Value, 10), Outpoint: lock.Txid + ":" + strconv.FormatUint(uint64(lock.Vout), 10), Script: lock.Script, Recorded: recorded})
	}
	for _, lock := range d.Locks {
		escrow(lock, true)
	}
	keys := make([]string, 0, len(d.Funding))
	for actor := range d.Funding {
		keys = append(keys, actor)
	}
	slices.Sort(keys)
	for _, actor := range keys {
		funding := d.Funding[actor]
		out.Transactions = append(out.Transactions, wire.AdminTransaction{Stage: "Funding approval · observation pending", Txid: funding.Operation, Checkpoints: []string{}})
		for _, lock := range funding.Locks {
			escrow(lock, false)
		}
	}
	seen := map[string]bool{}
	signature := func(s *wire.SignedTradeCommand) {
		if s == nil || s.Command.CommandId == "" {
			return
		}
		c := s.Command
		digest := TradeDigest(c)
		identity := digest + ":" + s.Signature
		if seen[identity] {
			return
		}
		seen[identity] = true
		valid := ValidateTradeCommand(c) && c.TradeId == t.Id
		if c.Action == "ruling" {
			valid = valid && VerifyArbiter(*s, d.Arbiter)
		} else {
			valid = valid && (c.Actor == t.Maker || t.Taker != nil && c.Actor == *t.Taker) && Verify(c.Actor, s.Signature, TradeCommandBytes(c))
		}
		out.Signatures = append(out.Signatures, wire.AdminSignature{Actor: c.Actor, Action: string(c.Action), CommandId: c.CommandId, Revision: c.ExpectedRevision, Digest: digest, Signature: s.Signature, Verified: valid})
	}
	for _, s := range []*wire.SignedTradeCommand{&d.MakerConsent, d.TakerConsent, d.PairingConsent, d.ReleaseConsent, d.Cancellation, d.RefundConsent, d.Dispute, d.Renewal, d.PriorRuling, d.PriorRulingConsent, d.Ruling} {
		signature(s)
	}
	if d.Bitcoin != nil {
		signature(d.Bitcoin.Consent)
	}
	for _, group := range []map[string]wire.SignedTradeCommand{d.RulingConsents, d.Evidence} {
		actors := make([]string, 0, len(group))
		for actor := range group {
			actors = append(actors, actor)
		}
		slices.Sort(actors)
		for _, actor := range actors {
			s := group[actor]
			signature(&s)
		}
	}
	transaction := func(stage string, s *Submission) {
		if s == nil {
			return
		}
		item := wire.AdminTransaction{Stage: stage, Checkpoints: []string{}}
		if packet, e := ParsePSBT(s.SignedArkTx); e == nil {
			item.Txid = packet.UnsignedTx.TxHash().String()
			item.Decoded = true
			item.Inputs = len(packet.Inputs)
			item.Outputs = len(packet.Outputs)
			for _, input := range packet.Inputs {
				item.SignatureFields += len(input.PartialSigs) + len(input.TaprootScriptSpendSig)
				if len(input.TaprootKeySpendSig) > 0 {
					item.SignatureFields++
				}
			}
		}
		for _, encoded := range s.CheckpointTxs {
			if packet, e := ParsePSBT(encoded); e == nil {
				item.Checkpoints = append(item.Checkpoints, packet.UnsignedTx.TxHash().String())
			}
		}
		out.Transactions = append(out.Transactions, item)
	}
	if d.Ruling != nil {
		var ruling TradePayload
		if json.Unmarshal([]byte(d.Ruling.Command.Payload), &ruling) == nil {
			for _, role := range ApproverRoles(ruling.Approvers) {
				if bundle, ok := ruling.Bundles[role]; ok {
					transaction("Ruling signed · "+role+" branch", &bundle)
				}
			}
		}
	}
	transaction("Participant payout approval", d.Payout)
	transaction("Authorized payout", d.Released)
	return out
}
