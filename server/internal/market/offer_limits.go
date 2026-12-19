package market

import (
	"errors"
	"fmt"
	"slices"

	"arket/server/internal/wire"
)

// These rules apply when opening a new generation. Empty allowlists keep
// the full shared catalog, subject to the rail's currency and route rules.
func DefaultOfferLimits() wire.OfferLimits {
	return wire.OfferLimits{
		MinPremiumBps: -1000, MaxPremiumBps: 5000,
		MinListing: 3 * 3600, DefaultListing: 24 * 3600, MaxListing: 24 * 3600,
		DraftLifetime: 30 * 60, MaxFiatMinor: 1_000_000_000, MaxMethods: 4,
		Currencies: []string{}, Methods: []string{},
	}
}

// Loaded before any coordinator goroutines start.
var activeEconomics = DefaultEconomics()
var offerLimits = DefaultOfferLimits()

func ConfigureOffers(e wire.TradeEconomics, l wire.OfferLimits) error {
	if err := ValidateEconomics(e); err != nil {
		return err
	}
	if l.MinPremiumBps < -9999 || l.MaxPremiumBps > 99900 || l.MinPremiumBps > l.MaxPremiumBps {
		return errors.New("require -9999 <= min_premium_bps <= max_premium_bps <= 99900")
	}
	if l.MinListing < 60 || l.MaxListing > 7*86400 || l.MinListing > l.DefaultListing || l.DefaultListing > l.MaxListing ||
		l.MinListing%60 != 0 || l.MaxListing%60 != 0 || l.DefaultListing%60 != 0 {
		return errors.New("listing times must be whole minutes from 1 minute to 7 days with min <= default <= max")
	}
	if l.DraftLifetime < 60 || l.DraftLifetime > 86400 || l.DraftLifetime%60 != 0 {
		return errors.New("draft lifetime must be whole minutes from 1 minute to 24 hours")
	}
	if l.MaxFiatMinor < 1 || l.MaxFiatMinor > 1_000_000_000 || l.MaxMethods < 1 || l.MaxMethods > 4 {
		return errors.New("require max_fiat_minor 1–1000000000 and max_methods 1–4")
	}
	for i, c := range l.Currencies {
		if _, ok := CurrencyDecimals(c); !ok || slices.Contains(l.Currencies[:i], c) {
			return fmt.Errorf("unknown or duplicate currency %q", c)
		}
	}
	for i, m := range l.Methods {
		if !ValidPaymentMethod(m) || slices.Contains(l.Methods[:i], m) {
			return fmt.Errorf("unknown or duplicate payment method %q", m)
		}
	}
	currencies, err := usableCurrencies(l)
	if err != nil {
		return err
	}
	l.Currencies = append([]string{}, currencies...)
	l.Methods = append([]string{}, l.Methods...)
	activeEconomics, offerLimits = e, l
	return nil
}

func allowedBy(list []string, value string) bool {
	return len(list) == 0 || slices.Contains(list, value)
}

// The catalog only restricts SEPA by currency. SWIFT additionally requires
// the operator to have configured a matching route.
func methodSupportsCurrency(method, currency string) bool {
	switch method {
	case "sepa", "sepa-instant":
		return currency == "EUR"
	case "swift":
		return slices.ContainsFunc(swiftProfiles, func(profile wire.SWIFTProfile) bool { return profile.Currency == currency })
	default:
		return true
	}
}

func methodEnabled(l wire.OfferLimits, method string) bool {
	if !allowedBy(l.Methods, method) {
		return false
	}
	return len(l.Currencies) == 0 || slices.ContainsFunc(l.Currencies, func(currency string) bool {
		return methodSupportsCurrency(method, currency)
	})
}

// Every explicit selection must have a usable counterpart. An unrestricted
// currency list narrows automatically for SEPA-only or SWIFT-only markets,
// so the wallet cannot offer a currency with an empty payment picker.
func usableCurrencies(l wire.OfferLimits) ([]string, error) {
	if len(l.Methods) == 0 {
		return l.Currencies, nil
	}
	available := make(map[string]bool, len(l.Methods))
	var currencies []string
	for _, c := range catalog.Currencies {
		if !allowedBy(l.Currencies, c.Code) {
			continue
		}
		usable := false
		for _, method := range l.Methods {
			if methodSupportsCurrency(method, c.Code) {
				available[method], usable = true, true
			}
		}
		if usable {
			currencies = append(currencies, c.Code)
		} else if len(l.Currencies) != 0 {
			return nil, fmt.Errorf("currency %s has no compatible payment method (SEPA requires EUR and SWIFT requires a matching swift_profiles route)", c.Code)
		}
	}
	for _, method := range l.Methods {
		if !available[method] {
			return nil, fmt.Errorf("payment method %q has no compatible currency (SEPA requires EUR and SWIFT requires a matching swift_profiles route)", method)
		}
	}
	if len(l.Currencies) == 0 && len(currencies) < len(catalog.Currencies) {
		return currencies, nil
	}
	return l.Currencies, nil
}

func AdvertisedEconomics() *wire.TradeEconomics {
	e := activeEconomics
	if e == DefaultEconomics() {
		return nil
	}
	return &e
}
func OfferLimits() wire.OfferLimits {
	l := offerLimits
	l.Currencies, l.Methods = slices.Clone(l.Currencies), slices.Clone(l.Methods)
	return l
}

func withinOfferLimits(p TradePayload, fiat int64) bool {
	l := offerLimits
	if len(p.PaymentOptions) > l.MaxMethods || p.PaymentMethod != "" {
		return false
	}
	methods := PaymentMethods(p.PaymentOptions)
	if fiat < 1 || fiat > l.MaxFiatMinor || p.PremiumBps < l.MinPremiumBps || p.PremiumBps > l.MaxPremiumBps ||
		p.PublicDuration < l.MinListing || p.PublicDuration > l.MaxListing || p.PublicDuration%60 != 0 ||
		!allowedBy(l.Currencies, p.Currency) ||
		!ValidPaymentMethods(methods) {
		return false
	}
	for _, m := range methods {
		if !allowedBy(l.Methods, CatalogMethodID(m)) {
			return false
		}
	}
	return true
}
