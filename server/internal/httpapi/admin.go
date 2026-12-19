package httpapi

import (
	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"github.com/jackc/pgx/v5"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// A bounded, process-local diagnostic buffer. Never capture URLs, query strings,
// bodies, cookies, secrets, invoices or upstream errors. Durable market activity is
// read separately from the existing SQL event log.
const requestLogSize = 500

type requestLog struct {
	mu      sync.Mutex
	started time.Time
	seq     uint64
	rows    []wire.AdminLog
}

func (l *requestLog) addEntry(route, method string, status int, started time.Time, metadata *requestMetadata) {
	if route == "" {
		route = "unmatched API route"
	}
	if method != "NOSTR" {
		method = "OTHER"
	}
	row := wire.AdminLog{At: started.UTC().Format(time.RFC3339Nano), Route: route, Method: method, Status: status, DurationMs: time.Since(started).Milliseconds()}
	actor, trade, action, code := metadata.actor, metadata.trade, metadata.action, metadata.code
	if actor != "" {
		row.Actor = &actor
	}
	if trade != "" {
		row.TradeId = &trade
	}
	if action != "" {
		row.Action = &action
	}
	if code != "" {
		row.Code = &code
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.seq++
	row.Seq = strconv.FormatUint(l.seq, 10)
	if len(l.rows) < requestLogSize {
		l.rows = append(l.rows, row)
	} else {
		l.rows[(l.seq-1)%requestLogSize] = row
	}
}

func (l *requestLog) page(after uint64, q store.AdminQuery) ([]wire.AdminLog, *string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	rows := make([]wire.AdminLog, 0, 51)
	search := strings.ToLower(strings.TrimSpace(q.Search))
	from, _ := time.Parse(time.RFC3339, q.From)
	until, _ := time.Parse(time.RFC3339, q.Until)
	for offset := 0; offset < len(l.rows); offset++ {
		seq := l.seq - uint64(offset)
		r := l.rows[(seq-1)%requestLogSize]
		if after != 0 && seq >= after || q.Filter == "errors" && r.Status < 400 || q.Filter == "client_errors" && (r.Status < 400 || r.Status >= 500) || q.Filter == "server_errors" && r.Status < 500 || q.Filter == "success" && r.Status >= 400 || q.Method != "" && r.Method != q.Method || q.Action != "" && (r.Action == nil || *r.Action != q.Action) {
			continue
		}
		if q.From != "" || q.Until != "" {
			at, _ := time.Parse(time.RFC3339Nano, r.At)
			if q.From != "" && at.Before(from) || q.Until != "" && !at.Before(until) {
				continue
			}
		}
		if search != "" {
			terms := []string{r.Route, r.Method}
			for _, field := range []*string{r.Actor, r.TradeId, r.Action, r.Code} {
				if field != nil {
					terms = append(terms, *field)
				}
			}
			if !strings.Contains(strings.ToLower(strings.Join(terms, " ")), search) {
				continue
			}
		}
		rows = append(rows, r)
		if len(rows) == 51 {
			next := rows[49].Seq
			return rows[:50], &next
		}
	}
	return rows, nil
}

type requestMetadata struct{ actor, trade, action, code string }

// Dashboard filters and labels come from the same list. Wallet writer
// requests share some verbs with trades but have different effects.
//
//go:embed admin-actions.json
var adminActionLabels []byte

var adminActions struct {
	Trade, Events, Requests, Writer map[string]string
}

func init() {
	if err := json.Unmarshal(adminActionLabels, &adminActions); err != nil {
		panic(err)
	}
}

func validAdminAction(view, action string) bool {
	if action == "" {
		return true
	}
	switch view {
	case "activity":
		return adminActions.Trade[action] != "" || adminActions.Events[action] != ""
	case "logs":
		return adminActions.Trade[action] != "" || adminActions.Requests[action] != "" || adminActions.Writer[action] != ""
	}
	return false
}

// Only call after authenticating the signed command. Never retain its payload.
func (a *API) adminCall(ctx context.Context, signed wire.SignedTradeCommand) (result wire.AdminSnapshot, failure *applicationError) {
	if a.TradeAuthority == nil || signed.Command.Action != "admin" || !market.VerifyArbiter(signed, a.TradeAuthority.PublicKey) {
		failure = &applicationError{403, "admin_signature", "Load the platform key to open the dashboard."}
		return
	}
	return a.readAdmin(ctx, []byte(signed.Command.Payload))
}
func (a *API) readAdmin(ctx context.Context, payload []byte) (result wire.AdminSnapshot, failure *applicationError) {
	var p struct {
		store.AdminQuery
		At int64 `json:"at"`
	}
	states := []string{"", "draft", "listed", "paused", "matched", "funded", "payment_sent", "releasing", "completed", "withdrawing", "withdrawn", "cancelling", "refunding", "refunded", "disputed", "adjudicating", "resolved"}
	if json.Unmarshal(payload, &p) != nil || p.At < time.Now().Unix()-120 || p.At > time.Now().Unix()+30 ||
		!slices.Contains([]string{"disputes", "trades", "activity", "logs", "trade"}, p.View) ||
		!slices.Contains([]string{"", "open", "errors", "client_errors", "server_errors", "success"}, p.Filter) ||
		(p.Filter != "" && p.Filter != "open" && p.View != "logs") || (p.Filter == "open" && p.View != "trades" && p.View != "disputes") ||
		len(p.Search) > 128 || !slices.Contains(states, p.State) || !validAdminAction(p.View, p.Action) || !slices.Contains([]string{"", "NOSTR"}, p.Method) ||
		(p.Method != "" && p.View != "logs") || (p.State != "" && p.View == "logs") ||
		((p.From != "" || p.Until != "") && p.View != "activity" && p.View != "logs") ||
		(p.TradeId != "" && (!market.ValidID(p.TradeId) || p.View != "trade" && p.View != "activity")) ||
		(p.View == "trade" && (p.TradeId == "" || p.After != "" || p.Search != "" || p.Filter != "" || p.Action != "" || p.State != "")) {
		failure = &applicationError{400, "admin_query", "Use a fresh signed dashboard query with a supported view and filter."}
		return
	}
	from, fromErr := time.Parse(time.RFC3339, p.From)
	until, untilErr := time.Parse(time.RFC3339, p.Until)
	if p.From != "" && fromErr != nil || p.Until != "" && untilErr != nil || p.From != "" && p.Until != "" && !until.After(from) {
		failure = &applicationError{400, "admin_query", "Use a valid time range with its end after its start."}
		return
	}
	if p.After != "" {
		valid := market.ValidID(p.After)
		if p.View == "activity" || p.View == "logs" {
			n, e := strconv.ParseInt(p.After, 10, 64)
			valid = e == nil && n > 0
		}
		if !valid {
			failure = &applicationError{400, "admin_cursor", "Invalid dashboard page cursor."}
			return
		}
	}
	out := wire.AdminSnapshot{Trades: []wire.Trade{}, Activity: []wire.AdminEvent{}, Logs: []wire.AdminLog{}}
	// Request diagnostics remain available when the market database is down.
	if p.View != "logs" {
		var err error
		out, err = a.Store.AdminSnapshot(ctx, p.AdminQuery)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				failure = &applicationError{404, "trade_missing", "Trade record not found."}
				return
			}
			failure = internalError(err)
			return
		}
	}
	out.CapturedAt = time.Now().UTC().Format(time.RFC3339)
	out.LogsStartedAt = a.requestLogs.started.UTC().Format(time.RFC3339)
	out.Logs = []wire.AdminLog{}
	if p.View == "logs" {
		n, _ := strconv.ParseUint(p.After, 10, 64)
		out.Logs, out.Next = a.requestLogs.page(n, p.AdminQuery)
	}
	result = out
	return
}
