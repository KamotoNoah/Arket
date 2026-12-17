package market

import (
	"arket/server/internal/wire"
	"context"
	"encoding/json"
	"errors"
	"math/big"
	"regexp"
	"time"
)

const RateQuoteLifetime = 15 * time.Minute

var decimalRate = regexp.MustCompile(`^[0-9]{1,18}(\.[0-9]{1,12})?$`)

func RateBytes(q wire.ExchangeRate) []byte {
	b, _ := json.Marshal([]string{"arket.rate.v1", Network, Coordinator, q.Currency, q.Rate, q.AsOf, string(q.Source)})
	return b
}
func (a *Authority) SignRate(ctx context.Context, q wire.ExchangeRate) (wire.ExchangeRate, error) {
	signature, err := a.signMessage(ctx, RateBytes(q))
	q.Signature = signature
	return q, err
}
func VerifyRate(q wire.ExchangeRate, key string, fresh bool) error {
	return verifyRateAt(q, key, fresh, time.Now())
}

func verifyRateAt(q wire.ExchangeRate, key string, fresh bool, at time.Time) error {
	asOf, err := time.Parse(time.RFC3339Nano, q.AsOf)
	if err != nil || q.Source != wire.MarketRateSource || !decimalRate.MatchString(q.Rate) ||
		fresh && (asOf.After(at.Add(2*time.Minute)) || at.Sub(asOf) > RateQuoteLifetime) ||
		!verifyAuthorityMessage(key, q.Signature, RateBytes(q)) {
		return errors.New("invalid or stale exchange rate")
	}
	_, err = SatsForFiat("1", q, 0)
	return err
}

// Premium is an adjustment to the Bitcoin price, independent of the maker's
// side. Basis points keep the signed terms exact to two percentage decimals.
func SatsForFiat(minor string, q wire.ExchangeRate, premiumBps int64) (string, error) {
	if premiumBps < -9999 || premiumBps > 99900 {
		return "", errors.New("premium must be between -99.99% and 999%")
	}
	decimals, valid := CurrencyDecimals(q.Currency)
	value, err := Decimal(minor)
	if !valid || err != nil || value < 1 || value > 1_000_000_000 || !decimalRate.MatchString(q.Rate) {
		return "", errors.New("invalid currency amount or rate")
	}
	rate, ok := new(big.Rat).SetString(q.Rate)
	if !ok || rate.Sign() <= 0 {
		return "", errors.New("invalid exchange rate")
	}
	rate.Mul(rate, new(big.Rat).SetFrac64(10000+premiumBps, 10000))
	units := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(decimals)), nil)
	sats := new(big.Rat).Quo(new(big.Rat).SetFrac(big.NewInt(value*100_000_000), units), rate)
	result, remainder := new(big.Int), new(big.Int)
	result.QuoRem(sats.Num(), sats.Denom(), remainder)
	if remainder.Sign() != 0 {
		result.Add(result, big.NewInt(1))
	}
	if !result.IsInt64() {
		return "", errors.New("currency amount exceeds the supported range")
	}
	return result.String(), nil
}
