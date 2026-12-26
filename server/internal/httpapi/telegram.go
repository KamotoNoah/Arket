package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/store"
)

// A transient observer identity is never authority over persistent settings.
// Bind the exact request to the account, deployment and current relay channel.
type alertProof struct {
	Account   string `json:"account"`
	At        int64  `json:"at"`
	Request   string `json:"request"`
	Signature string `json:"signature"`
}

func (p alertProof) bytes(domain, service, channel, observer string) []byte {
	b, _ := json.Marshal([]any{domain, market.Network, market.Coordinator, service, channel, observer, p.Account, p.At, serviceDigest(p.Request)})
	return b
}

func (a *API) telegramCall(ctx context.Context, service, channel, observer, payload string) (store.TelegramStatus, *applicationError) {
	var proof alertProof
	var req store.TelegramRequest
	var blank store.TelegramStatus
	if len(payload) > 8192 || decodeService(payload, &proof) != nil || decodeService(proof.Request, &req) != nil {
		return blank, &applicationError{400, "telegram_input", "Check the alert settings and try again."}
	}
	now := time.Now().Unix()
	if proof.At < now-120 || proof.At > now+30 || !market.Verify(proof.Account, proof.Signature, proof.bytes("arket.telegram.v1", service, channel, observer)) {
		return blank, &applicationError{403, "telegram_proof", "Wallet authorization expired. Reopen Telegram alerts and try again."}
	}
	username := ""
	if a.TelegramUsername != nil {
		username = a.TelegramUsername()
	}
	out, err := a.Store.TelegramSettings(ctx, proof.Account, username, req)
	if err != nil {
		var refusal store.TelegramRefusal
		if errors.As(err, &refusal) {
			return blank, &applicationError{409, "telegram_settings", string(refusal)}
		}
		return blank, &applicationError{503, "telegram_unavailable", "Telegram settings could not be checked. Try again."}
	}
	return out, nil
}
