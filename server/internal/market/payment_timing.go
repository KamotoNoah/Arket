package market

import (
	"arket/server/internal/wire"
	"errors"
	"slices"
)

const EscrowReserve = 102 * 3600

var configuredEscrowReserve int64 = EscrowReserve

func ConfiguredEscrowReserve() int64 { return configuredEscrowReserve }

var swiftProfiles []wire.SWIFTProfile

func ConfigurePaymentTiming(reserveHours int64, profiles []wire.SWIFTProfile) error {
	if reserveHours < EscrowReserve/3600 || reserveHours > 30*24 {
		return errors.New("escrow reserve requires whole hours from 102 to 720")
	}
	seen := make(map[string]bool)
	for _, p := range profiles {
		if _, valid := CurrencyDecimals(p.Currency); !valid || p.Route == "" || len(p.Route) > 100 || p.Hours < 24 || p.Hours > 168 || seen[p.Currency] {
			return errors.New("each SWIFT profile needs a unique supported currency, route label, and 24–168 hours")
		}
		seen[p.Currency] = true
	}
	configuredEscrowReserve = reserveHours * 3600
	swiftProfiles = slices.Clone(profiles)
	return nil
}

func equalSWIFT(a, b *wire.SWIFTProfile) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func SWIFTProfiles() []wire.SWIFTProfile { return slices.Clone(swiftProfiles) }

// The row and match proof bind the first option, even when the taker
// selects a different method for the payment clock.
func (d TradeDetails) OfferWindow() int64 {
	if len(d.PaymentOptions) == 0 || !d.PaymentOptions[0].validDuration(d.SWIFT) {
		return 0
	}
	return d.PaymentOptions[0].Seconds
}

func (d TradeDetails) matchesOfferWindow(row *int) bool {
	return row != nil && *row > 0 && d.OfferWindow() == int64(*row)
}

func (d TradeDetails) SelectedPayment() PaymentOption {
	for _, option := range d.PaymentOptions {
		if option.Method == d.PaymentMethod && option.validDuration(d.SWIFT) {
			return option
		}
	}
	return PaymentOption{}
}

// Stored durations are independent of the operator's current menu.
func (option PaymentOption) validDuration(swift *wire.SWIFTProfile) bool {
	if option.Seconds < MinWindow || option.Seconds > 168*3600 || option.Seconds%3600 != 0 {
		return false
	}
	switch option.Method {
	case "sepa":
		return option.Seconds >= 48*3600
	case "swift":
		return swift != nil && swift.Hours >= 24 && swift.Hours <= 168 && option.Seconds == int64(swift.Hours)*3600
	}
	return true
}

// An omitted chat duration follows the payment deadline. Both traders sign
// the chosen method and duration. The clock starts at payment readiness.
func (d TradeDetails) ChatDeadline() int64 {
	if chat := d.SelectedPayment().ChatSeconds; d.PaymentReadyAt > 0 && chat > 0 {
		return d.PaymentReadyAt + chat
	}
	return d.Deadline
}

// No method may consume the escrow reserve while either clock is running.
func (option PaymentOption) Coverage() int64 {
	return max(option.Seconds, option.ChatSeconds)
}

func OfferCoverageWindow(d TradeDetails) int64 {
	var longest int64
	for _, option := range d.PaymentOptions {
		longest = max(longest, option.Coverage())
	}
	return longest + d.Reserve
}

func SetEscrowFollowUp(d *TradeDetails, expires int64) {
	d.EscrowExpiresAt = expires
	d.FollowUpAt = expires - d.Reserve
	if d.Deadline > 0 && d.RefreshProof == nil && d.ReadinessProof == nil {
		d.FollowUpAt = min(d.Deadline, d.FollowUpAt)
	}
	d.FollowUpFlaggedAt = 0
}
