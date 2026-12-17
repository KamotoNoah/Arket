package httpapi

import (
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"context"
	"testing"
)

func TestRatesDoNotWaitForWalletSession(t *testing.T) {
	authority, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	// A nil Store proves this public price observation does not authenticate or
	// read a wallet/account. Financial commands remain separately authenticated.
	api := API{Fixture: true, TradeAuthority: authority}
	quote, failure := api.exchangeRateCall(context.Background(), "EUR")
	if failure != nil || quote.Currency != "EUR" || quote.Source != wire.MarketRateSource || market.VerifyRate(quote, authority.PublicKey, true) != nil {
		t.Fatal("unsigned or changed quote", failure)
	}
	if _, failure = api.exchangeRateCall(context.Background(), "ZZZ"); failure == nil || failure.Status != 400 {
		t.Fatal("unsupported currency admitted")
	}
}

func TestRatesUnavailableWithoutFeed(t *testing.T) {
	authority, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	api := API{TradeAuthority: authority}
	if _, failure := api.exchangeRateCall(t.Context(), "USD"); failure == nil || failure.Status != 503 {
		t.Fatal("missing feed should fail closed")
	}
}
