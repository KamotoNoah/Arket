package httpapi

import (
	"arket/server/internal/market"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net/http"
	"strings"
	"time"
)

// Pricing is an explicit draft aid. No wallet data leaves this endpoint and
// neither exchange-rate availability nor later changes affect financial dispatch.
func readReferenceRate(ctx context.Context, client *http.Client, currency string) (market.RateQuote, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://api.yadio.io/exrates/BTC", nil)
	if err != nil {
		return market.RateQuote{}, err
	}
	response, err := client.Do(request)
	if err != nil {
		return market.RateQuote{}, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return market.RateQuote{}, errors.New("exchange rate unavailable")
	}
	var data struct {
		Base      string                 `json:"base"`
		Timestamp int64                  `json:"timestamp"`
		BTC       map[string]json.Number `json:"BTC"`
	}
	decoder := json.NewDecoder(io.LimitReader(response.Body, 512*1024))
	if err = decoder.Decode(&data); err != nil {
		return market.RateQuote{}, err
	}
	if decoder.Decode(new(any)) != io.EOF {
		return market.RateQuote{}, errors.New("invalid exchange rate response")
	}
	asOf := time.UnixMilli(data.Timestamp)
	if data.Base != "BTC" || asOf.After(time.Now().Add(2*time.Minute)) || time.Since(asOf) > market.RateQuoteLifetime {
		return market.RateQuote{}, errors.New("exchange rate is stale")
	}
	rate, ok := new(big.Rat).SetString(string(data.BTC[currency]))
	if !ok || rate.Sign() <= 0 || rate.Cmp(big.NewRat(1_000_000_000_000_000_000, 1)) >= 0 {
		return market.RateQuote{}, errors.New("currency rate unavailable")
	}
	decimal := strings.TrimRight(strings.TrimRight(rate.FloatString(12), "0"), ".")
	if decimal == "0" {
		return market.RateQuote{}, errors.New("currency rate unavailable")
	}
	return market.RateQuote{Currency: currency, Rate: decimal, AsOf: asOf.UTC().Format(time.RFC3339Nano), Source: "Yadio"}, nil
}

func (a *API) exchangeRateCall(ctx context.Context, currency string) (result market.RateQuote, failure *applicationError) {
	if _, ok := market.CurrencyDecimals(currency); !ok {
		failure = &applicationError{400, "currency", "Choose a supported currency."}
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var rate market.RateQuote
	var err error
	if a.Fixture {
		rate = market.RateQuote{Currency: currency, Rate: "100000", AsOf: time.Now().UTC().Format(time.RFC3339Nano), Source: "Yadio"}
	} else {
		rate, err = readReferenceRate(ctx, http.DefaultClient, currency)
	}
	if err == nil && a.TradeAuthority != nil {
		rate, err = a.TradeAuthority.SignRate(ctx, rate)
	} else if err == nil {
		err = errors.New("rate signing unavailable")
	}
	if err != nil {
		failure = &applicationError{503, "rate_unavailable", "Live rate unavailable. Try again or choose another currency."}
		return
	}
	result = rate
	return
}
