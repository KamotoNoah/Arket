package httpapi

import (
	"context"
	"errors"
	"io"
	"net/http"
	"slices"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/store"
	"github.com/jackc/pgx/v5"
)

// A service session can only submit ciphertext signed by a granted persona.
// Plaintext is accepted and returned only by the Amber administration route.
type caseChatRequest[T any] struct {
	market.CaseThread
	After   string `json:"after"`
	Message *T     `json:"message"`
}
type traderMessage struct {
	ID        string `json:"id"`
	Cipher    string `json:"cipher"`
	Signature string `json:"signature"`
}
type arbiterMessage struct {
	ID   string `json:"id"`
	Text string `json:"text"`
}
type openedMessage struct {
	arbiterMessage
	Author    string    `json:"author"`
	CreatedAt time.Time `json:"createdAt"`
}

func caseFailure(err error) *applicationError {
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return &applicationError{404, "case_chat_missing", "Dispute conversation unavailable."}
	case errors.Is(err, market.ErrCaseMessage):
		return &applicationError{400, "case_chat_invalid", "Invalid dispute message."}
	case errors.Is(err, store.ErrCaseChatClosed):
		return &applicationError{409, "case_chat_closed", "The conversation is closed. You can still read existing messages."}
	case errors.Is(err, store.ErrCaseChatFull):
		return &applicationError{409, "case_chat_full", "You have reached the limit of 100 messages in this conversation."}
	case errors.Is(err, store.ErrCaseChatConflict):
		return &applicationError{409, "case_chat_conflict", "A different message already uses this ID."}
	case errors.Is(err, store.ErrCaseChatCursor):
		return &applicationError{409, "case_chat_cursor", "Reload the dispute conversation."}
	default:
		// Do not expose key material, ciphertext or text in an error.
		return &applicationError{503, "case_chat_unavailable", "The dispute conversation is temporarily unavailable."}
	}
}

func (a *API) caseChatCall(ctx context.Context, session authSession, payload string) (any, *applicationError) {
	var req caseChatRequest[traderMessage]
	if len(payload) > 12<<10 || decodeService(payload, &req) != nil {
		return nil, caseFailure(market.ErrCaseMessage)
	}
	if !slices.Contains(session.Actors, req.Participant) {
		return nil, caseFailure(pgx.ErrNoRows)
	}
	var incoming *market.CaseMessage
	if m := req.Message; m != nil {
		incoming = &market.CaseMessage{ID: m.ID, Author: "trader", Cipher: m.Cipher, Signature: m.Signature}
	}
	return a.caseConversation(ctx, req.CaseThread, req.After, incoming, "", false)
}

func (a *API) adminCaseChat(w http.ResponseWriter, r *http.Request) {
	var req caseChatRequest[arbiterMessage]
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 16<<10))
	defer clear(body)
	if err != nil || decodeService(string(body), &req) != nil {
		fail(w, 400, "case_chat_invalid", "Invalid dispute message.")
		return
	}
	var incoming *market.CaseMessage
	var reply string
	if m := req.Message; m != nil {
		incoming = &market.CaseMessage{ID: m.ID, Author: "arbiter"}
		reply = m.Text
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	result, failure := a.caseConversation(ctx, req.CaseThread, req.After, incoming, reply, true)
	if failure != nil {
		fail(w, failure.Status, failure.Code, failure.Message)
		return
	}
	writeJSON(w, 200, result)
}

func (a *API) caseConversation(ctx context.Context, c market.CaseThread, after string, incoming *market.CaseMessage, reply string, admin bool) (any, *applicationError) {
	if !market.ValidID(c.Trade) || !market.ValidID(c.Dispute) || !market.ValidKey(c.Participant) ||
		after != "" && !market.ValidID(after) || incoming != nil && !market.ValidID(incoming.ID) {
		return nil, caseFailure(market.ErrCaseMessage)
	}
	authority := a.TradeAuthority
	if authority == nil || authority.Identity == nil {
		return nil, caseFailure(nil)
	}
	c.Arbiter = authority.PublicKey
	var key [32]byte
	defer clear(key[:])
	var id string
	var prepare func(string, *market.CaseMessage) (market.CaseMessage, error)
	if incoming != nil {
		id = incoming.ID
		prepare = func(peer string, old *market.CaseMessage) (market.CaseMessage, error) {
			var err error
			key, err = authority.CaseChatKey(ctx, peer)
			if err != nil {
				return market.CaseMessage{}, err
			}
			text := reply
			if !admin {
				text, err = c.OpenMessage(key, *incoming)
				if err != nil {
					return market.CaseMessage{}, err
				}
			}
			if old != nil {
				previous, err := c.OpenMessage(key, *old)
				if err != nil || previous != text || old.Author != incoming.Author {
					return market.CaseMessage{}, store.ErrCaseChatConflict
				}
				return *old, nil
			}
			if admin {
				return authority.SealCaseReply(ctx, c, key, id, reply)
			}
			return *incoming, nil
		}
	}
	page, err := a.Store.CaseChat(ctx, c, after, id, prepare)
	if err != nil {
		return nil, caseFailure(err)
	}
	if !admin {
		return page, nil
	}
	if incoming == nil && len(page.Messages) > 0 {
		key, err = authority.CaseChatKey(ctx, page.ChatKey)
		if err != nil {
			return nil, caseFailure(err)
		}
	}
	opened := make([]openedMessage, 0, len(page.Messages))
	for _, m := range page.Messages {
		text, err := c.OpenMessage(key, m)
		if err != nil {
			return nil, caseFailure(err)
		}
		opened = append(opened, openedMessage{arbiterMessage{m.ID, text}, m.Author, m.CreatedAt})
	}
	return map[string]any{"messages": opened, "closed": page.Closed}, nil
}
