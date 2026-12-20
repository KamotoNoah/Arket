package market

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"arket/server/internal/wire"
	"arket/server/test/walletfixture"
	btcwire "github.com/btcsuite/btcd/wire"
)

func TestContractExitDelay(t *testing.T) {
	trade := wire.Trade{MakerRole: "buyer"}
	d := testEscrowParticipants(t)
	d.DirectFunding.FundingWindow, d.LatestMatchAt = DefaultFundingWindow, 1800000000
	for _, tc := range []struct {
		seconds int64
		valid   bool
	}{
		{-512, false}, {0, false}, {511, false}, {512, true}, {513, false},
		{65535 * 512, true}, {65536 * 512, false}, {1<<32 + 512, false},
	} {
		for _, paired := range []bool{false, true} {
			d.Delay, d.MakerBondPaired = tc.seconds, paired
			if _, err := Contract(trade, d, "maker_bond"); (err == nil) != tc.valid {
				t.Errorf("paired=%t delay=%d: expected valid=%t, got %v", paired, d.Delay, tc.valid, err)
			}
		}
	}
}

func TestCompiledPayoutComparison(t *testing.T) {
	output := func(value int64, tag byte) *btcwire.TxOut {
		return btcwire.NewTxOut(value, append([]byte{0x51, 0x20}, bytes.Repeat([]byte{tag}, 32)...))
	}
	prevout := output(5000, 1)
	lock := Lock{Value: prevout.Value, Script: hex.EncodeToString(prevout.PkScript)}
	payouts := []*btcwire.TxOut{output(104000, 2), output(5000, 3), output(1000, 4)}
	tx := btcwire.NewMsgTx(3)
	tx.TxIn = []*btcwire.TxIn{{Sequence: 0xffffffff}, {Sequence: 0xffffffff}}
	tx.TxOut = append(slices.Clone(payouts), btcwire.NewTxOut(0, []byte{0x51, 2, 0x4e, 0x73}))
	for _, release := range []bool{false, true} {
		if !matchesPayoutInput(prevout, lock, release) || matchesPayoutInput(nil, lock, release) ||
			matchesPayoutInput(output(4999, 1), lock, release) || matchesPayoutInput(output(5000, 2), lock, release) {
			t.Errorf("release=%t: checkpoint must spend the exact contribution", release)
		}
		if !matchesCooperativeTx(tx) || !matchesPayoutOutputs(tx, payouts, release) {
			t.Fatalf("release=%t: rejected exact payout", release)
		}
		for name, change := range map[string]func(*btcwire.MsgTx){
			"version":         func(v *btcwire.MsgTx) { v.Version-- },
			"locktime":        func(v *btcwire.MsgTx) { v.LockTime++ },
			"missing inputs":  func(v *btcwire.MsgTx) { v.TxIn = nil },
			"maker sequence":  func(v *btcwire.MsgTx) { v.TxIn[0].Sequence-- },
			"taker sequence":  func(v *btcwire.MsgTx) { v.TxIn[1].Sequence-- },
			"buyer amount":    func(v *btcwire.MsgTx) { v.TxOut[0].Value-- },
			"seller program":  func(v *btcwire.MsgTx) { v.TxOut[1].PkScript[2]++ },
			"fee":             func(v *btcwire.MsgTx) { v.TxOut[2].Value++ },
			"recipient order": func(v *btcwire.MsgTx) { v.TxOut[0], v.TxOut[1] = v.TxOut[1], v.TxOut[0] },
			"missing payout":  func(v *btcwire.MsgTx) { v.TxOut = v.TxOut[1:] },
			"extra payout":    func(v *btcwire.MsgTx) { v.TxOut = slices.Insert(v.TxOut, 3, v.TxOut[2]) },
			"anchor amount":   func(v *btcwire.MsgTx) { v.TxOut[3].Value++ },
			"anchor program":  func(v *btcwire.MsgTx) { v.TxOut[3].PkScript[3]++ },
		} {
			changed := tx.Copy()
			change(changed)
			if matchesCooperativeTx(changed) && matchesPayoutOutputs(changed, payouts, release) {
				t.Errorf("release=%t: accepted changed %s", release, name)
			}
		}
	}

	// Only a sale requires two inputs, three payouts and v1 programs, even
	// when the proposed amounts and scripts match the supplied terms.
	oneInput, fewerOutputs, otherVersion := tx.Copy(), tx.Copy(), tx.Copy()
	oneInput.TxIn = oneInput.TxIn[:1]
	fewerOutputs.TxOut = fewerOutputs.TxOut[1:]
	otherVersion.TxOut[1].PkScript[0] = 0
	for name, v := range map[string]*btcwire.MsgTx{"one input": oneInput, "two payouts": fewerOutputs, "v0 payout": otherVersion} {
		expected := v.TxOut[:len(v.TxOut)-1]
		if matchesPayoutOutputs(v, expected, true) || !matchesPayoutOutputs(v, expected, false) {
			t.Errorf("incorrect sale constraint for %s", name)
		}
	}
	prevout.PkScript[0] = 0
	lock.Script = hex.EncodeToString(prevout.PkScript)
	if matchesPayoutInput(prevout, lock, true) || !matchesPayoutInput(prevout, lock, false) {
		t.Error("incorrect sale constraint for a v0 checkpoint prevout")
	}
}

