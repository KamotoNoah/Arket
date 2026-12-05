package market

import (
	"arket/server/internal/wire"
	_ "embed"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"time"
	_ "time/tzdata"
)

const (
	SEPAWindowCap  = 6 * 24 * 3600
	SWIFTWindowCap = 7 * 24 * 3600
	EscrowReserve  = 102 * 3600
)

//go:embed payment_calendar.json
var paymentCalendarJSON []byte

var targetMovableHolidays []string
var brussels *time.Location

func init() {
	var err error
	brussels, err = time.LoadLocation("Europe/Brussels")
	if err != nil {
		panic(err)
	}
	if err := json.Unmarshal(paymentCalendarJSON, &targetMovableHolidays); err != nil {
		panic(err)
	}
}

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
	if method == "sepa-instant" && d.InstantWindow != 0 {
		return d.InstantWindow
	}
	if method == "swift" && d.SWIFT != nil {
		return int64(d.SWIFT.Hours) * 3600
	}
	return d.Window
}

func PaymentWindowCap(method string, window int64) int64 {
	if method == "sepa" {
		return SEPAWindowCap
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

// Check each local date the funding window can reach. For a given date, its
// first admissible instant is the strictest case for the elapsed-hour cap.
func PaymentReadinessAvailable(d TradeDetails, from, until int64) bool {
	if d.PaymentMethod != "sepa" {
		return true
	}
	for at := from; at <= until; {
		if _, _, err := ResolvePaymentTiming(d.PaymentMethod, d.Window, at); err != nil {
			return false
		}
		date := time.Unix(at, 0).In(brussels)
		at = time.Date(date.Year(), date.Month(), date.Day()+1, 0, 0, 0, 0, brussels).Unix()
	}
	return true
}

func ResolvePaymentTiming(method string, window, readyAt int64) (deadline, sendBy int64, err error) {
	if method != "sepa" {
		return readyAt + PaymentWindowCap(method, window), 0, nil
	}
	ready := time.Unix(readyAt, 0).In(brussels)
	if ready.Year() < 2025 || ready.Year() > 2029 {
		return 0, 0, errors.New("regular SEPA is unavailable for this funding date")
	}
	date := time.Date(ready.Year(), ready.Month(), ready.Day(), 12, 0, 0, 0, brussels)
	days := 0
	for date = date.AddDate(0, 0, 1); date.Unix()-readyAt <= SEPAWindowCap; date = date.AddDate(0, 0, 1) {
		if date.Year() < 2025 || date.Year() > 2029 {
			break
		}
		if date.Weekday() == time.Saturday || date.Weekday() == time.Sunday ||
			slices.Contains([]string{"01-01", "05-01", "12-25", "12-26"}, date.Format("01-02")) ||
			slices.Contains(targetMovableHolidays, date.Format("2006-01-02")) {
			continue
		}
		days++
		if days == 1 {
			sendBy = date.Add(-3 * time.Hour).Unix()
			continue
		}
		deadline = date.Add(6 * time.Hour).Unix()
		if deadline-readyAt <= SEPAWindowCap {
			return deadline, sendBy, nil
		}
		break
	}
	return 0, 0, errors.New("regular SEPA is unavailable for this funding date")
}
