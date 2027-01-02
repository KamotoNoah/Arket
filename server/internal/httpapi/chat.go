package httpapi

import (
	"context"
	"errors"
	"slices"

	"arket/server/internal/market"
	"github.com/jackc/pgx/v5"
)

func (a *API) chatCall(ctx context.Context, session authSession, payload string) (any, *applicationError) {
	var req struct {
		ID    string   `json:"id"`
		Actor string   `json:"actor"`
		After string   `json:"after"`
		All   bool     `json:"all"`
		Seen  []string `json:"seen"`
	}
	if err := decodeService(payload, &req); err != nil {
		return nil, err
	}
	// Transcript and evidence reads never include a participant's outbox or
	// change a read receipt. A wallet can have several personas in one session.
	if req.Actor == "" && req.Seen == nil {
		return a.tradeChatCall(ctx, session, req.ID, req.All, req.After)
	}
	if !market.ValidID(req.ID) || req.All || req.After != "" && !market.ValidID(req.After) ||
		req.Seen != nil && (req.After != "" || len(req.Seen) == 0 || len(req.Seen) > 100 ||
			slices.ContainsFunc(req.Seen, func(id string) bool { return !market.ValidID(id) })) {
		return nil, &applicationError{400, "invalid_input", "Invalid chat request."}
	}
	if !slices.Contains(session.Actors, req.Actor) {
		return nil, &applicationError{403, "trade_participant", "Chat is private to the trade participants."}
	}
	var reply any = struct{}{}
	var err error
	if req.Seen != nil {
		err = a.Store.MarkChatSeen(ctx, req.ID, req.Actor, req.Seen)
	} else {
		reply, err = a.Store.ChatStatus(ctx, req.ID, req.Actor, req.After)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, &applicationError{409, "chat_closed", "Trade messages are unavailable."}
	}
	if err != nil {
		return nil, internalError(err)
	}
	return reply, nil
}
