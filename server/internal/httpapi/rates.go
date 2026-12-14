package httpapi

import (
	"arket/server/internal/market"
	"context"
	"time"
)

func (a *API) exchangeRateCall(ctx context.Context, currency string) (market.RateQuote, *applicationError) {
	if _, ok := market.CurrencyDecimals(currency); !ok {
		return market.RateQuote{}, &applicationError{400, "currency", "Choose a supported currency."}
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var rate market.RateQuote
	var ok bool
	if a.Fixture {
		rate = market.RateQuote{Currency: currency, Rate: "100000", AsOf: time.Now().UTC().Format(time.RFC3339Nano), Source: market.MarketRateSource}
		ok = true
	} else {
		rate, ok = a.MarketPrices.Quote(ctx, currency)
	}
	if ok && a.TradeAuthority != nil {
		if signed, err := a.TradeAuthority.SignRate(ctx, rate); err == nil {
			return signed, nil
		}
	}
	return market.RateQuote{}, &applicationError{503, "rate_unavailable", "Live rate unavailable. Try again or choose another currency."}
}
