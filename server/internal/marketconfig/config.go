// Package marketconfig loads coordinator policy once, before serving requests.
// Public wallet responses expose effective terms only. Pricing URLs stay here.
package marketconfig

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/marketprice"
	"arket/server/internal/wire"
)

// Pointers distinguish an explicit zero from "use the built-in rate".
type settings struct {
	MinSats       int64  `json:"min_sats"`
	MaxSats       int64  `json:"max_sats"`
	Deposit       int64  `json:"deposit_bps"`
	Platform      *int64 `json:"platform_fee_bps"`
	Maker         *int64 `json:"maker_fee_bps"`
	Taker         *int64 `json:"taker_fee_bps"`
	Slash         int64  `json:"slash_bps"`
	SlashPlatform int64  `json:"slash_platform_bps"`

	MinPremium     int64    `json:"min_premium_bps"`
	MaxPremium     int64    `json:"max_premium_bps"`
	MinListing     int64    `json:"min_listing_seconds"`
	DefaultListing int64    `json:"default_listing_seconds"`
	MaxListing     int64    `json:"max_listing_seconds"`
	DraftLifetime  int64    `json:"draft_lifetime_seconds"`
	MaxFiatMinor   int64    `json:"max_fiat_minor"`
	MaxMethods     int      `json:"max_methods"`
	Currencies     []string `json:"currencies"`
	Methods        []string `json:"payment_methods"`

	Payment market.WindowConfig   `json:"payment"`
	Reserve int64                 `json:"escrow_reserve_hours"`
	SWIFT   []market.SWIFTProfile `json:"swift_profiles"`

	APIs       string `json:"market_price_apis"`
	Refresh    int64  `json:"market_price_refresh_seconds"`
	OutlierBps int64  `json:"market_price_outlier_bps"`
}

func defaults() settings {
	e, l := market.DefaultEconomics(), market.DefaultOfferLimits()
	return settings{
		MinSats: e.MinSats, MaxSats: e.MaxSats, Deposit: e.DepositBps, Slash: e.SlashBps, SlashPlatform: e.SlashPlatformBps,
		MinPremium: l.MinPremiumBps, MaxPremium: l.MaxPremiumBps, MinListing: l.MinListing, DefaultListing: l.DefaultListing, MaxListing: l.MaxListing,
		DraftLifetime: l.DraftLifetime, MaxFiatMinor: l.MaxFiatMinor, MaxMethods: l.MaxMethods,
		Reserve: market.EscrowReserve / 3600, APIs: marketprice.DefaultAPIs, Refresh: 60, OutlierBps: marketprice.DefaultOutlierBps,
	}
}

func (s settings) economics() (wire.TradeEconomics, error) {
	e := market.DefaultEconomics()
	e.MinSats, e.MaxSats, e.DepositBps = s.MinSats, s.MaxSats, s.Deposit
	e.SlashBps, e.SlashPlatformBps = s.Slash, s.SlashPlatform
	if s.Maker != nil {
		e.MakerFeeBps = *s.Maker
	}
	if s.Taker != nil {
		e.TakerFeeBps = *s.Taker
	}
	// The platform receives a single output. The total is a shortcut for
	// setting its two components, never a third charge on top of them.
	if s.Platform != nil {
		total := *s.Platform
		if total < 1 || total > 19998 || e.MakerFeeBps < 0 || e.MakerFeeBps >= 10000 || e.TakerFeeBps < 0 || e.TakerFeeBps >= 10000 {
			return e, errors.New("invalid platform or trader fee")
		}
		switch {
		case s.Maker == nil && s.Taker == nil:
			e.MakerFeeBps = total / 3
			e.TakerFeeBps = total - e.MakerFeeBps
		case s.Maker == nil:
			e.MakerFeeBps = total - e.TakerFeeBps
		case s.Taker == nil:
			e.TakerFeeBps = total - e.MakerFeeBps
		case e.MakerFeeBps+e.TakerFeeBps != total:
			return e, errors.New("platform_fee_bps must equal maker_fee_bps + taker_fee_bps")
		}
	}
	return e, market.ValidateEconomics(e)
}

