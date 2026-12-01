package httpapi

import (
	"arket/server/internal/market"
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

type rateTransport func(*http.Request) (*http.Response, error)

func (f rateTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func TestReferenceRateValidation(t *testing.T) {
	now := time.Now().UnixMilli()
	for _, test := range []struct {
		name, body string
		status     int
		valid      bool
	}{
		{"current", fmt.Sprintf(`{"BTC":{"USD":76481.97},"base":"BTC","timestamp":%d}`, now), 200, true},
		{"missing", fmt.Sprintf(`{"BTC":{"EUR":1},"base":"BTC","timestamp":%d}`, now), 200, false},
		{"zero", fmt.Sprintf(`{"BTC":{"USD":0},"base":"BTC","timestamp":%d}`, now), 200, false},
		{"negative", fmt.Sprintf(`{"BTC":{"USD":-10},"base":"BTC","timestamp":%d}`, now), 200, false},
		{"stale", `{"BTC":{"USD":76481.97},"base":"BTC","timestamp":100}`, 200, false},
		{"future", fmt.Sprintf(`{"BTC":{"USD":76481.97},"base":"BTC","timestamp":%d}`, now+3600000), 200, false},
		{"wrong base", fmt.Sprintf(`{"BTC":{"USD":76481.97},"base":"USD","timestamp":%d}`, now), 200, false},
		{"malformed", `{"BTC":`, 200, false},
		{"unavailable", `{}`, 503, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			client := &http.Client{Transport: rateTransport(func(r *http.Request) (*http.Response, error) {
				if r.URL.String() != "https://api.yadio.io/exrates/BTC" {
					t.Fatal("rate request exposed another URL")
				}
				return &http.Response{StatusCode: test.status, Body: io.NopCloser(strings.NewReader(test.body))}, nil
			})}
			rate, err := readReferenceRate(context.Background(), client, "USD")
			if (err == nil) != test.valid {
				t.Fatalf("validation: %v", err)
			}
			if test.valid && (rate.Currency != "USD" || rate.Rate != "76481.97" || rate.Source != "Yadio") {
				t.Fatal("price changed")
			}
		})
	}
}

func TestRatesDoNotWaitForWalletSession(t *testing.T) {
	authority, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	// A nil Store proves this public price observation does not authenticate or
	// read a wallet/account. Financial commands remain separately authenticated.
	api := API{Fixture: true, TradeAuthority: authority}
	quote, failure := api.exchangeRateCall(context.Background(), "EUR")
	if failure != nil || quote.Currency != "EUR" || market.VerifyRate(quote, authority.PublicKey, true) != nil {
		t.Fatal("unsigned or changed quote", failure)
	}
	if _, failure = api.exchangeRateCall(context.Background(), "ZZZ"); failure == nil || failure.Status != 400 {
		t.Fatal("unsupported currency admitted")
	}
}
