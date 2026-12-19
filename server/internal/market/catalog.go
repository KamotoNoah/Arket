package market

import (
	_ "embed"
	"encoding/json"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"arket/server/internal/wire"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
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

// ValidPaymentMethod accepts catalog keys for operator settings and filters.
// Signed offers must instead pass ValidPaymentMethods with the actual names.
func ValidPaymentMethod(method string) bool {
	return MethodClass(method) != ""
}

const customMethod = "custom"

// Labels are public, single-line signed text. A pipe separates match proof
// fields. Keep the original bytes, including letter case and internal spaces.
func customPaymentLabel(method string) (string, bool) {
	label, ok := strings.CutPrefix(method, customMethod+":")
	if !ok || label == "" || utf8.RuneCountInString(label) > 40 || strings.TrimSpace(label) != label {
		return "", false
	}
	visible := false
	for _, r := range label {
		if r == '|' || r == utf8.RuneError || unicode.In(r, unicode.Cc, unicode.Cf, unicode.Cs, unicode.Zl, unicode.Zp) {
			return "", false
		}
		if unicode.IsLetter(r) || unicode.IsNumber(r) || unicode.IsSymbol(r) || unicode.IsPunct(r) {
			visible = true
		}
	}
	return label, visible
}

// CatalogMethodID is for policy and filter comparisons only. Payment options,
// listing summaries, and the taker's selection retain the full signed value.
func CatalogMethodID(method string) string {
	if _, ok := customPaymentLabel(method); ok {
		return customMethod
	}
	return method
}

func PaymentMethodName(id string) string {
	if label, ok := customPaymentLabel(id); ok {
		return "Custom · " + label
	}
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

// The display order is the order both parties signed.
func PaymentMethods(options []PaymentOption) []string {
	methods := make([]string, len(options))
	for i, option := range options {
		methods[i] = option.Method
	}
	return methods
}

func ValidPaymentMethods(methods []string) bool {
	if len(methods) < 1 || len(methods) > 4 {
		return false
	}
	var seen [4]string
	for i, method := range methods {
		id := CatalogMethodID(method)
		if method == customMethod || !ValidPaymentMethod(id) {
			return false
		}
		if id == customMethod {
			// Unicode lowercase matches the browser's duplicate check.
			method = cases.Lower(language.Und).String(method)
		}
		if slices.Contains(seen[:i], method) {
			return false
		}
		seen[i] = method
	}
	return true
}
func DraftInactive(t wire.Trade, d TradeDetails, now int64) bool {
	return t.State == "draft" && (d.DiscardedAt > 0 || d.DraftExpiresAt > 0 && now >= d.DraftExpiresAt && len(d.Locks) == 0 && len(d.Funding) == 0)
}
func OfferExpired(d TradeDetails, now int64) bool { return d.PublicUntil > 0 && now >= d.PublicUntil }

func PublicationDeadline(d TradeDetails, now, bondExpiry int64) int64 {
	if !d.ValidFundingTerms() || d.LatestMatchAt <= now || d.SelectedPayment().Seconds < MinWindow {
		return 0
	}
	deadline := min(now+d.PublicDuration, d.LatestMatchAt)
	// Preserve the reserve after both the last possible payment and the maker timeout.
	until := max(deadline+OfferCoverageWindow(d), d.LatestMatchAt+d.Reserve) + d.DirectFunding.FundingWindow
	if bondExpiry < until {
		return 0
	}
	return deadline
}
