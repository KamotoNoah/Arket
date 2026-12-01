package market

import (
	"strconv"
	"strings"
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
	SpeedFast     SpeedClass = "fast"
	SpeedStandard SpeedClass = "standard"
	SpeedSlow     SpeedClass = "slow"
)

// DefaultWindow is the coordinator's default trading window for the class.
// Ceil is the tightest upper bound any offer in this class may set.
type WindowPolicy struct {
	Class   string `json:"class"`
	Default int64  `json:"default"` // seconds
	Ceil    int64  `json:"ceil"`    // seconds
}

// MinWindow is the product floor for new offers. Operator settings and maker
// choices cannot go below it; it covers payment plus confirmation.
const MinWindow int64 = 4 * 3600

const (
	MinFundingWindow     int64 = 3600
	DefaultFundingWindow int64 = 5400
	MaxFundingWindow     int64 = 28800
	FundingWindowStep    int64 = 300
	BitcoinFundingCutoff int64 = 1800
)

func ValidFundingWindow(seconds int64) bool {
	return seconds >= MinFundingWindow && seconds <= MaxFundingWindow && seconds%FundingWindowStep == 0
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

var speedWindows = map[SpeedClass]WindowPolicy{
	SpeedInstant:  {string(SpeedInstant), MinWindow, 24 * 3600},
	SpeedFast:     {string(SpeedFast), 6 * 3600, 12 * 3600},
	SpeedStandard: {string(SpeedStandard), 24 * 3600, 48 * 3600},
	SpeedSlow:     {string(SpeedSlow), 72 * 3600, 7 * 24 * 3600},
}

// methodSpeed maps each catalog method to its rail's settlement band.
// Instant rails settle in seconds-to-minutes; fast rails in minutes-to-hours;
// standard rails in hours-to-a-day; slow rails involve physical logistics.
// MethodSpeedClass returns the settlement band from the shared catalog: the
// JSON is the one source of truth for the server and the client.
func MethodSpeedClass(method string) SpeedClass {
	if class := MethodClass(method); class != "" {
		return SpeedClass(class)
	}
	return SpeedStandard
}

// PaymentWindow returns the default and ceiling windows for a method's class.
func PaymentWindow(method string) WindowPolicy {
	return speedWindows[MethodSpeedClass(method)]
}

// ApplyWindowEnv overrides class policies from environment variables:
// ARKET_WINDOW_<CLASS> and ARKET_CEIL_<CLASS> in seconds. Invalid or
// inverted values keep the built-in defaults.
func ApplyWindowEnv(getenv func(string) string) {
	for class := range speedWindows {
		name := strings.ToUpper(string(class))
		policy := speedWindows[class]
		if raw := getenv("ARKET_WINDOW_" + name); raw != "" {
			// Configuration can lengthen the class default, never lower it
			// below the product floor, and every advertised value must itself
			// be whole-hour admissible so no advertised choice is rejected on
			// submission.
			if seconds, err := strconv.ParseInt(raw, 10, 64); err == nil && seconds >= MinWindow && seconds%3600 == 0 {
				policy.Default = seconds
			}
		}
		if raw := getenv("ARKET_CEIL_" + name); raw != "" {
			if seconds, err := strconv.ParseInt(raw, 10, 64); err == nil && seconds >= policy.Default && seconds%3600 == 0 {
				policy.Ceil = seconds
			}
		}
		if policy.Ceil < policy.Default {
			policy.Ceil = policy.Default
		}
		speedWindows[class] = policy
	}
}

// WindowPolicies returns every class policy for client advertisement.
func WindowPolicies() []WindowPolicy {
	return []WindowPolicy{
		speedWindows[SpeedInstant],
		speedWindows[SpeedFast],
		speedWindows[SpeedStandard],
		speedWindows[SpeedSlow],
	}
}

// AdvertisedWindow validates the exact duration both participants reviewed.
// The maker chooses within the rail's advertised bounds — at least the product
// floor and no longer than the class ceiling — and the coordinator stores the
// reviewed number verbatim, so the signed consent and the stored terms always
// agree. There is no unset or default execution path for current-format offers.
func AdvertisedWindow(method string, requested int64) (int64, bool) {
	policy := speedWindows[MethodSpeedClass(method)]
	// Whole hours only: a maker choice that is not an hour boundary makes the
	// shared deadline ambiguous across the UI and the recovery view.
	if requested < MinWindow || requested > policy.Ceil || requested%3600 != 0 {
		return 0, false
	}
	return requested, true
}
