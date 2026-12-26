package httpapi

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/webpush"
)

func (a *API) webPushCall(ctx context.Context, service, channel, observer, payload string) (store.WebPushStatus, *applicationError) {
	var proof alertProof
	var req store.WebPushRequest
	var blank store.WebPushStatus
	if len(payload) > 4096 || decodeService(payload, &proof) != nil || decodeService(proof.Request, &req) != nil ||
		(req.Action != "status" && req.Action != "subscribe" && req.Action != "renew" && req.Action != "unsubscribe") ||
		(req.Action != "status" || req.Endpoint != "") && !webpush.ValidEndpoint(req.Endpoint) {
		return blank, &applicationError{400, "web_push_input", "This browser’s notification service is not supported."}
	}
	now := time.Now().Unix()
	signed := proof.bytes("arket.web-push.v1", service, channel, observer)
	if proof.At < now-120 || proof.At > now+30 || !market.Verify(proof.Account, proof.Signature, signed) {
		return blank, &applicationError{403, "web_push_proof", "Wallet authorization expired. Reopen browser alerts and try again."}
	}
	out, err := a.Store.WebPushSettings(ctx, proof.Account, a.WebPushPublicKey, serviceDigestBytes(signed), req)
	if errors.Is(err, store.ErrWebPushSettings) {
		return blank, &applicationError{409, "web_push_settings", "Reopen browser alerts and check this device’s subscription."}
	}
	if err != nil {
		return blank, &applicationError{503, "web_push_unavailable", "Browser alerts are unavailable. Try again later."}
	}
	return out, nil
}

// Share the existing PostgreSQL listener. Wake-ups carry no authority. A
// reconnect, process restart or missed hint resumes at the committed cursor.
func (a *API) MonitorWebPush(ctx context.Context, send func(context.Context, string) int) {
	wake, stop := a.Hub.subscribe()
	defer stop()
	var nextSweep time.Time
	dispatch := true
	for ctx.Err() == nil {
		var err error
		if time.Now().After(nextSweep) {
			if err = a.Store.CleanWebPush(ctx); err == nil {
				nextSweep = time.Now().Add(time.Minute)
			}
			dispatch = true
		}
		if dispatch && err == nil {
			dispatch, err = a.Store.DispatchWebPushEvents(ctx)
		}
		var item *store.PushDelivery
		var wait time.Duration
		if err == nil {
			item, wait, err = a.Store.ClaimWebPush(ctx)
		}
		if item != nil {
			status := send(ctx, item.Endpoint)
			expired := status == http.StatusNotFound || status == http.StatusGone
			retry := status == 0 || status == http.StatusRequestTimeout || status == http.StatusTooManyRequests || status >= 500
			if !expired && (status < 200 || status >= 300) && ctx.Err() == nil {
				slog.Warn("Web Push delivery failed", "status", status)
			}
			err = a.Store.FinishWebPush(ctx, *item, expired, retry)
		}
		if err != nil {
			if ctx.Err() == nil {
				slog.Warn("Web Push event processing unavailable")
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(5 * time.Second):
			}
			dispatch = true
			continue
		}
		if dispatch {
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-wake:
			dispatch = true
		case <-time.After(min(wait, time.Until(nextSweep))):
		}
	}
}
