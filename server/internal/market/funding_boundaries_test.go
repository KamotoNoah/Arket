package market

import (
	"encoding/json"
	"strconv"
	"testing"

	"arket/server/internal/wire"
	"arket/server/test/walletfixture"
)

func TestWalletCoordinatorFundingBoundaries(t *testing.T) {
	walletfixture.RequireNode(t)
	cmd := walletfixture.Command(t.Context(), `import {fundingBoundaries} from './web/test/funding-boundaries.ts'; console.log(JSON.stringify(await fundingBoundaries()));`)
	raw, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("wallet boundaries: %v\n%s", err, raw)
	}
	var cases struct {
		Quotes []struct {
			Role, Rate, Amount string
			Maximum, Principal int64
			Outputs, Split     [3]int64
		}
		Coverage []struct {
			Action                               string
			Now, Window, Listed, Funding, Expiry int64
			Accepted                             bool
		}
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases.Quotes) < 100 || len(cases.Coverage) != 6 {
		t.Fatal("incomplete funding boundary matrix")
	}
	for _, c := range cases.Quotes {
		minimum, maximum := "22000", strconv.FormatInt(c.Maximum, 10)
		rate := wire.ExchangeRate{Currency: "USD", Rate: c.Rate}
		data, err := json.Marshal(TradeDetails{MinimumFiat: minimum, Rate: wire.ExchangeRate{Currency: "USD", Rate: "1000000"}, AcceptedRate: &rate})
		if err != nil {
			t.Fatal(err)
		}
		details := string(data)
		trade := wire.Trade{MakerRole: wire.TradeMakerRole(c.Role), FiatCurrency: "USD", Details: &details, MinimumSats: &minimum, MaximumSats: &maximum, MaximumFiatMinor: &maximum}
		selected, err := SelectAmount(trade, c.Amount)
		if (err == nil) != (c.Principal != 0) {
			t.Fatalf("admission mismatch %+v: %v", c, err)
		}
		if err != nil {
			continue
		}
		outputs, err := SettlementAmounts(selected)
		if err != nil || outputs != c.Outputs || selected.PrincipalSats != strconv.FormatInt(c.Principal, 10) {
			t.Fatalf("settlement mismatch %+v: %v, %v", c, outputs, err)
		}
		taker, platform, change, err := makerPenaltyAmounts(selected)
		if err != nil || [3]int64{taker, platform, change} != c.Split {
			t.Fatalf("timeout mismatch %+v: %d/%d/%d, %v", c, taker, platform, change, err)
		}
	}
	for _, c := range cases.Coverage {
		d := TradeDetails{Reserve: EscrowReserve, PaymentMethod: "wise", PaymentOptions: []PaymentOption{{Method: "wise", Class: SpeedInstant, Seconds: c.Window}}, LatestMatchAt: c.Now + c.Listed, PublicDuration: c.Listed, DirectFunding: wire.DirectFundingTerms{FundingWindow: c.Funding}}
		admit := d.takeCoversMatch(c.Expiry, c.Now)
		if c.Action == "publish" {
			admit = PublicationDeadline(d, c.Now, c.Expiry) > 0
		}
		if admit != c.Accepted {
			t.Fatalf("coverage mismatch %+v", c)
		}
	}
}
