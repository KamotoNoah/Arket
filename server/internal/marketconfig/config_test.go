package marketconfig

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/marketprice"
)

func isolated(t *testing.T) {
	t.Helper()
	for _, key := range []string{"ARKET_PAYMENT_POLICY_FILE", "ARKET_ESCROW_RESERVE_HOURS", "ARKET_SWIFT_PROFILES"} {
		t.Setenv(key, "")
	}
	t.Cleanup(func() {
		if _, err := Load(""); err != nil {
			t.Error(err)
		}
	})
}
func writeFile(t *testing.T, data string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "market.jsonc")
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestMarketExampleMatchesBuiltins(t *testing.T) {
	isolated(t)
	prices, err := Load("")
	if err != nil {
		t.Fatal(err)
	}
	windows, funding := market.WindowPolicies(), market.MakerFundingWindows()
	example, err := Load("../../../market.example.jsonc")
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(prices, example) || len(prices.Sources) != 4 || strings.Join(prices.Sources, ", ") != marketprice.DefaultAPIs || prices.Interval != time.Minute || prices.OutlierBps != 500 ||
		market.AdvertisedEconomics() != nil || !reflect.DeepEqual(market.OfferLimits(), market.DefaultOfferLimits()) ||
		!reflect.DeepEqual(windows, market.WindowPolicies()) || !reflect.DeepEqual(funding, market.MakerFundingWindows()) ||
		market.ConfiguredEscrowReserve() != market.EscrowReserve || len(market.SWIFTProfiles()) != 0 {
		t.Fatal("commented example differs from built-in market settings")
	}
}

func TestMarketConfigOverrides(t *testing.T) {
	isolated(t)
	path := writeFile(t, `{
        "min_sats":40000, "max_sats":10000000, "deposit_bps":800,
        "maker_fee_bps":40,"platform_fee_bps":160,
        "slash_bps":5000,"slash_platform_bps":2500,
        "min_listing_seconds":600,"max_listing_seconds":172800,"draft_lifetime_seconds":600,
        "currencies":["USD","EUR"],"max_methods":2,"payment_methods":["wise","swift"],
        "payment":{"methods":{"wise":"slow"},"chat_hours":{"slow":10},"funding_windows":{"slow":{"choices":[36000],"default":36000}}},
        "swift_profiles":[{"currency":"EUR","route":"SWIFT EUR","hours":120}],"escrow_reserve_hours":150,
        "market_price_apis":"https://api.yadio.io/exrates/BTC","market_price_refresh_seconds":120,"market_price_outlier_bps":300
    }`)
	prices, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	e, l, w := market.AdvertisedEconomics(), market.OfferLimits(), market.MethodWindowPolicy("wise")
	if e == nil || e.MinSats != 40000 || e.MaxSats != 10000000 || e.DepositBps != 800 || e.MakerFeeBps != 40 || e.TakerFeeBps != 120 ||
		e.SlashBps != 5000 || e.SlashPlatformBps != 2500 || l.MaxMethods != 2 || l.DraftLifetime != 600 || l.MaxListing != 172800 ||
		w.Class != "slow" || w.ChatSeconds == nil || *w.ChatSeconds != 36000 || market.MakerFundingWindows().Slow.Default != 36000 ||
		market.ConfiguredEscrowReserve() != 150*3600 || market.SWIFTProfiles()[0].Hours != 120 || len(prices.Sources) != 1 || prices.Interval != 2*time.Minute || prices.OutlierBps != 300 {
		t.Fatal("settings missing", e, l, w, prices)
	}
	for _, tc := range []struct {
		fields       string
		maker, taker int64
	}{
		{`"platform_fee_bps":200`, 66, 134}, {`"platform_fee_bps":180,"taker_fee_bps":100`, 80, 100},
		{`"maker_fee_bps":0,"taker_fee_bps":200`, 0, 200},
	} {
		if _, err := Load(writeFile(t, "{"+tc.fields+"}")); err != nil {
			t.Fatal(err)
		}
		got := market.AdvertisedEconomics()
		if got == nil || got.MakerFeeBps != tc.maker || got.TakerFeeBps != tc.taker {
			t.Fatal("fee mismatch", tc, got)
		}
	}
}

func TestMarketConfigRejectsAmbiguousOrUnsafeSettings(t *testing.T) {
	isolated(t)
	for _, input := range []string{
		"", "null", "[]", "{} {}", `{"unknown":1}`, `{"min_sats":null}`, `{"maker_fee_bps":10,"maker_fee_bps":20}`,
		`{"platform_fee_bps":200,"maker_fee_bps":50,"taker_fee_bps":100}`, `{"min_sats":15000}`,
		`{"max_sats":1000000001}`, `{"deposit_bps":50}`, `{"slash_bps":5000}`, `{"slash_platform_bps":1}`,
		`{"min_premium_bps":-10000}`, `{"max_methods":5}`, `{"currencies":["XYZ"]}`, `{"payment_methods":["bogus"]}`,
		`{"min_listing_seconds":61}`, `{"draft_lifetime_seconds":0}`, `{"market_price_refresh_seconds":30}`, `{"market_price_outlier_bps":0}`, `{"market_price_outlier_bps":10001}`,
		`{"market_price_apis":"http://example.test/ticker"}`, `{"payment":{"chat_hours":{"slow":180}}}`,
		`{"payment":{"classes":{"instant":{"min":6,"max":24}}}}`,
		`{"payment":{"classes":{"instant":{"min":6,"default":4,"max":24}}}}`, `{"payment":null}`,
		`{"payment":{"methods":{"unknown":"regular"}}}`, `{"payment":{"unused":true}}`,
		`{"escrow_reserve_hours":101}`, `{"escrow_reserve_hours":721}`,
	} {
		if _, err := Load(writeFile(t, input)); err == nil {
			t.Errorf("accepted settings %q", input)
		}
	}
}

func TestMarketRejectsIgnoredPaymentSettings(t *testing.T) {
	isolated(t)
	for _, key := range []string{"ARKET_PAYMENT_POLICY_FILE", "ARKET_ESCROW_RESERVE_HOURS", "ARKET_SWIFT_PROFILES"} {
		t.Run(key, func(t *testing.T) {
			t.Setenv(key, "unused")
			for _, path := range []string{"", writeFile(t, "{}")} {
				if _, err := Load(path); err == nil || !strings.Contains(err.Error(), key) {
					t.Fatalf("expected a startup error for %s, got %v", key, err)
				}
			}
		})
	}
}
