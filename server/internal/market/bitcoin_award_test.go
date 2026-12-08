package market

import (
	"bytes"
	"testing"

	"arket/server/internal/deployment"
	"github.com/btcsuite/btcd/btcutil"
)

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
