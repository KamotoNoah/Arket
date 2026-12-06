package market

import (
	"arket/server/internal/wire"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
)

const (
	SEPAWindowCap  = 48 * 3600
	SWIFTWindowCap = 7 * 24 * 3600
	EscrowReserve  = 102 * 3600
)

var configuredEscrowReserve int64 = EscrowReserve

func ConfigureEscrowReserve(value string) error {
	if value == "" {
		configuredEscrowReserve = EscrowReserve
		return nil
	}
	hours, err := strconv.ParseInt(value, 10, 64)
	if err != nil || hours < 102 || hours > 30*24 {
		return errors.New("escrow reserve requires whole hours from 102 to 720")
	}
	configuredEscrowReserve = hours * 3600
	return nil
}

func ConfiguredEscrowReserve() int64 { return configuredEscrowReserve }

func (d TradeDetails) ReserveSeconds() int64 {
	if d.Reserve == 0 {
		return EscrowReserve
	}
	return d.Reserve
}

type SWIFTProfile = wire.SWIFTProfile

var swiftProfiles []SWIFTProfile

func ConfigureSWIFT(value string) error {
	if value == "" {
		swiftProfiles = nil
		return nil
	}
	var profiles []SWIFTProfile
	if err := json.Unmarshal([]byte(value), &profiles); err != nil {
		return err
	}
	seen := make(map[string]bool)
	for _, p := range profiles {
		if _, valid := CurrencyDecimals(p.Currency); !valid || p.Route == "" || len(p.Route) > 100 || p.Hours < 24 || p.Hours > 168 || seen[p.Currency] {
			return errors.New("each SWIFT profile needs a unique supported currency, route label, and 24–168 hours")
		}
		seen[p.Currency] = true
	}
	swiftProfiles = profiles
	return nil
}

func equalSWIFT(a, b *SWIFTProfile) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func SWIFTProfiles() []SWIFTProfile { return slices.Clone(swiftProfiles) }

func (d TradeDetails) PaymentWindow(method string) int64 {
	for _, opt := range d.PaymentOptions {
		if opt.Method == method {
			return opt.Seconds
		}
	}
	if method == "swift" && d.SWIFT != nil {
		return int64(d.SWIFT.Hours) * 3600
	}
	return d.Window
}

func PaymentWindowCap(method string, window int64) int64 {
	if method == "sepa" {
		return max(SEPAWindowCap, window)
	}
	return window
}

func OfferCoverageWindow(d TradeDetails) int64 {
	window := PaymentWindowCap(d.PaymentMethod, d.PaymentWindow(d.PaymentMethod))
	for _, method := range d.PaymentMethods {
		window = max(window, PaymentWindowCap(method, d.PaymentWindow(method)))
	}
	return window + d.ReserveSeconds()
}

func SetEscrowFollowUp(d *TradeDetails, expires int64) {
	d.EscrowExpiresAt = expires
	d.FollowUpAt = expires - d.ReserveSeconds()
	if d.Deadline > 0 && d.RefreshProof == nil && d.ReadinessProof == nil {
		d.FollowUpAt = min(d.Deadline, d.FollowUpAt)
	}
	d.FollowUpFlaggedAt = 0
}

func ResolvePaymentTiming(method string, window, readyAt int64) (deadline, sendBy int64, err error) {
	return readyAt + PaymentWindowCap(method, window), 0, nil
}
