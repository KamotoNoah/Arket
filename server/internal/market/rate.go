package market

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math/big"
	"regexp"
	"time"

	"github.com/btcsuite/btcd/btcec/v2/schnorr"
)

// A public, short-lived price observation. Signed terms retain it for exact
// recovery; it is never authority to move wallet funds or change a locked bond.
type RateQuote struct {
	Currency  string `json:"currency"`
	Rate      string `json:"rate"`
	AsOf      string `json:"as_of"`
	Source    string `json:"source"`
	Signature string `json:"signature"`
}

const RateQuoteLifetime = 15 * time.Minute

// MarketRateSource identifies the coordinator's reference price. The source is
// signed, so verification must still accept previously issued Yadio quotes.
const MarketRateSource = "market"

var decimalRate = regexp.MustCompile(`^[0-9]{1,18}(\.[0-9]{1,12})?$`)

func RateBytes(q RateQuote) []byte {
	b, _ := json.Marshal([]string{"arket.rate.v1", Network, Coordinator, q.Currency, q.Rate, q.AsOf, q.Source})
	return b
}
func (a *Authority) SignRate(ctx context.Context, q RateQuote) (RateQuote, error) {
	signature, err := a.signMessage(ctx, RateBytes(q))
	q.Signature = signature
	return q, err
}
func VerifyRate(q RateQuote, key string, fresh bool) error {
	return verifyRateAt(q, key, fresh, time.Now())
}

func verifyRateAt(q RateQuote, key string, fresh bool, at time.Time) error {
	public, err := Key(key)
	if err != nil {
		return err
	}
	raw, err := hex.DecodeString(q.Signature)
	if err != nil {
		return err
	}
	signature, err := schnorr.ParseSignature(raw)
	if err != nil {
		return err
	}
	digest := sha256.Sum256(RateBytes(q))
	asOf, err := time.Parse(time.RFC3339Nano, q.AsOf)
	if err != nil || !signature.Verify(digest[:], public) || (q.Source != MarketRateSource && q.Source != "Yadio") || !decimalRate.MatchString(q.Rate) || fresh && (asOf.After(at.Add(2*time.Minute)) || at.Sub(asOf) > RateQuoteLifetime) {
		return errors.New("invalid or stale exchange rate")
	}
	_, err = SatsForFiat("1", q, 0)
	return err
}

// Premium is an adjustment to the Bitcoin price, independent of the maker's
// side. Basis points keep the signed terms exact to two percentage decimals.
func SatsForFiat(minor string, q RateQuote, premiumBps int64) (string, error) {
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
