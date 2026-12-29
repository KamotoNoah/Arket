package market

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"

	"arket/server/internal/wire"
)

func TestAutomaticTimeoutBindsTheExactMatchAndDeposit(t *testing.T) {
	authority, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	pub, key, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	actor := hex.EncodeToString(pub)
	trade := wire.Trade{Id: "00000000-0000-4000-8000-000000000001", Revision: "8", MakerRole: "seller", Taker: &actor, State: "matched"}
	d := TradeDetails{Generation: "generation", Arbiter: authority.PublicKey, MatchedAt: 1772816400, LatestMatchAt: 1772816500,
		Reserve: EscrowReserve, PaymentMethod: "wise", PaymentOptions: []PaymentOption{{Method: "wise", Class: SpeedInstant, Seconds: MinWindow}},
		DirectFunding: wire.DirectFundingTerms{FundingWindow: DefaultFundingWindow},
		Taker:         &Participant{Actor: actor}, Locks: []Lock{{Role: "maker_bond", Txid: "deposit"}, {Role: "taker_bond", Txid: "take"}}}
	d.FundingDeadline = d.MatchedAt + DefaultFundingWindow
	proof, err := authority.SignMatch(t.Context(), trade.Id, d)
	if err != nil {
		t.Fatal(err)
	}
	d.MatchProof = &proof
	sign := func(c wire.TradeCommand) wire.SignedTradeCommand {
		return wire.SignedTradeCommand{Command: c, Signature: hex.EncodeToString(ed25519.Sign(key, TradeCommandBytes(c)))}
	}
	// Serialized by the wallet, independently of the Go reconstruction.
	c := wire.TradeCommand{Network: Network, Coordinator: Coordinator, Actor: actor, TradeId: trade.Id, ExpectedRevision: "8",
		Action: "cancel_early", CommandId: "00000000-0000-4000-8000-000000000002",
		Payload: `{"makerTimeout":true,"generation":"generation","previousState":"matched","locks":[{"role":"maker_bond","txid":"deposit","vout":0,"value":0,"script":""},{"role":"taker_bond","txid":"take","vout":0,"value":0,"script":""}],"payout":{"signedArkTx":"original","checkpointTxs":["checkpoint"],"pendingProof":"proof"}}`}
	consent := sign(c)
	p := TradePayload{Generation: d.Generation, Locks: d.Locks[1:], TimeoutReturn: &TimeoutReturnApproval{ID: c.CommandId, Signature: consent.Signature},
		Payout: &Submission{SignedArkTx: "original", CheckpointTxs: []string{"checkpoint"}, PendingProof: "proof"}}
	c.Action, c.ExpectedRevision, c.CommandId = "match", "7", "00000000-0000-4000-8000-000000000003"
	match := func(p TradePayload) *wire.SignedTradeCommand {
		payload, err := json.Marshal(p)
		if err != nil {
			t.Fatal(err)
		}
		c.Payload = string(payload)
		s := sign(c)
		return &s
	}
	d.TakerConsent = match(p)
	if _, ok := AutomaticTimeout(trade, d, d.FundingDeadline-1); ok {
		t.Fatal("returned before cutoff")
	}
	if got, ok := AutomaticTimeout(trade, d, d.FundingDeadline); !ok || got.Signature != consent.Signature || got.Command != consent.Command {
		t.Fatal("missing exact signed return at cutoff")
	}
	t.Run("paired buyer cutoff", func(t *testing.T) {
		next, details := trade, d
		next.MakerRole, next.Revision = "buyer", "9"
		details.DirectFunding.AutoPairBuyer = true
		details.OfflinePairing = &OfflinePairing{LimitSats: "0", Operation: "paired"}
		details.PairingConsent = &wire.SignedTradeCommand{}
		RecordPairing(&details, Lock{Role: "maker_bond", Txid: "paired"})
		claim := consent.Command
		claim.ExpectedRevision = next.Revision
		claim.Payload = strings.Replace(claim.Payload, `"txid":"deposit"`, `"txid":"paired"`, 1)
		paired := sign(claim)
		payload, approval := p, *p.TimeoutReturn
		approval.PairedSignature = paired.Signature
		payload.TimeoutReturn = &approval
		details.TakerConsent = match(payload)
		cutoff := details.FundingDeadline
		check := func(action wire.TradeCommandAction, at int64, code string) {
			t.Helper()
			cmd := claim
			cmd.Action = action
			if action != "cancel_early" {
				cmd.Payload = "{}"
			}
			if got := CheckLockedTrade(next, next, details, cmd, false, at); got.Code != code {
				t.Fatalf("%s at %d: got %q, want %q", action, at, got.Code, code)
			}
		}
		check("payout", cutoff-1, "")
		check("cancel", cutoff-1, "trade_state")
		check("payout", cutoff, "funding_expired")
		check("dispute", cutoff+1, "funding_expired")
		check("cancel_early", cutoff, "")
		if _, ok := AutomaticTimeout(next, details, cutoff-1); ok {
			t.Fatal("accepted premature paired timeout")
		}
		if got, ok := AutomaticTimeout(next, details, cutoff); !ok || got.Command != claim || got.Signature != paired.Signature {
			t.Fatal("missing exact paired timeout")
		}
		for name, change := range map[string]func(*wire.Trade, *TradeDetails){
			"revision": func(t *wire.Trade, _ *TradeDetails) { t.Revision = "10" },
			"other deposit": func(_ *wire.Trade, d *TradeDetails) {
				d.OfflinePairing = &OfflinePairing{LimitSats: "0", Operation: "other"}
			},
			"seller":                 func(t *wire.Trade, _ *TradeDetails) { t.MakerRole = "seller" },
			"payment":                func(_ *wire.Trade, d *TradeDetails) { d.PaymentReadyAt = cutoff - 1 },
			"original authorization": func(_ *wire.Trade, d *TradeDetails) { d.TakerConsent = match(p) },
		} {
			invalid, changed := next, details
			change(&invalid, &changed)
			if _, ok := AutomaticTimeout(invalid, changed, cutoff); ok {
				t.Fatalf("accepted paired timeout with changed %s", name)
			}
		}
	})
	t.Run("conflicted offline approval", func(t *testing.T) {
		next, details := trade, d
		next.Revision = "9"
		details.OfflinePairing = &OfflinePairing{LimitSats: "110000"}
		if CanRecoverOfflinePairing(trade, details) {
			t.Fatal("admitted automatic sale without an alternate signature")
		}
		if _, ok := AutomaticTimeout(next, details, d.FundingDeadline); ok {
			t.Fatal("ordinary consent reused for another revision")
		}
		alternate := consent.Command
		alternate.ExpectedRevision = next.Revision
		fallback := sign(alternate)
		payload := p
		approval := *p.TimeoutReturn
		approval.ConflictSignature = fallback.Signature
		payload.TimeoutReturn = &approval
		details.TakerConsent = match(payload)
		listing := trade
		listing.Revision = c.ExpectedRevision
		if !CanRecoverOfflinePairing(listing, details) {
			t.Fatal("failed to verify both return signatures before committing the match")
		}
		// Signing the match envelope again must not legitimize a missing
		// or replayed detached authorization for either revision.
		for _, wrong := range []TimeoutReturnApproval{
			{ID: approval.ID, ConflictSignature: fallback.Signature},
			{ID: approval.ID, Signature: fallback.Signature, ConflictSignature: consent.Signature},
			{ID: approval.ID, Signature: consent.Signature, ConflictSignature: consent.Signature},
		} {
			changed, invalid := payload, details
			changed.TimeoutReturn = &wrong
			invalid.TakerConsent = match(changed)
			if CanRecoverOfflinePairing(listing, invalid) {
				t.Fatal("accepted missing or replayed timeout authorization")
			}
		}
		if got, ok := AutomaticTimeout(next, details, d.FundingDeadline); !ok || got.Command != alternate || got.Signature != fallback.Signature {
			t.Fatal("missing separately signed return after manual fallback")
		}
		details.OfflinePairing.Operation = "still active"
		if got, ok := offlineTimeout(trade, details); !ok || got.Command != consent.Command || got.Signature != consent.Signature {
			t.Fatal("timeout spend must use the original matched revision")
		}
		maturity := details.LatestMatchAt + details.DirectFunding.FundingWindow
		if _, err := authority.PrepareOfflineTimeout(t.Context(), trade, details, maturity-1); err == nil {
			t.Fatal("accepted timeout before the publication bond matured")
		}
		if _, err := authority.PrepareOfflineTimeout(t.Context(), trade, details, maturity); err == nil {
			t.Fatal("accepted timeout without a saved pairing")
		}
		if _, ok := AutomaticTimeout(next, details, d.FundingDeadline); ok {
			t.Fatal("active sale approval accepted a conflict return")
		}
		details.OfflinePairing = nil
		if CanRecoverOfflinePairing(trade, details) {
			t.Fatal("admitted automatic funding on an ordinary listing")
		}
		if _, ok := AutomaticTimeout(next, details, d.FundingDeadline); ok {
			t.Fatal("ordinary match accepted a conflict return")
		}
	})
	for name, change := range map[string]func(*wire.Trade, *TradeDetails){
		"changed revision":     func(t *wire.Trade, _ *TradeDetails) { t.Revision = "9" },
		"different generation": func(_ *wire.Trade, d *TradeDetails) { d.Generation = "changed" },
		"different original inputs": func(_ *wire.Trade, d *TradeDetails) {
			d.Locks = []Lock{{Role: "maker_bond", Txid: "other"}, d.Locks[1]}
		},
		"funding pending": func(_ *wire.Trade, d *TradeDetails) { d.Funding = map[string]Funding{actor: {}} },
		"already paired":  func(_ *wire.Trade, d *TradeDetails) { d.MakerBondPaired = true },
		"payment ready":   func(_ *wire.Trade, d *TradeDetails) { d.PaymentReadyAt = d.MatchedAt + 1 },
		"pending pairing": func(_ *wire.Trade, d *TradeDetails) { d.Outcome = "pairing" },
		"invalid signature": func(_ *wire.Trade, d *TradeDetails) {
			s := *d.TakerConsent
			s.Signature = strings.Repeat("0", 128)
			d.TakerConsent = &s
		},
		"no authorization": func(_ *wire.Trade, d *TradeDetails) {
			payload := p
			payload.TimeoutReturn = nil
			d.TakerConsent = match(payload)
		},
		"altered payout": func(_ *wire.Trade, d *TradeDetails) {
			payload := p
			payload.Payout = &Submission{SignedArkTx: "changed"}
			d.TakerConsent = match(payload)
		},
	} {
		t.Run(name, func(t *testing.T) {
			next, details := trade, d
			change(&next, &details)
			if _, ok := AutomaticTimeout(next, details, d.FundingDeadline); ok {
				t.Fatal("authorized unsafe return")
			}
		})
	}
}
