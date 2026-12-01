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
var catalog = func() struct {
	Currencies []struct {
		Code     string `json:"code"`
		Decimals int    `json:"decimals"`
		Flag     string `json:"flag"`
	} `json:"currencies"`
	Methods []struct {
		ID    string  `json:"id"`
		Name  string  `json:"name"`
		Class string  `json:"class"`
		Asset *string `json:"asset"`
	} `json:"methods"`
} {
	var value struct {
		Currencies []struct {
			Code     string `json:"code"`
			Decimals int    `json:"decimals"`
			Flag     string `json:"flag"`
		} `json:"currencies"`
		Methods []struct {
			ID    string  `json:"id"`
			Name  string  `json:"name"`
			Class string  `json:"class"`
			Asset *string `json:"asset"`
		} `json:"methods"`
	}
	if err := json.Unmarshal(catalogJSON, &value); err != nil {
		panic(err)
	}
	return value
}()

func CurrencyDecimals(code string) (int, bool) {
	for _, currency := range catalog.Currencies {
		if currency.Code == code {
			return currency.Decimals, true
		}
	}
	return 0, false
}
func ValidPaymentMethod(method string) bool {
	return slices.ContainsFunc(catalog.Methods, func(value struct {
		ID    string  `json:"id"`
		Name  string  `json:"name"`
		Class string  `json:"class"`
		Asset *string `json:"asset"`
	}) bool {
		return value.ID == method
	})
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
	if len(methods) < 1 || len(methods) > 8 {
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
	coverage := d.Window + 30
	if d.DirectFunding != nil {
		coverage += d.DirectFunding.FundingWindow
	}
	if bondExpiry < deadline+coverage {
		return 0
	}
	return deadline
}
