package market

import (
	"encoding/json"
	"strings"

	"arket/server/internal/wire"
)

// RetiredTradeCommand refuses obsolete consent, including obsolete fields on
// otherwise current actions. Saved receipts are read separately, without effects.
func RetiredTradeCommand(c wire.TradeCommand) bool {
	if c.Action == "bitcoin_release_session" {
		return true
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal([]byte(c.Payload), &fields) != nil {
		return true
	}
	for field, value := range fields {
		if strings.EqualFold(field, "directFunding") {
			var terms struct {
				BitcoinTakes   bool `json:"bitcoinTakes"`
				AdvancePairing bool `json:"advancePairing"`
			}
			if json.Unmarshal(value, &terms) != nil || (terms.BitcoinTakes || terms.AdvancePairing) {
				return true
			}
		}
		switch strings.ToLower(field) {
		case "boarding", "boardingpayment", "boardingcommitment", "lightning", "lightningfinal",
			"takereview", "bitcoinreleaseapproval", "bitcoinreleasecosigner", "bitcoinreleasedigest", "sellerprotected":
			return true
		case "releaserail":
			var rail string
			if json.Unmarshal(value, &rail) != nil || rail != "ark" {
				return true
			}
		}
	}
	return false
}

// RetiredTradeHeld is a read-only fence, not a format decoder or execution
// path. Leave the entire stored detail and its receipts untouched.
func RetiredTradeHeld(t wire.Trade) bool {
	if t.Details == nil {
		return false
	}
	var evidence struct {
		DirectFunding struct {
			AdvancePairing bool `json:"advancePairing"`
		} `json:"directFunding"`
		Choice            json.RawMessage `json:"bitcoinReleaseChoice"`
		TakeTiming        json.RawMessage `json:"bitcoinTakeTiming"`
		EarlyCancellation struct {
			SellerProtected bool `json:"sellerProtected"`
		} `json:"earlyCancellation"`
		Funding map[string]struct {
			Boarding  json.RawMessage `json:"boarding"`
			Lightning json.RawMessage `json:"lightning"`
		} `json:"funding"`
	}
	if json.Unmarshal([]byte(*t.Details), &evidence) != nil || len(evidence.Choice) != 0 || len(evidence.TakeTiming) != 0 || evidence.EarlyCancellation.SellerProtected || evidence.DirectFunding.AdvancePairing {
		return true
	}
	for _, held := range evidence.Funding {
		if len(held.Boarding) != 0 || len(held.Lightning) != 0 {
			return true
		}
	}
	return false
}
