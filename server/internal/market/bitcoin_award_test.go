package market

import (
	"bytes"
	"math"
	"testing"

	"arket/server/internal/deployment"
	"github.com/btcsuite/btcd/btcutil"
)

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
