package market

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"

	"arket/server/internal/deployment"
	"arket/server/internal/wire"
	arklib "github.com/arkade-os/arkd/pkg/ark-lib"
	"github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/txscript"
)

// Sign the same commands that a published offer and a funded take retain.
// The closure keeps both identities fixed for tests of mismatched consent.
func penaltySigners(t *testing.T, tr *wire.Trade, d *TradeDetails) func(wire.Trade, *TradeDetails) {
	t.Helper()
	newSigner := func(person *Participant) ed25519.PrivateKey {
		public, secret, err := ed25519.GenerateKey(nil)
		if err != nil {
			t.Fatal(err)
		}
		person.Actor = hex.EncodeToString(public)
		return secret
	}
	maker, taker := newSigner(&d.Maker), newSigner(d.Taker)
	tr.Maker, tr.Taker = d.Maker.Actor, &d.Taker.Actor
	d.FundingDeadline = d.MatchedAt + d.DirectFunding.FundingWindow
	return func(tr wire.Trade, d *TradeDetails) {
		sign := func(secret ed25519.PrivateKey, action wire.TradeCommandAction, p TradePayload) wire.SignedTradeCommand {
			b, err := json.Marshal(p)
			if err != nil {
				t.Fatal(err)
			}
			c := wire.TradeCommand{
				CommandId: "bfe28a96-bfe7-49b9-9ccb-b25501f61158", TradeId: tr.Id,
				Actor: hex.EncodeToString(secret.Public().(ed25519.PublicKey)), Action: action,
				Network: Network, Coordinator: Coordinator, ExpectedRevision: "1", Payload: string(b),
			}
			return wire.SignedTradeCommand{Command: c, Signature: hex.EncodeToString(ed25519.Sign(secret, TradeCommandBytes(c)))}
		}
		terms := TradePayload{
			Generation: d.Generation, Policy: tr.PolicyId, Economics: tr.Economics,
			DirectFunding: &d.DirectFunding, LatestMatchAt: d.LatestMatchAt, Currency: tr.FiatCurrency,
			Person: &d.Maker, MakerRole: string(tr.MakerRole), MinimumFiat: d.MinimumFiat,
			Principal: *tr.MaximumSats, Fiat: *tr.MaximumFiatMinor,
		}
		d.MakerConsent = sign(maker, "draft", terms)
		terms.Person, terms.Principal, terms.Fiat = d.Taker, tr.PrincipalSats, tr.FiatMinor
		terms.MakerRole, terms.MinimumFiat = "", ""
		accepted := sign(taker, "match", terms)
		d.TakerConsent = &accepted
		claim := TradePayload{Generation: d.Generation, PreviousState: "matched", MakerTimeout: true, Locks: d.Locks}
		d.EarlyCancellation = &EarlyCancellation{MakerTimeout: true, Consent: sign(taker, "cancel_early", claim)}
	}
}