func TestContractRequiresIndependentKeys(t *testing.T) {
	trade := wire.Trade{MakerRole: "seller"}
	for _, paired := range []bool{false, true} {
		d := testEscrowParticipants(t)
		d.DirectFunding = wire.DirectFundingTerms{FundingWindow: DefaultFundingWindow}
		d.LatestMatchAt, d.MakerBondPaired = 1800000000, paired
		if _, err := Contract(trade, d, "maker_bond"); err != nil {
			t.Fatal(err)
		}
		keys := []*string{&d.Operator, &d.Arbiter, &d.Maker.Key}
		if paired {
			keys = append(keys, &d.Taker.Key)
		}
		for i, key := range keys {
			original := *key
			for j, other := range keys[:i] {
				for _, alias := range []string{*other, strings.ToUpper(*other)} {
					*key = alias
					if _, err := Contract(trade, d, "maker_bond"); err == nil {
						t.Errorf("paired=%t accepted one key for roles %d and %d", paired, i, j)
					}
				}
			}
			*key = original
		}
	}
}

func TestCompiledContractParity(t *testing.T) {
	walletfixture.RequireNode(t)
	raw, err := walletfixture.Command(t.Context(), `import {contractVectors} from "./web/test/contract-vectors.ts"; console.log(JSON.stringify(await contractVectors()));`).CombinedOutput()
	if err != nil {
		t.Fatalf("compile and verify wallet contracts: %v\n%s", err, raw)
	}
	var vectors struct {
		Keys     [4]string
		CodeHash string
		Cases    []struct {
			Maker, Role        string
			Seconds, PenaltyAt int64
			Paired             bool
			Leaves             []string
			Output             string
		}
	}
	if err := json.Unmarshal(raw, &vectors); err != nil || vectors.CodeHash != releaseCodeHash || len(vectors.Cases) != 50 {
		t.Fatalf("invalid compiler vectors: %v\n%s", err, raw)
	}
	for _, c := range vectors.Cases {
		trade := wire.Trade{MakerRole: wire.TradeMakerRole(c.Maker)}
		maker, taker := vectors.Keys[0], vectors.Keys[1]
		if c.Maker == "seller" {
			maker, taker = taker, maker
		}
		d := TradeDetails{
			Maker: Participant{Key: maker}, Taker: &Participant{Key: taker},
			Arbiter: vectors.Keys[2], Operator: vectors.Keys[3], Delay: c.Seconds, MakerBondPaired: c.Paired,
		}
		if c.PenaltyAt != 0 {
			d.DirectFunding = wire.DirectFundingTerms{FundingWindow: MinFundingWindow}
			d.LatestMatchAt = c.PenaltyAt - MinFundingWindow
		}
		tree, err := Contract(trade, d, c.Role)
		if err != nil {
			t.Fatal(err)
		}
		leaves, err := tree.Encode()
		if err != nil || !slices.Equal(leaves, c.Leaves) {
			t.Fatalf("leaf mismatch for %s/%s/%t/%d/%d: %v, %v", c.Maker, c.Role, c.Paired, c.Seconds, c.PenaltyAt, leaves, err)
		}
		output, err := ContractScript(trade, d, c.Role)
		if err != nil || hex.EncodeToString(output) != c.Output {
			t.Fatalf("output mismatch for %d/%d: %x, %v", c.Seconds, c.PenaltyAt, output, err)
		}
	}
}
