package market

import (
	"testing"

	"arket/server/internal/wire"
)

func TestTakeContributionTargetsDoNotRequireASettlementOutpoint(t *testing.T) {
	pub := func() string {
		a, err := NewAuthority("")
		if err != nil {
			t.Fatal(err)
		}
		return a.PublicKey
	}
	d := TradeDetails{Operator: pub(), Arbiter: pub(), Maker: Participant{Key: pub()}, Taker: &Participant{Key: pub()}, Delay: 2048}
	candidate := wire.Trade{PrincipalSats: "20000", TakerBondSats: "1000", MakerRole: "seller"}
	buyer, err := takeContributionTargets(candidate, d)
	if err != nil || len(buyer) != 1 || buyer[0].Role != "taker_bond" || buyer[0].Value != 1000 || buyer[0].Txid != "" || !ValidKey(buyer[0].Script[4:]) {
		t.Fatalf("buyer taker needs one exact bond output: %v", err)
	}
	candidate.MakerRole = "buyer"
	seller, err := takeContributionTargets(candidate, d)
	if err != nil || len(seller) != 2 || seller[0].Role != "taker_bond" || seller[0].Value != 1000 || seller[1].Role != "principal" || seller[1].Value != 20000 || seller[1].Txid != "" || !ValidKey(seller[1].Script[4:]) {
		t.Fatalf("seller taker needs separate bond and principal outputs: %v", err)
	}
}
