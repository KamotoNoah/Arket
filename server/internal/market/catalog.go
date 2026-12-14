package market

import (
	"arket/server/internal/wire"
	_ "embed"
	"encoding/json"
	"slices"
)

// Shared factual catalog; UI imports the same JSON. Values are signed terms,
// not payment integrations or evidence that a fiat payment has occurred.
//
//go:embed catalog.json
var catalogJSON []byte
var catalog struct {
	Currencies []struct {
		Code     string
		Decimals int
	}
	Methods []struct {
		ID    string
		Name  string
		Class string
	}
}

func init() {
	if err := json.Unmarshal(catalogJSON, &catalog); err != nil {
		panic(err)
	}
}

func CurrencyDecimals(code string) (int, bool) {
	for _, currency := range catalog.Currencies {
		if currency.Code == code {
			return currency.Decimals, true
		}
	}
	return 0, false
}
func ValidPaymentMethod(method string) bool {
	return MethodClass(method) != ""
}

func PaymentMethodName(id string) string {
	for _, method := range catalog.Methods {
		if method.ID == id {
			return method.Name
		}
	}
	return ""
}

// MethodClass reads a method's settlement-speed class from the shared
// catalog: one source of truth for the server and the client.
func MethodClass(method string) string {
	for _, value := range catalog.Methods {
		if value.ID == method {
			return value.Class
		}
	}
	return ""
}

// Offered methods are bounded signed terms. The scalar method is the selected rail.
func ValidPaymentMethods(methods []string) bool {
	if len(methods) < 1 || len(methods) > 4 {
		return false
	}
	for i, method := range methods {
		if !ValidPaymentMethod(method) || slices.Contains(methods[:i], method) {
			return false
		}
	}
	return true
}
func DraftInactive(t wire.Trade, d TradeDetails, now int64) bool {
	return t.State == "draft" && (d.DiscardedAt > 0 || d.DraftExpiresAt > 0 && now >= d.DraftExpiresAt && len(d.Locks) == 0 && len(d.Funding) == 0)
}
func OfferExpired(d TradeDetails, now int64) bool { return d.PublicUntil > 0 && now >= d.PublicUntil }

func PublicationDeadline(d TradeDetails, now, bondExpiry int64) int64 {
	deadline := now + d.PublicDuration
	if d.LatestMatchAt > 0 {
		deadline = min(deadline, d.LatestMatchAt)
		if deadline <= now {
			return 0
		}
	}
	coverage := OfferCoverageWindow(d)
	if d.DirectFunding != nil {
		// A long draft can put the signed maker timeout past the last
		// possible payment deadline. Keep the reserve after both.
		coverage = max(coverage, d.LatestMatchAt-deadline+d.ReserveSeconds())
		coverage += d.DirectFunding.FundingWindow
	}
	if bondExpiry < deadline+coverage {
		return 0
	}
	return deadline
}
