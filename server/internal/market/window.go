package market

import (
	"fmt"
	"maps"
	"slices"

	"arket/server/internal/wire"
)

// The payment method determines the category for new drafts. Accepted terms
// retain their own category, payment window and optional chat window.
type SpeedClass string

const (
	SpeedInstant  SpeedClass = "instant"
	SpeedStandard SpeedClass = "regular"
	SpeedSlow     SpeedClass = "slow"
)

type HourRange struct {
	Min     int64 `json:"min"`
	Default int64 `json:"default"`
	Max     int64 `json:"max"`
}

// These are the outer bounds understood by wallets, independent of today's
// advertised choices. Old signed funding windows remain valid after a restart.
const (
	MinWindow            int64 = 4 * 3600
	MinFundingWindow     int64 = 7200
	DefaultFundingWindow int64 = 10800
	MaxFundingWindow     int64 = 24 * 3600
	FundingWindowStep    int64 = 1800
	BitcoinFundingCutoff int64 = 1800
)

// WindowConfig accepts overrides for any subset of the three speed classes.
// Methods not listed here keep their assignment from the shared catalog.
type WindowConfig struct {
	Classes        map[SpeedClass]HourRange                `json:"classes"`
	Methods        map[string]SpeedClass                   `json:"methods"`
	ChatHours      map[SpeedClass]int64                    `json:"chat_hours"`
	FundingWindows map[SpeedClass]wire.FundingWindowPolicy `json:"funding_windows"`
}

func DefaultWindowConfig() WindowConfig {
	regular := wire.FundingWindowPolicy{Choices: []int{7200, 10800, 14400, 18000, 21600, 25200, 28800}, Default: int(DefaultFundingWindow)}
	return WindowConfig{
		// Whole hours from verified readiness to pay and confirm receipt.
		Classes: map[SpeedClass]HourRange{
			SpeedInstant: {4, 6, 24}, SpeedStandard: {24, 24, 48}, SpeedSlow: {48, 72, 168},
		},
		Methods: map[string]SpeedClass{},
		// Zero lets chat follow the maker's selected payment window.
		ChatHours: map[SpeedClass]int64{SpeedInstant: 0, SpeedStandard: 0, SpeedSlow: 0},
		// Funding starts at match. Durations are seconds, including half hours.
		FundingWindows: map[SpeedClass]wire.FundingWindowPolicy{
			SpeedInstant:  {Choices: []int{7200, 9000, 10800}, Default: 9000},
			SpeedStandard: regular,
			SpeedSlow:     {Choices: slices.Clone(regular.Choices), Default: regular.Default},
		},
	}
}

var windows = DefaultWindowConfig()

func MakerFundingWindows() wire.FundingWindows {
	p := windows.FundingWindows
	return wire.FundingWindows{Instant: p[SpeedInstant], Regular: p[SpeedStandard], Slow: p[SpeedSlow]}
}

// Mixed offers have one funding window. The fastest category sets the menu,
// regardless of method order or which payment method the taker later chooses.
func draftFundingWindowAllowed(options []PaymentOption, seconds int64) bool {
	if len(options) == 0 || !ValidFundingWindow(seconds) {
		return false
	}
	class := SpeedSlow
	for _, option := range options {
		switch option.Class {
		case SpeedInstant:
			return slices.Contains(windows.FundingWindows[SpeedInstant].Choices, int(seconds))
		case SpeedStandard:
			class = SpeedStandard
		}
	}
	return slices.Contains(windows.FundingWindows[class].Choices, int(seconds))
}

func ValidFundingWindow(seconds int64) bool {
	return seconds >= MinFundingWindow && seconds <= MaxFundingWindow && seconds%FundingWindowStep == 0
}

// The maker timeout must be an absolute timestamp representable in the bond script.
func (d *TradeDetails) ValidFundingTerms() bool {
	seconds := d.DirectFunding.FundingWindow
	return (!d.DirectFunding.ReadyOnJoint || d.DirectFunding.AutoPairBuyer && d.DirectFunding.AutoPairSellerMaxSats == "") &&
		ValidFundingWindow(seconds) && d.LatestMatchAt >= 500000000 && d.LatestMatchAt <= 0xffffffff-seconds
}

func FundingAdmissionClosed(tradeID string, d TradeDetails, now int64) bool {
	return !d.ValidFundingTerms() ||
		VerifyMatch(tradeID, d, d.Arbiter) != nil ||
		d.FundingDeadline != d.MatchedAt+d.DirectFunding.FundingWindow ||
		now >= d.FundingDeadline
}

