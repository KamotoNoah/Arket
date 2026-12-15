package market

import (
	"encoding/hex"
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"arket/server/internal/wire"
	"arket/server/test/walletfixture"
)

func TestContractRequiresIndependentKeys(t *testing.T) {
	trade := wire.Trade{MakerRole: "seller"}
	for _, paired := range []bool{false, true} {
		d := testEscrowParticipants(t)
		d.DirectFunding = &wire.DirectFundingTerms{FundingWindow: DefaultFundingWindow}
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
	raw, err := walletfixture.Command(t.Context(), `import {contractVectors} from "./web/test/contract-vectors.ts"; console.log(JSON.stringify(await contractVectors()));`).CombinedOutput()
	if err != nil {
		t.Fatalf("compile and verify wallet contracts: %v\n%s", err, raw)
	}
	var vectors struct {
		Keys  [4]string
		Cases []struct {
			Seconds, PenaltyAt int64
			Paired             bool
			Leaves             []string
			Output             string
		}
	}
	if err := json.Unmarshal(raw, &vectors); err != nil || len(vectors.Cases) != 9 {
		t.Fatalf("invalid compiler vectors: %v\n%s", err, raw)
	}
	trade := wire.Trade{MakerRole: "buyer"}
	for _, c := range vectors.Cases {
		d := TradeDetails{
			Maker: Participant{Key: vectors.Keys[0]}, Taker: &Participant{Key: vectors.Keys[1]},
			Arbiter: vectors.Keys[2], Operator: vectors.Keys[3], Delay: c.Seconds, MakerBondPaired: c.Paired,
		}
		if c.PenaltyAt != 0 {
			d.DirectFunding = &wire.DirectFundingTerms{FundingWindow: MinFundingWindow}
			d.LatestMatchAt = c.PenaltyAt - MinFundingWindow
		}
		tree, err := Contract(trade, d, "maker_bond")
		if err != nil {
			t.Fatal(err)
		}
		leaves, err := tree.Encode()
		if err != nil || !slices.Equal(leaves, c.Leaves) {
			t.Fatalf("leaf mismatch for %d/%d: %v, %v", c.Seconds, c.PenaltyAt, leaves, err)
		}
		output, err := ContractScript(trade, d, "maker_bond")
		if err != nil || hex.EncodeToString(output) != c.Output {
			t.Fatalf("output mismatch for %d/%d: %x, %v", c.Seconds, c.PenaltyAt, output, err)
		}
	}
}
