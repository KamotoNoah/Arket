package market

import (
	"arket/server/internal/deployment"
	"arket/server/internal/wire"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	arklib "github.com/arkade-os/arkd/pkg/ark-lib"
	"github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/btcsuite/btcd/btcec/v2"
	"strings"
	"testing"
)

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
	trade := wire.Trade{Id: "trade", State: "refunding", Maker: maker.Actor, MakerRole: "seller", Taker: &taker.Actor, MaximumSats: &max, MaximumFiatMinor: &fiatMax, FiatMinor: "5001", PrincipalSats: "100001"}
	d := TradeDetails{Arbiter: arb.PublicKey, Operator: operator.PublicKey, FeeAddress: platform.Address, Delay: 512, Maker: maker, Taker: &taker, Window: 86400, MatchedAt: 1800000000, LatestMatchAt: 1800000600, Outcome: "early_refund", DirectFunding: &wire.DirectFundingTerms{FundingWindow: 7200}, EarlyCancellation: &EarlyCancellation{MakerTimeout: true}}
	d.EarlyCancellation.Consent.Command.Actor = taker.Actor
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
	t.Run("unmatched expiry returns only the full deposit", func(t *testing.T) {
		listing, terms := trade, d
		pub, secret, err := ed25519.GenerateKey(nil)
		if err != nil {
			t.Fatal(err)
		}
		listing.Maker = hex.EncodeToString(pub)
		listing.Taker = nil
		listing.State = "listed"
		terms.Maker.Actor = listing.Maker
		terms.Taker = nil
		terms.Outcome = ""
		terms.PublicUntil = terms.LatestMatchAt
		terms.Generation = "421f691a-3964-42f0-862e-f424d3f0b9ec"
		terms.MatchedAt = 0
		terms.MatchProof = nil
		terms.EarlyCancellation = nil
		payload, err := json.Marshal(TradePayload{Person: &terms.Maker, Generation: terms.Generation, DirectFunding: terms.DirectFunding, LatestMatchAt: terms.LatestMatchAt})
		if err != nil {
			t.Fatal(err)
		}
		c := wire.TradeCommand{Actor: listing.Maker, TradeId: listing.Id, Action: "draft", Network: Network, Coordinator: Coordinator, Payload: string(payload)}
		terms.MakerConsent = wire.SignedTradeCommand{Command: c, Signature: hex.EncodeToString(ed25519.Sign(secret, TradeCommandBytes(c)))}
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
	final, err := operator.Identity.SignTransaction(ctx, p.ArkTx, nil)
	if err != nil {
		t.Fatal(err)
	}
	signedCP, err := operator.Identity.SignTransaction(ctx, p.Checkpoint, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = arb.FinishMakerPenalty(ctx, *p, final, []string{signedCP}); err != nil {
		t.Fatal(err)
	}
	if _, err = arb.FinishMakerPenalty(ctx, *p, final, []string{p.Checkpoint}); err == nil {
		t.Fatal("unsigned checkpoint accepted")
	}
	d.LatestMatchAt++
	if _, err = arb.PrepareMakerPenalty(ctx, trade, d); err == nil {
		t.Fatal("retimed bond accepted")
	}
}
