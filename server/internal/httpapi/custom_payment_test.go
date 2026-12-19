package httpapi

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"unicode/utf16"

	"arket/server/internal/market"
	"arket/server/internal/wire"
)

func TestCustomPaymentDraft(t *testing.T) {
	api, maker, _, listed, _, _ := listedOffer(t, "buyer")
	d, err := market.ReadDetails(listed)
	if err != nil {
		t.Fatal(err)
	}
	d.Maker.Key = freshMakerKey(t)
	draft := wire.Trade{Id: "1fd4eb3a-5ca6-464c-8911-ad807be67e42", Revision: "0"}
	payload := market.TradePayload{
		MakerRole: "buyer", Minimum: "100000", Principal: "100000", Fiat: "10000",
		Generation: d.Generation, Person: &d.Maker,
	}
	for _, methods := range [][]string{{"custom"}, {"custom:"}, {"custom:Line\nbreak"}, {"custom:A|B"}, {"custom:Pay", "custom:PAY"}} {
		payload.PaymentOptions = fixturePaymentOptions(methods...)
		maker.call(t, "command", tradeSigned(maker, draft, "draft", payload), 400, nil)
	}
	payload.PaymentOptions = fixturePaymentOptions("custom:São  Paulo", "ach", "custom:銀行 A 🪙")
	// The signed command envelope accepts printable ASCII. Escape non-ASCII
	// UTF-16 units as JSON, then sign the exact bytes sent to the coordinator.
	raw := tradeSigned(maker, draft, "draft", payload).Command.Payload
	var escaped strings.Builder
	for _, unit := range utf16.Encode([]rune(raw)) {
		if unit > 126 {
			fmt.Fprintf(&escaped, "\\u%04x", unit)
		} else {
			escaped.WriteByte(byte(unit))
		}
	}
	signed := signFixtureTrade(maker, draft, "draft", json.RawMessage(escaped.String()))
	var receipt wire.Receipt
	maker.call(t, "command", signed, 200, &receipt)
	saved, err := api.Store.Trade(t.Context(), []string{maker.actor}, draft.Id, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, trade := range []wire.Trade{receipt.Trade, saved} {
		terms, err := market.ReadDetails(trade)
		if err != nil || terms.PaymentMethod != payload.PaymentOptions[0].Method ||
			!slices.Equal(terms.PaymentOptions, payload.PaymentOptions) ||
			terms.MakerConsent.Signature != signed.Signature {
			t.Fatal("custom payment names, ordering or signed consent changed", err)
		}
	}
}