func TestMakerPenaltySplitAndOperatorReply(t *testing.T) {
	ctx := t.Context()
	arb, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	operator, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	op, _ := Key(operator.PublicKey)
	newPerson := func(actor string) Participant {
		key, err := btcec.NewPrivateKey()
		if err != nil {
			t.Fatal(err)
		}
		addr, err := (&arklib.Address{HRP: deployment.ArkHRP, Signer: op, VtxoTapKey: key.PubKey()}).EncodeV0()
		if err != nil {
			t.Fatal(err)
		}
		return Participant{Actor: actor, Key: hex.EncodeToString(key.PubKey().SerializeCompressed()[1:]), Address: addr}
	}
	maker, taker, platform := newPerson("maker"), newPerson("taker"), newPerson("platform")
	unroll, err := (&script.CSVMultisigClosure{MultisigClosure: script.MultisigClosure{PubKeys: []*btcec.PublicKey{op}}, Locktime: arklib.RelativeLocktime{Type: arklib.LocktimeTypeSecond, Value: 512}}).Script()
	if err != nil {
		t.Fatal(err)
	}
	arb.CheckpointScript = hex.EncodeToString(unroll)
	max := "200000"
	fiatMax := "10000"
	trade := wire.Trade{Id: "821f691a-3964-42f0-862e-f424d3f0b9ec", PolicyId: PolicyID, FiatCurrency: "USD", State: "refunding", Maker: maker.Actor, MakerRole: "seller", Taker: &taker.Actor, MaximumSats: &max, MaximumFiatMinor: &fiatMax, FiatMinor: "5001", PrincipalSats: "100001"}
	d := TradeDetails{Reserve: EscrowReserve, Generation: "421f691a-3964-42f0-862e-f424d3f0b9ec", MinimumFiat: "2500", Arbiter: arb.PublicKey, Operator: operator.PublicKey, FeeAddress: platform.Address, Delay: 512, Maker: maker, Taker: &taker, PaymentMethod: "ach", PaymentOptions: []PaymentOption{{Method: "ach", Class: SpeedStandard, Seconds: 86400}}, MatchedAt: 1800000000, LatestMatchAt: 1800000600, Outcome: "early_refund", DirectFunding: wire.DirectFundingTerms{FundingWindow: 7200}}
	sign := penaltySigners(t, &trade, &d)
	match, err := arb.SignMatch(ctx, trade.Id, d)
	if err != nil {
		t.Fatal(err)
	}
	d.MatchProof = &match
	pk, err := ContractScript(trade, d, "maker_bond")
	if err != nil {
		t.Fatal(err)
	}
	d.Locks = []Lock{{Role: "maker_bond", Txid: strings.Repeat("1", 64), Vout: 2, Value: 10000, Script: hex.EncodeToString(pk)}}
	sign(trade, &d)
	t.Run("offline seller timeout reveals the alternate path without spending the sale", func(t *testing.T) {
		listing, terms := trade, d
		listing.MinimumSats, listing.FiatMinor = &max, fiatMax
		terms.MinimumFiat, terms.Maker.PayoutKey = fiatMax, platform.Key
		terms.OfflinePairing = &OfflinePairing{LimitSats: "220000"}
		terms.Locks = []Lock{d.Locks[0]}
		terms.Locks[0].Vout = 0
		sign(listing, &terms)
		script, err := ContractScript(listing, terms, "maker_bond")
		if err != nil {
			t.Fatal(err)
		}
		terms.Locks[0].Script = hex.EncodeToString(script)
		sign(listing, &terms)
		claim, err := arb.PrepareMakerPenalty(ctx, listing, terms)
		if err != nil {
			t.Fatal(err)
		}
		packet, err := ParsePSBT(claim.ArkTx)
		if err != nil {
			t.Fatal(err)
		}
		query, err := ParsePSBT(claim.Proof)
		if err != nil || len(packet.Inputs) != 1 || len(query.Inputs) != 2 || len(query.Inputs[0].Unknowns) != 0 ||
			verifyOfflineTweaks(listing, terms, packet, query) != nil {
			t.Fatal("incorrect timeout tweak or input scope", err)
		}
		if len(packet.UnsignedTx.TxOut) != 3 || packet.UnsignedTx.TxOut[2].Value != 0 {
			t.Fatal("full sale timeout must pay only the taker and platform plus the anchor")
		}
		for i, destination := range []string{terms.Taker.Address, terms.FeeAddress} {
			want, err := AddressScript(destination, terms.Operator)
			got := packet.UnsignedTx.TxOut[i]
			if err != nil || string(got.PkScript) != string(want) || got.Value != 5000 {
				t.Fatalf("automatic sale changed timeout output %d", i)
			}
		}
		query.Inputs[1].Unknowns = nil
		if verifyOfflineTweaks(listing, terms, packet, query) == nil {
			t.Fatal("accepted a missing lookup tweak")
		}
	})
	t.Run("unmatched expiry returns only the full deposit", func(t *testing.T) {
		listing, terms := trade, d
		listing.Taker = nil
		listing.State = "listed"
		terms.TakerConsent = nil
		terms.Taker = nil
		terms.Outcome = ""
		terms.PublicUntil = terms.LatestMatchAt
		terms.FundingDeadline = 0
		terms.MatchedAt = 0
		terms.MatchProof = nil
		terms.EarlyCancellation = nil
		maturity := terms.LatestMatchAt + terms.DirectFunding.FundingWindow
		if _, err := arb.PrepareExpiredReturn(ctx, listing, terms, maturity-1); err == nil {
			t.Fatal("authorized before maturity")
		}
		claim, err := arb.PrepareExpiredReturn(ctx, listing, terms, maturity)
		if err != nil {
			t.Fatal(err)
		}
		packet, err := ParsePSBT(claim.ArkTx)
		if err != nil {
			t.Fatal(err)
		}
		checkpoint, err := ParsePSBT(claim.Checkpoint)
		if err != nil || claim.At != maturity || int64(packet.UnsignedTx.LockTime) != maturity || int64(checkpoint.UnsignedTx.LockTime) != maturity {
			t.Fatal("unmatched return does not enforce the signed bond maturity", err)
		}
		recipient, _ := AddressScript(terms.Maker.Address, terms.Operator)
		outputs := packet.UnsignedTx.TxOut
		if len(outputs) != 2 || outputs[0].Value != terms.Locks[0].Value || string(outputs[0].PkScript) != string(recipient) || outputs[1].Value != 0 {
			t.Fatal("wrong return")
		}
		terms.Maker.Address = platform.Address
		if _, err := arb.PrepareExpiredReturn(ctx, listing, terms, maturity); err == nil {
			t.Fatal("accepted changed destination")
		}
	})
	p, err := arb.PrepareMakerPenalty(ctx, trade, d)
	if err != nil {
		t.Fatal(err)
	}
	tx, err := ParsePSBT(p.ArkTx)
	if err != nil {
		t.Fatal(err)
	}
	cp, err := ParsePSBT(p.Checkpoint)
	if err != nil {
		t.Fatal(err)
	}
	if tx.UnsignedTx.LockTime != uint32(p.At) || cp.UnsignedTx.LockTime != uint32(p.At) || cp.UnsignedTx.TxIn[0].PreviousOutPoint.Index != 2 {
		t.Fatal("incorrect timelock or input")
	}
	for i, row := range []struct {
		address string
		value   int64
	}{{taker.Address, 2501}, {platform.Address, 2500}, {maker.Address, 4999}} {
		pk, err := AddressScript(row.address, d.Operator)
		if err != nil || string(tx.UnsignedTx.TxOut[i].PkScript) != string(pk) || tx.UnsignedTx.TxOut[i].Value != row.value {
			t.Fatalf("wrong output %d", i)
		}
	}
	t.Run("penalty requires the exact schedule and amounts signed by both traders", func(t *testing.T) {
		config := DefaultEconomics()
		config.MinSats, config.SlashBps, config.SlashPlatformBps = 50_000, 6000, 4000
		custom, signed := trade, d
		custom.Economics = &config
		sign(custom, &signed)
		prepared, err := arb.PrepareMakerPenalty(ctx, custom, signed)
		if err != nil {
			t.Fatal(err)
		}
		packet, err := ParsePSBT(prepared.ArkTx)
		if err != nil {
			t.Fatal(err)
		}
		for i, want := range []int64{1801, 1200, 6999} {
			if got := packet.UnsignedTx.TxOut[i].Value; got != want {
				t.Fatalf("output %d: got %d, want %d", i, got, want)
			}
		}
		for name, change := range map[string]func(*wire.Trade, *TradeDetails){
			"omit schedule":                   func(tr *wire.Trade, _ *TradeDetails) { tr.Economics = nil },
			"slash":                           func(tr *wire.Trade, _ *TradeDetails) { tr.Economics.SlashBps++ },
			"split":                           func(tr *wire.Trade, _ *TradeDetails) { tr.Economics.SlashPlatformBps++ },
			"maker signed different schedule": func(_ *wire.Trade, terms *TradeDetails) { terms.MakerConsent = d.MakerConsent },
			"taker signed different schedule": func(_ *wire.Trade, terms *TradeDetails) { terms.TakerConsent = d.TakerConsent },
			"forged maker signature":          func(_ *wire.Trade, terms *TradeDetails) { terms.MakerConsent.Signature = d.MakerConsent.Signature },
			"forged taker signature": func(_ *wire.Trade, terms *TradeDetails) {
				bad := *terms.TakerConsent
				bad.Signature = d.TakerConsent.Signature
				terms.TakerConsent = &bad
			},
			"maximum fiat":                        func(tr *wire.Trade, _ *TradeDetails) { value := "9999"; tr.MaximumFiatMinor = &value },
			"maximum sats with same rounded bond": func(tr *wire.Trade, _ *TradeDetails) { value := "199999"; tr.MaximumSats = &value },
			"selected fiat":                       func(tr *wire.Trade, _ *TradeDetails) { tr.FiatMinor = "5000" },
			"selected sats":                       func(tr *wire.Trade, _ *TradeDetails) { tr.PrincipalSats = "100000" },
			"claim input":                         func(_ *wire.Trade, terms *TradeDetails) { terms.Locks = []Lock{terms.Locks[0]}; terms.Locks[0].Vout++ },
		} {
			t.Run(name, func(t *testing.T) {
				tr, terms, changed := custom, signed, config
				tr.Economics = &changed
				change(&tr, &terms)
				if _, err := arb.PrepareMakerPenalty(ctx, tr, terms); err == nil {
					t.Fatal("unauthorized penalty accepted")
				}
			})
		}
		explicit := DefaultEconomics()
		legacy := trade
		legacy.Economics = &explicit
		if _, err := arb.PrepareMakerPenalty(ctx, legacy, d); err == nil {
			t.Fatal("changed legacy terms accepted")
		}
	})
	final, err := operator.Identity.SignTransaction(ctx, p.ArkTx, nil)
	if err != nil {
		t.Fatal(err)
	}
	signedCP, err := operator.Identity.SignTransaction(ctx, p.Checkpoint, nil)
	if err != nil {
		t.Fatal(err)
	}
	completed, err := arb.FinishMakerPenalty(ctx, *p, final, []string{signedCP})
	if err != nil {
		t.Fatal(err)
	}
	t.Run("the signed checkpoint enforces the publication timeout in Bitcoin Script", func(t *testing.T) {
		packet, err := ParsePSBT(completed)
		if err != nil {
			t.Fatal(err)
		}
		input := packet.Inputs[0]
		contract, err := Contract(trade, d, "maker_bond")
		if err != nil {
			t.Fatal(err)
		}
		shares := make(map[string][]byte)
		for _, sig := range input.TaprootScriptSpendSig {
			shares[hex.EncodeToString(sig.XOnlyPubKey)] = sig.Signature
		}
		spend := packet.UnsignedTx
		spend.TxIn[0].Witness, err = contract.Closures[offerTimeoutPath].Witness(input.TaprootLeafScript[0].ControlBlock, shares)
		if err != nil {
			t.Fatal(err)
		}
		prev := txscript.NewCannedPrevOutputFetcher(pk, d.Locks[0].Value)
		execute := func() error {
			engine, err := txscript.NewEngine(pk, spend, 0, txscript.StandardVerifyFlags, nil,
				txscript.NewTxSigHashes(spend, prev), d.Locks[0].Value, prev)
			if err != nil {
				t.Fatal(err)
			}
			return engine.Execute()
		}
		if err := execute(); err != nil {
			t.Fatalf("mature checkpoint: %v", err)
		}
		// Require the locktime error specifically. A signature mismatch after
		// changing the transaction would not prove the timeout was enforced.
		spend.LockTime--
		if err := execute(); !txscript.IsErrorCode(err, txscript.ErrUnsatisfiedLockTime) {
			t.Fatalf("one second before maturity: %v", err)
		}
	})
	if _, err = arb.FinishMakerPenalty(ctx, *p, final, []string{p.Checkpoint}); err == nil {
		t.Fatal("unsigned checkpoint accepted")
	}
	d.LatestMatchAt++
	if _, err = arb.PrepareMakerPenalty(ctx, trade, d); err == nil {
		t.Fatal("retimed bond accepted")
	}
}