// Load applies the market policy or its built-in defaults.
func Load(path string) (marketprice.Settings, error) {
	// Refuse ignored deadlines and reserve overrides instead of serving
	// trades with terms the operator did not expect.
	for _, key := range []string{"ARKET_PAYMENT_POLICY_FILE", "ARKET_ESCROW_RESERVE_HOURS", "ARKET_SWIFT_PROFILES"} {
		if os.Getenv(key) != "" {
			return marketprice.Settings{}, fmt.Errorf("%s is unsupported, configure payment, escrow_reserve_hours and swift_profiles in ARKET_MARKET_CONFIG_FILE", key)
		}
	}
	s := defaults()
	if path != "" {
		if err := readSettings(path, &s); err != nil {
			return marketprice.Settings{}, err
		}
	}
	sources, err := marketprice.ParseAPIs(s.APIs)
	if err != nil {
		return marketprice.Settings{}, err
	}
	if s.OutlierBps < 1 || s.OutlierBps > 10000 {
		return marketprice.Settings{}, errors.New("market_price_outlier_bps must be 1–10000")
	}
	if s.Refresh < 60 || s.Refresh > 300 {
		return marketprice.Settings{}, errors.New("market_price_refresh_seconds must be 60–300")
	}
	e, err := s.economics()
	if err != nil {
		return marketprice.Settings{}, err
	}
	l := wire.OfferLimits{
		MinPremiumBps: s.MinPremium, MaxPremiumBps: s.MaxPremium, MinListing: s.MinListing, DefaultListing: s.DefaultListing, MaxListing: s.MaxListing, DraftLifetime: s.DraftLifetime,
		MaxFiatMinor: s.MaxFiatMinor, MaxMethods: s.MaxMethods, Currencies: s.Currencies, Methods: s.Methods,
	}
	if err = market.ConfigureOfferWindows(s.Payment, l); err != nil {
		return marketprice.Settings{}, err
	}
	if err = market.ConfigurePaymentTiming(s.Reserve, s.SWIFT); err != nil {
		return marketprice.Settings{}, err
	}
	if err = market.ConfigureOffers(e, l); err != nil {
		return marketprice.Settings{}, err
	}
	return marketprice.Settings{Sources: sources, Interval: time.Duration(s.Refresh) * time.Second, OutlierBps: s.OutlierBps}, nil
}

// Permit full-line comments without ever treating https:// as a comment.
func readSettings(path string, s *settings) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	const maxBytes = 256 << 10
	data, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if err != nil {
		return err
	}
	if len(data) > maxBytes {
		return errors.New("market config exceeds 256 KiB")
	}
	lines := bytes.Split(data, []byte("\n"))
	for i, line := range lines {
		if bytes.HasPrefix(bytes.TrimSpace(line), []byte("//")) {
			lines[i] = nil
		}
	}
	data = bytes.TrimSpace(bytes.Join(lines, []byte("\n")))
	if !json.Valid(data) || data[0] != '{' {
		return errors.New("expected one market settings object (// comments must be on separate lines)")
	}
	if err = checkKeys(json.NewDecoder(bytes.NewReader(data))); err != nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	return dec.Decode(s)
}

// encoding/json normally replaces repeated keys and ignores null scalars.
// Either can silently change a fee or approval deadline.
func checkKeys(dec *json.Decoder) error {
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	if tok == nil {
		return errors.New("remove null market settings to use defaults")
	}
	if tok != json.Delim('{') && tok != json.Delim('[') {
		return nil
	}
	seen := map[string]bool{}
	for dec.More() {
		if tok == json.Delim('{') {
			key, err := dec.Token()
			if err != nil {
				return err
			}
			name := strings.ToLower(key.(string))
			if seen[name] {
				return fmt.Errorf("duplicate market setting %q", name)
			}
			seen[name] = true
		}
		if err = checkKeys(dec); err != nil {
			return err
		}
	}
	_, err = dec.Token()
	return err
}
