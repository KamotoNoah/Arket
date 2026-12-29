package store

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
)

// Keep the static Trade Lab in sync with the bot without a runtime dependency
// on Go, PostgreSQL or Telegram. Only state-dependent messages need overrides.
func TestTelegramLabMessages(t *testing.T) {
	actions := strings.Fields(`draft discard publish pause resume match pair_bond funding payout replace_payout paid release
		withdraw cancel_early return_cancelled cancel decline retract refund prepared complete chat case_reply dispute renew_escrow
		evidence accept_ruling bitcoin handoff_bitcoin review ruling standing admin open_bitcoin escrow_follow_up maker_penalty
		contribution_returned return_follow_up fund_manually`)
	states := strings.Fields(`draft listed paused matched funded payment_sent releasing completed withdrawing withdrawn
		cancelling refunding refunded disputed adjudicating resolved`)
	status := map[string]string{}
	for _, action := range actions {
		if msg := telegramTradeMessage("{id}", action, ""); msg != "" {
			status[action] = msg
		}
		for _, state := range states {
			if msg := telegramTradeMessage("{id}", action, state); msg != status[action] {
				status[action+":"+state] = msg
			}
		}
	}
	data, err := json.MarshalIndent(map[string]any{
		"status":    status,
		"market":    telegramPremium(0),
		"premium":   strings.Replace(telegramPremium(125), "+1.25", "{percent}", 1),
		"offer":     fmt.Sprintf(tgOfferFormat, "{side}", "{amount}", "{currency}", "{premium}", "{methods}", "{id}"),
		"code":      telegramCodeMessage("{code}"),
		"connected": tgConnected,
		"test":      tgTest,
		"stop":      tgStop,
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	data = append(data, '\n')
	const path = "../../../web/src/dev/telegram-messages.json"
	if os.Getenv("ARKET_UPDATE_TELEGRAM_MESSAGES") == "1" {
		if err := os.WriteFile(path, data, 0644); err != nil {
			t.Fatal(err)
		}
	}
	if saved, err := os.ReadFile(path); err != nil || !bytes.Equal(data, saved) {
		t.Fatal("refresh Trade Lab with: cd server && ARKET_UPDATE_TELEGRAM_MESSAGES=1 go test -count=1 -run '^TestTelegramLabMessages$' ./internal/store")
	}
}