// ConfigureOfferWindows runs once at startup. Validate all overrides before
// publishing a snapshot, and detach all caller-owned maps and slices.
func ConfigureOfferWindows(config WindowConfig, limits wire.OfferLimits) error {
	next := DefaultWindowConfig()
	for class, r := range config.Classes {
		if _, ok := next.Classes[class]; !ok || r.Min < MinWindow/3600 || r.Min > r.Default || r.Default > r.Max || r.Max > 168 {
			return fmt.Errorf("invalid payment range for %q (require 4 <= min <= default <= max <= 168 hours)", class)
		}
		next.Classes[class] = r
	}
	for method, class := range config.Methods {
		if _, ok := next.Classes[class]; !ok || !ValidPaymentMethod(method) {
			return fmt.Errorf("invalid payment assignment %q: %q", method, class)
		}
	}
	next.Methods = maps.Clone(config.Methods)
	if methodEnabled(limits, "sepa") && next.Classes[next.speedClass("sepa")].Max < 48 {
		return fmt.Errorf("sepa requires at least 48 hours")
	}
	for class, hours := range config.ChatHours {
		if _, ok := next.Classes[class]; !ok || hours < 0 || hours > 168 {
			return fmt.Errorf("invalid chat_hours for %q (require 0–168 hours)", class)
		}
		next.ChatHours[class] = hours
	}
	for class, p := range config.FundingWindows {
		if _, ok := next.Classes[class]; !ok || !slices.Contains(p.Choices, p.Default) {
			return fmt.Errorf("invalid funding_windows for %q (default must be one of the choices)", class)
		}
		p.Choices = slices.Clone(p.Choices)
		slices.Sort(p.Choices)
		for i, seconds := range p.Choices {
			if !ValidFundingWindow(int64(seconds)) || i > 0 && seconds == p.Choices[i-1] {
				return fmt.Errorf("invalid funding_windows choice %d for %q (require unique 7200–86400 seconds in 1800-second steps)", seconds, class)
			}
		}
		next.FundingWindows[class] = p
	}
	windows = next
	return nil
}

func (cfg WindowConfig) speedClass(method string) SpeedClass {
	method = CatalogMethodID(method)
	if class := cfg.Methods[method]; class != "" {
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

func MethodSpeedClass(method string) SpeedClass { return windows.speedClass(method) }

func MethodWindowPolicy(method string) wire.PaymentMethodPolicy {
	class := MethodSpeedClass(method)
	r := windows.Classes[class]
	if method == "sepa" {
		r.Min = max(48, r.Min)
		r.Default = max(r.Default, r.Min)
	}
	policy := wire.PaymentMethodPolicy{Method: method, Class: wire.PaymentMethodPolicyClass(class), Min: int(r.Min * 3600), Default: int(r.Default * 3600), Ceil: int(r.Max * 3600)}
	if seconds := int(windows.ChatHours[class] * 3600); seconds > 0 {
		policy.ChatSeconds = &seconds
	}
	return policy
}

func WindowPolicies() []wire.PaymentMethodPolicy {
	out := make([]wire.PaymentMethodPolicy, 0, len(catalog.Methods))
	for _, method := range catalog.Methods {
		if !methodEnabled(offerLimits, method.ID) {
			continue
		}
		out = append(out, MethodWindowPolicy(method.ID))
	}
	return out
}

func AdvertisedWindow(method string, requested int64) (int64, bool) {
	p := MethodWindowPolicy(method)
	return requested, requested >= int64(p.Min) && requested <= int64(p.Ceil) && requested%3600 == 0
}

// Only draft admission checks current categories and timing menus. A taker
// accepts the exact signed options, even if the menu has changed since.
func draftOptionAllowed(opt PaymentOption, currency string, swift *wire.SWIFTProfile) bool {
	if opt.Class != MethodSpeedClass(opt.Method) || opt.ChatSeconds != windows.ChatHours[opt.Class]*3600 {
		return false
	}
	if !methodSupportsCurrency(opt.Method, currency) {
		return false
	}
	if opt.Method == "swift" {
		return swift != nil && currency == swift.Currency && slices.Contains(swiftProfiles, *swift) && opt.Seconds == int64(swift.Hours)*3600
	}
	_, ok := AdvertisedWindow(opt.Method, opt.Seconds)
	return ok
}
