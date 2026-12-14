package market

import (
	"encoding/hex"
	"slices"
	"strings"
	"testing"

	"arket/server/internal/wire"
)

func testEscrowParticipants(t *testing.T) TradeDetails {
	t.Helper()
	pub := func() string {
		a, err := NewAuthority("")
		if err != nil {
			t.Fatal(err)
		}
		return a.PublicKey
	}
	return TradeDetails{Operator: pub(), Arbiter: pub(), Maker: Participant{Key: pub()}, Taker: &Participant{Key: pub()}, Delay: 2048}
}

func TestTakeContributionTargetsDoNotRequireASettlementOutpoint(t *testing.T) {
	d := testEscrowParticipants(t)
	candidate := wire.Trade{PrincipalSats: "20000", TakerBondSats: "1000", MakerRole: "seller"}
	buyer, err := takeContributionTargets(candidate, d)
	if err != nil || len(buyer) != 1 || buyer[0].Role != "taker_bond" || buyer[0].Value != 1000 || buyer[0].Txid != "" || !ValidKey(buyer[0].Script[4:]) {
		t.Fatalf("buyer taker needs one exact bond output: %v", err)
	}
	candidate.MakerRole = "buyer"
	seller, err := takeContributionTargets(candidate, d)
	if err != nil || len(seller) != 1 || seller[0].Role != "taker_bond" || seller[0].Value != 21000 || seller[0].Txid != "" || !ValidKey(seller[0].Script[4:]) {
		t.Fatalf("seller taker needs one combined bond and principal output: %v", err)
	}
}

func TestPairedEscrowHasTwoDistinctExactOutputs(t *testing.T) {
	for _, role := range []wire.TradeMakerRole{"buyer", "seller"} {
		t.Run(string(role), func(t *testing.T) {
			max := "110000"
			trade := wire.Trade{State: "matched", MakerRole: role, PrincipalSats: "100000", MaximumSats: &max, PolicyId: PolicyID}
			d := testEscrowParticipants(t)
			d.LatestMatchAt = 1800000000
			d.DirectFunding = &wire.DirectFundingTerms{FundingWindow: DefaultFundingWindow}
			if LockValue(trade, d, "maker_bond") != 5500 || LockValue(trade, d, "principal") != 0 || LockOwner(trade, "principal") != "" {
				t.Fatal("publication deposit is not isolated")
			}
			if _, err := ContractScript(trade, d, "principal"); err == nil {
				t.Fatal("economic allocation created an additional script")
			}
			script, err := ContractScript(trade, d, "maker_bond")
			if err != nil {
				t.Fatal(err)
			}
			d.Outcome = "pairing"
			d.Locks = []Lock{{Role: "maker_bond", Txid: strings.Repeat("1", 64), Value: 5500, Script: hex.EncodeToString(script)}}
			outputs, err := PayoutOutputs(trade, d)
			wantMaker, wantTaker := int64(5500), int64(105000)
			if role == "seller" {
				wantMaker, wantTaker = 105500, 5000
				if err := ValidatePayout(trade, d, Submission{}, ""); err == nil || !strings.Contains(err.Error(), "sale funding inputs") {
					t.Fatal("seller entered the publication-only pairing path")
				}
			}
			if err != nil || len(outputs) != 1 || outputs[0].Value != wantMaker {
				t.Fatalf("wrong maker replacement: %v", err)
			}
			take, err := takeContributionTargets(trade, d)
			if err != nil || len(take) != 1 || take[0].Value != wantTaker || take[0].Script != hex.EncodeToString(outputs[0].PkScript) {
				t.Fatalf("wrong taker target: %v", err)
			}
			d.Outcome = ""
			d.MakerBondPaired = true
			txid := strings.Repeat("a", 64)
			locks := []Lock{{Role: "maker_bond", Txid: txid, Value: wantMaker, Script: take[0].Script}, {Role: "taker_bond", Txid: txid, Vout: 1, Value: wantTaker, Script: take[0].Script}}
			if !validEscrows(trade, d, locks) {
				t.Fatal("two outputs in one renewal were rejected")
			}
			for name, change := range map[string]func([]Lock) []Lock{
				"missing":     func(v []Lock) []Lock { return v[:1] },
				"extra":       func(v []Lock) []Lock { return append(v, Lock{Role: "principal", Value: 100000}) },
				"duplicate":   func(v []Lock) []Lock { v[1].Vout = 0; return v },
				"swapped":     func(v []Lock) []Lock { v[0], v[1] = v[1], v[0]; return v },
				"shifted":     func(v []Lock) []Lock { v[0].Value--; v[1].Value++; return v },
				"publication": func(v []Lock) []Lock { v[0].Script = hex.EncodeToString(script); return v },
			} {
				if validEscrows(trade, d, change(slices.Clone(locks))) {
					t.Fatalf("accepted %s escrow", name)
				}
			}
		})
	}
}
