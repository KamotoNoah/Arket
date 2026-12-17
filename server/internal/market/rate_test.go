package market

import (
	"arket/server/internal/wire"
	"encoding/json"
	"os"
	"testing"
)

func TestPremiumConversion(t *testing.T) {
	data, err := os.ReadFile("../../../api/trade-policy-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Currency, Rate, Fiat string
		Premium              int64
		Sats                 string // absent when policy must refuse the conversion
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, tc := range cases {
		got, err := SatsForFiat(tc.Fiat, wire.ExchangeRate{Currency: tc.Currency, Rate: tc.Rate}, tc.Premium)
		if (err != nil) != (tc.Sats == "") || tc.Sats != "" && got != tc.Sats {
			t.Errorf("%+v: got %s, %v", tc, got, err)
		}
	}
	for _, premium := range []int64{-10001, 1 << 62} {
		if _, err := SatsForFiat("15000", wire.ExchangeRate{Currency: "USD", Rate: "100000"}, premium); err == nil {
			t.Fatalf("accepted premium %d", premium)
		}
	}
}
