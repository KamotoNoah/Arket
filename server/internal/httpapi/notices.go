package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
)

// The unlocked observer authorizes a fresh sealed reply channel for this one
// operation. Only the polling cursor can move, and never below the signed floor.
func (a *API) noticeCall(ctx context.Context, service, channel, payload string) (wire.NoticeResult, *applicationError) {
	var p wire.NoticeRequest
	var out wire.NoticeResult
	if len(payload) > 1024 || decodeService(payload, &p) != nil || !market.ValidKey(p.SessionHash) {
		return out, &applicationError{400, "invalid_input", "Invalid notice request."}
	}
	floor, floorErr := market.Decimal(p.Floor)
	after, err := market.Decimal(p.After)
	if floorErr != nil || err != nil || after < floor {
		return out, &applicationError{400, "invalid_cursor", "Invalid notice cursor."}
	}
	denied := &applicationError{401, "notice_proof", "Notice authorization is unavailable."}
	now := time.Now().Unix()
	if p.Expires <= now || p.Expires > now+6*60*60+30 {
		return out, denied
	}
	var observer string
	err = a.Store.Pool.QueryRow(ctx, `SELECT actor FROM arket_v1.sessions
		WHERE token_hash=$1 AND transport_key<>$2 AND expires_at>now()`, p.SessionHash, channel).Scan(&observer)
	if errors.Is(err, pgx.ErrNoRows) {
		return out, denied
	}
	if err != nil {
		return out, internalError(err)
	}
	signed, _ := json.Marshal([]string{"arket.notice.v1", market.Network, market.Coordinator, service,
		channel, p.SessionHash, p.Floor, strconv.FormatInt(p.Expires, 10)})
	if !market.Verify(observer, p.Signature, signed) {
		return out, denied
	}
	latest, updated, err := a.Store.Notices(ctx, p.SessionHash, observer, after, p.Expires)
	if errors.Is(err, pgx.ErrNoRows) {
		return out, denied
	}
	if err != nil {
		return out, internalError(err)
	}
	if after > latest {
		return out, &applicationError{409, "cursor_reset", "Reload the market snapshot."}
	}
	return wire.NoticeResult{Cursor: strconv.FormatInt(latest, 10), Updated: updated}, nil
}
