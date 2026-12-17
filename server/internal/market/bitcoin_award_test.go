package market

import (
	"bytes"
	"math"
	"testing"

	"arket/server/internal/deployment"
	"arket/server/internal/wire"
	arklib "github.com/arkade-os/arkd/pkg/ark-lib"
	"github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/btcsuite/btcd/btcutil"
)

func TestBitcoinRulingLeaf(t *testing.T) {
	d := testEscrowParticipants(t)
	d.MakerBondPaired = true
	arbiter, _ := Key(d.Arbiter)
	for _, maker := range []wire.TradeMakerRole{"buyer", "seller"} {
		trade := wire.Trade{MakerRole: maker}
		for _, executor := range []string{"buyer", "seller"} {
			d.Executor = executor
			raw, err := bitcoinRulingLeaf(trade, d)
			if err != nil {
				t.Fatal(err)
			}
			peer, _ := Key(Person(trade, d, executor).Key)
			var leaf script.CSVMultisigClosure
			ok, err := leaf.Decode(raw)
			if err != nil || !ok || leaf.Locktime.Type != arklib.LocktimeTypeSecond || int64(leaf.Locktime.Value) != d.Delay ||
				len(leaf.PubKeys) != 2 || !leaf.PubKeys[0].IsEqual(peer) || !leaf.PubKeys[1].IsEqual(arbiter) {
				t.Fatalf("wrong Bitcoin ruling leaf for maker %s and executor %s: %v", maker, executor, err)
			}
		}
	}
	trade := wire.Trade{MakerRole: "buyer"}
	for _, executor := range []string{"", "either", "maker"} {
		d.Executor = executor
		if _, err := bitcoinRulingLeaf(trade, d); err == nil {
			t.Errorf("accepted executor %q", executor)
		}
	}
	d.Executor, d.MakerBondPaired = "buyer", false
	d.DirectFunding.FundingWindow, d.LatestMatchAt = DefaultFundingWindow, 1800000000
	if _, err := bitcoinRulingLeaf(trade, d); err == nil {
		t.Fatal("accepted a Bitcoin ruling on an unpaired publication bond")
	}
}

func TestBitcoinSettlementFeeLimit(t *testing.T) {
	for _, tc := range []struct {
		ancestors, payout, budget int64
		valid                     bool
	}{
		{0, 100_000, 100_000, true},
		{90_000, 10_000, 30_000, true}, // 70,000 fixed root fees already in the subtotal
		{90_000, 10_001, 30_000, false},
		{0, 100_001, 100_000, false},
		{1, math.MaxInt64, 100_000, false},
		{math.MaxInt64, 1, 100_000, false},
		{-1, 1, 100_000, false},
		{1, 0, 100_000, false},
	} {
		p := BitcoinSettlement{FeeSats: tc.payout, Ancestors: &BitcoinAncestorFees{FeeSats: tc.ancestors}}
		p.Ancestors.Budget.Limit = tc.budget
		if p.withinFeeLimit() != tc.valid {
			t.Errorf("wrong settlement fee decision for %+v", tc)
		}
	}
}

func TestBitcoinAwardAddressUsesDeploymentNetwork(t *testing.T) {
	key := bytes.Repeat([]byte{1}, 32)
	for _, network := range []string{"mainnet", "mutinynet"} {
		params, _ := deployment.BitcoinNetwork(network)
		addr, err := btcutil.NewAddressTaproot(key, params)
		if err != nil {
			t.Fatal(err)
		}
		script, err := bitcoinAwardScript(addr.EncodeAddress())
		if network == Network {
			if err != nil || !bytes.Equal(script, append([]byte{0x51, 0x20}, key...)) {
				t.Fatal("wrong payout script", err)
			}
		} else if err == nil {
			t.Fatal("accepted a payout address from another network")
		}
	}
}
