package market

import (
	"arket/server/internal/wire"
	"bytes"
	"encoding/json"
	"fmt"
	"os"
)

// Per-speed-class payment-and-confirmation windows. The duration covers the
// buyer sending fiat and the seller receiving, checking and confirming it, so
// every class has a four-hour floor. The clock starts once, when the verified
// payout transition first commits the fully funded trade, and it is signed
// into the trade there: reload, reconnect, payment reporting and configuration
// changes never derive a new deadline. Expiry records that the agreed time
// passed; it neither proves nonpayment nor authorizes settlement.

// SpeedClass names a fiat rail's settlement band. The class derives from the
// offer's payment method automatically; the maker can tighten within the
// ceiling but never exceed it.
type SpeedClass string

const (
	SpeedInstant  SpeedClass = "instant"
	SpeedStandard SpeedClass = "regular"
	SpeedSlow     SpeedClass = "slow"
)

// DefaultWindow is the coordinator's default trading window for the class.
// Ceil is the tightest upper bound any offer in this class may set.
type HourRange struct {
	Min     int64 `json:"min"`
	Default int64 `json:"default"`
	Max     int64 `json:"max"`
}

// MinWindow is the product floor for new offers. Operator settings and maker
// choices cannot go below it; it covers payment plus confirmation.
const MinWindow int64 = 4 * 3600

const (
	MinFundingWindow     int64 = 7200
	DefaultFundingWindow int64 = 10800
	MaxFundingWindow     int64 = 28800
	FundingWindowStep    int64 = 3600
	BitcoinFundingCutoff int64 = 1800
)

// MakerFundingWindows is the policy advertised to wallets and applied to new drafts.
var MakerFundingWindows = wire.FundingWindows{
	Instant: wire.FundingWindowPolicy{Choices: []int{7200, 9000, 10800}, Default: 9000},
	Other:   wire.FundingWindowPolicy{Choices: []int{7200, 10800, 14400, 18000, 21600, 25200, 28800}, Default: int(DefaultFundingWindow)},
}

func draftFundingWindowAllowed(methods []string, seconds int64) bool {
	policy := MakerFundingWindows.Other
	for _, method := range methods {
		if MethodSpeedClass(method) == SpeedInstant {
			policy = MakerFundingWindows.Instant
			break
		}
	}
	for _, choice := range policy.Choices {
		if seconds == int64(choice) {
			return true
		}
	}
	return false
}

func ValidFundingWindow(seconds int64) bool {
	return seconds == 9000 || seconds >= MinFundingWindow && seconds <= MaxFundingWindow && seconds%FundingWindowStep == 0
}

func FundingAdmissionClosed(tradeID string, d TradeDetails, now int64) bool {
	if d.DirectFunding == nil {
		return false
	}
	return !ValidFundingWindow(d.DirectFunding.FundingWindow) ||
		VerifyMatch(tradeID, d, d.Arbiter) != nil ||
		d.FundingDeadline != d.MatchedAt+d.DirectFunding.FundingWindow ||
		now >= d.FundingDeadline
}

func defaultRanges() map[SpeedClass]HourRange {
	return map[SpeedClass]HourRange{SpeedInstant: {4, 6, 24}, SpeedStandard: {24, 24, 48}, SpeedSlow: {48, 72, 168}}
}

var ranges = defaultRanges()
var assignments map[string]SpeedClass

func ConfigurePaymentPolicy(path string) error {
	next := defaultRanges()
	var config struct {
		Classes map[SpeedClass]HourRange `json:"classes"`
		Methods map[string]SpeedClass    `json:"methods"`
	}
	if path != "" {
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if !json.Valid(data) || bytes.Equal(bytes.TrimSpace(data), []byte("null")) {
			return fmt.Errorf("invalid JSON in %s", path)
		}
		decoder := json.NewDecoder(bytes.NewReader(data))
		decoder.DisallowUnknownFields()
		if err = decoder.Decode(&config); err != nil {
			return err
		}
		for class, r := range config.Classes {
			if _, ok := next[class]; !ok || r.Min < 4 || r.Min > r.Default || r.Default > r.Max || r.Max > 168 {
				return fmt.Errorf("invalid payment range for %q", class)
			}
			next[class] = r
		}
		for method, class := range config.Methods {
			if _, ok := next[class]; !ok || !ValidPaymentMethod(method) {
				return fmt.Errorf("invalid payment assignment %q: %q", method, class)
			}
		}
	}
	sepa := config.Methods["sepa"]
	if sepa == "" {
		sepa = SpeedStandard
	}
	if next[sepa].Max < 48 {
		return fmt.Errorf("sepa requires at least 48 hours")
	}
	ranges, assignments = next, config.Methods
	return nil
}
func MethodSpeedClass(method string) SpeedClass {
	if class := assignments[method]; class != "" {
		return class
	}
	switch MethodClass(method) {
	case "instant":
		return SpeedInstant
	case "slow":
		return SpeedSlow
	default:
		return SpeedStandard
	}
}
func MethodWindowPolicy(method string) wire.PaymentMethodPolicy {
	class := MethodSpeedClass(method)
	r := ranges[class]
	if method == "sepa" {
		r.Min = max(48, r.Min)
		r.Default = max(r.Default, r.Min)
	}
	return wire.PaymentMethodPolicy{Method: method, Class: wire.PaymentMethodPolicyClass(class), Min: int(r.Min * 3600), Default: int(r.Default * 3600), Ceil: int(r.Max * 3600)}
}
func WindowPolicies() []wire.PaymentMethodPolicy {
	out := make([]wire.PaymentMethodPolicy, 0, len(catalog.Methods))
	for _, method := range catalog.Methods {
		out = append(out, MethodWindowPolicy(method.ID))
	}
	return out
}
func AdvertisedWindow(method string, requested int64) (int64, bool) {
	p := MethodWindowPolicy(method)
	return requested, requested >= int64(p.Min) && requested <= int64(p.Ceil) && requested%3600 == 0
}
