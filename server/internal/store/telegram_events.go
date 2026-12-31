package store

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
)

// Side is the subscriber's side of a new trade, opposite the maker's role.
// An omitted bound is open. Minor units are meaningful only with a currency.
type TelegramRule struct {
	Side     string `json:"side"`
	Currency string `json:"currency"`
	Method   string `json:"method"`
	MinMinor string `json:"minMinor,omitempty"`
	MaxMinor string `json:"maxMinor,omitempty"`
	MinBps   *int   `json:"minBps,omitempty"`
	MaxBps   *int   `json:"maxBps,omitempty"`
}

type TelegramPreferences struct {
	Trades bool           `json:"trades"`
	Offers bool           `json:"offers"`
	Rules  []TelegramRule `json:"rules"`
}

func (p TelegramPreferences) Valid() bool {
	if len(p.Rules) > 8 || p.Offers && len(p.Rules) == 0 {
		return false
	}
	for _, rule := range p.Rules {
		if rule.Side != "buy" && rule.Side != "sell" && rule.Side != "either" {
			return false
		}
		if rule.Currency == "" {
			if rule.MinMinor != "" || rule.MaxMinor != "" {
				return false
			}
		} else if _, ok := market.CurrencyDecimals(rule.Currency); !ok {
			return false
		}
		if rule.Method != "" && !market.ValidPaymentMethod(rule.Method) {
			return false
		}
		if _, _, ok := minorRange(rule.MinMinor, rule.MaxMinor); !ok {
			return false
		}
		if rule.MinBps != nil && !validPremium(*rule.MinBps) ||
			rule.MaxBps != nil && !validPremium(*rule.MaxBps) ||
			rule.MinBps != nil && rule.MaxBps != nil && *rule.MinBps > *rule.MaxBps {
			return false
		}
	}
	return true
}

func validPremium(value int) bool { return value >= -9999 && value <= 99900 }

func minorRange(low, high string) (int64, int64, bool) {
	if low == "" {
		low = "1"
	}
	if high == "" {
		high = "1000000000"
	}
	minMinor, errMin := market.Decimal(low)
	maxMinor, errMax := market.Decimal(high)
	return minMinor, maxMinor, errMin == nil && errMax == nil && minMinor > 0 && minMinor <= maxMinor && maxMinor <= 1_000_000_000
}

// Only fields from the public listing summary may enter an offer alert.
type telegramOffer struct {
	side, currency string
	methods        []string
	low, high      int64
	bps, decimals  int
}

func readTelegramOffer(t wire.Trade, now int64) (telegramOffer, bool) {
	d := t.ListingDisplay
	decimals, known := market.CurrencyDecimals(t.FiatCurrency)
	if !known || t.State != "listed" || d == nil || !market.ValidPaymentMethods(d.Methods) ||
		d.PublicUntil != nil && *d.PublicUntil != 0 && *d.PublicUntil <= now {
		return telegramOffer{}, false
	}
	o := telegramOffer{currency: t.FiatCurrency, decimals: decimals}
	// Both filtering and outgoing messages use catalog keys. Never forward
	// user-supplied method names or links to Telegram.
	for _, method := range d.Methods {
		id := market.CatalogMethodID(method)
		if !slices.Contains(o.methods, id) {
			o.methods = append(o.methods, id)
		}
	}
	switch t.MakerRole {
	case "buyer":
		o.side = "sell"
	case "seller":
		o.side = "buy"
	default:
		return telegramOffer{}, false
	}
	if d.PremiumBps != nil {
		o.bps = *d.PremiumBps
	}
	low, high := t.FiatMinor, t.FiatMinor
	if d.MinimumFiat != nil {
		low = *d.MinimumFiat
	}
	if t.MaximumFiatMinor != nil {
		high = *t.MaximumFiatMinor
	}
	var ok bool
	o.low, o.high, ok = minorRange(low, high)
	return o, ok && low != "" && high != "" && validPremium(o.bps)
}

func (o telegramOffer) matches(rule TelegramRule) bool {
	if rule.Side != "either" && rule.Side != o.side ||
		rule.Currency != "" && rule.Currency != o.currency ||
		rule.Method != "" && !slices.ContainsFunc(o.methods, func(id string) bool {
			return id == rule.Method || rule.Method == "amazon-giftcard" && strings.HasPrefix(id, "amazon-giftcard-")
		}) ||
		rule.MinBps != nil && o.bps < *rule.MinBps ||
		rule.MaxBps != nil && o.bps > *rule.MaxBps {
		return false
	}
	// A taker can choose any amount in the intersection, including an endpoint.
	low, high, valid := minorRange(rule.MinMinor, rule.MaxMinor)
	return valid && low <= o.high && high >= o.low
}

const tgOfferFormat = "New offer · %s BTC\n%s %s · %s\n%s\nFind offer %s in Arket."

func telegramPremium(bps int) string {
	if bps == 0 {
		return "Market price"
	}
	return fmt.Sprintf("Premium %+.2f%%", float64(bps)/100)
}

func (o telegramOffer) message(shortID string) string {
	amount := func(minor int64) string {
		s := fmt.Sprintf("%0*d", o.decimals+1, minor)
		if o.decimals == 0 {
			return s
		}
		at := len(s) - o.decimals
		return s[:at] + "." + s[at:]
	}
	total := amount(o.low)
	if o.low != o.high {
		total += "–" + amount(o.high)
	}
	methods := make([]string, len(o.methods))
	for i, id := range o.methods {
		methods[i] = market.PaymentMethodName(id)
	}
	side := "Buy"
	if o.side == "sell" {
		side = "Sell"
	}
	return fmt.Sprintf(tgOfferFormat, side, total, o.currency, telegramPremium(o.bps), strings.Join(methods, ", "), shortID)
}

func telegramTradeMessage(shortID, action, state string) string {
	status := telegramStatus(action, state)
	if status == "" {
		return ""
	}
	return "Trade " + shortID + "\n" + status
}

// Use committed transitions, not a state label alone. Declining cancellation
// can restore payment_sent without a second payment report. The chat alert
// is fixed text. The dispatcher never reads either conversation's contents.
func telegramStatus(action, state string) string {
	switch action {
	case "publish":
		if state == "listed" {
			return "Your offer is live."
		}
		if state == "paused" {
			return "Your offer could not go live. Review it in Arket."
		}
	case "match":
		if state == "funded" {
			return "Offer accepted. The payment window is open. Review the trade in Arket."
		}
		return "Offer accepted. Open the trade in Arket."
	case "fund_manually":
		if state == "matched" {
			return "Open Arket to fund your sale manually."
		}
	case "chat":
		return "New message from your trading partner."
	case "case_reply":
		if state == "disputed" {
			return "The arbiter replied to you. Open Arket to read the reply."
		}
	case "pause":
		return "Your offer is paused."
	case "resume":
		return "Your offer is live again."
	case "payout":
		return "Escrow is funded. The trade is ready for payment."
	case "paid":
		return "The buyer reported payment. This does not confirm receipt."
	case "release":
		return "Release is in progress."
	case "withdraw":
		switch state {
		case "paused":
			return "Offer paused. Check your deposit return in Arket."
		case "withdrawing":
			return "Your offer closed. The deposit return is in progress."
		case "withdrawn":
			return "Your offer deposit was returned."
		}
	case "cancel":
		return "Cancellation requested. Review the trade in Arket."
	case "decline":
		return "The cancellation request was declined."
	case "retract":
		return "The cancellation request was withdrawn."
	case "cancel_early":
		// The two returns can require independent wallet approvals.
		return "Trade cancelled. Check your deposit return in Arket."
	case "refund":
		return "Trade cancelled. Returns are in progress."
	case "dispute":
		return "A dispute was opened. Review the case in Arket."
	case "ruling":
		return "A ruling is ready for review in Arket."
	case "open_bitcoin":
		return "A unilateral exit is available for review in Arket."
	case "accept_ruling":
		if state == "disputed" {
			return "A trader selected unilateral exit for this ruling."
		}
		return "The ruling was approved. Settlement is in progress."
	case "bitcoin":
		return "The unilateral exit was approved."
	case "escrow_follow_up":
		return "Your escrow needs attention. Open the trade in Arket."
	case "contribution_returned":
		if state == "refunding" {
			return "Your funds have returned. Compensation settles separately."
		}
	case "return_follow_up":
		if state == "refunding" {
			return "Open Arket to approve a batch return of your funds."
		}
	case "review", "complete", "maker_penalty":
		// Payment readiness still needs the buyer's wallet after pairing.
		if action == "complete" && state == "matched" {
			return "The maker locked their funds. Check the trade in Arket."
		}
		// The coordinator records observed renewals, withdrawals and early
		// returns as reviews when they settle through a batch.
		if action == "review" && state == "disputed" {
			return "Escrow renewed. Review the dispute in Arket."
		}
		switch state {
		case "completed":
			return "Trade completed. Funds were released."
		case "resolved":
			return "Dispute resolved. The payout was confirmed."
		case "withdrawn":
			return "Your offer deposit was returned."
		case "refunded":
			return "Cancellation returns were confirmed."
		}
	}
	return ""
}

type telegramEvent struct {
	Seq      int64
	TradeID  string
	Revision string
	Action   string
	State    string
	Listing  *wire.Trade
}

// A listing_changed row can also signal removal or a revision to an already
// visible listing. Only a transition into the public book is a new offer.
// Retain ignored rows in the page so its cursor always advances.
// For chat, events_trade_order gives the preceding trader message in either
// direction. Even a silent reply resets the gap, across pages and restarts.
const telegramEventsSQL = `
 SELECT e.seq,e.trade_id,e.revision::text,
   CASE WHEN (e.kind='trade_changed' AND e.action<>'chat') OR e.action='escrow_follow_up'
        OR (e.kind='chat_changed' AND e.action='case_reply' AND cardinality(e.audience)=1)
        OR (e.kind='chat_changed' AND e.action='chat' AND e.occurred_at IS NOT NULL
            AND e.actor IN (t.maker,t.taker) AND e.actor=ANY(e.audience)
            AND e.state IN ('matched','funded','payment_sent','cancelling')
            AND e.occurred_at>coalesce((
              SELECT prev.occurred_at+interval '5 minutes' FROM arket_v1.events prev
              WHERE prev.trade_id=e.trade_id AND prev.seq<e.seq
                AND prev.kind='chat_changed' AND prev.action='chat' AND prev.occurred_at IS NOT NULL
              ORDER BY prev.seq DESC LIMIT 1
            ),'-infinity'::timestamptz))
        THEN coalesce(e.action,'') ELSE '' END,coalesce(e.state,''),
   CASE WHEN e.kind='listing_changed' AND e.state IS DISTINCT FROM 'removed'
       AND t.state='listed' AND t.revision=e.revision
       AND EXISTS (SELECT 1 FROM arket_v1.events publication
         WHERE publication.trade_id=e.trade_id AND publication.revision=e.revision
         AND publication.kind='trade_changed' AND publication.state='listed'
         AND publication.action IN ('publish','resume'))
     THEN e.listing END
 FROM arket_v1.events e JOIN arket_v1.trades t ON t.id=e.trade_id
 WHERE e.seq BETWEEN $1 AND $2 ORDER BY e.seq LIMIT 32`

// Recheck prompts both before queueing and on every delivery attempt. A
// confirmed result still belongs in the history after the trade advances.
const telegramTradeCurrent = `CASE
 WHEN e.action='chat' THEN t.state IN ('matched','funded','payment_sent','cancelling')
 WHEN e.action='fund_manually' THEN ` + manualFundingDue + `
 WHEN e.action='payout' OR (e.action='match' AND e.state='funded') THEN t.state='funded' AND (t.details::jsonb->>'deadline')::bigint>extract(epoch FROM now())
 WHEN e.action='return_follow_up' THEN t.state='refunding'
   AND t.details::jsonb->'earlyCancellation'->'returns'->t.taker->>'swept'='true'
   AND NOT (t.details::jsonb->'earlyCancellation'->'returns'->t.taker ?| ARRAY['batch','observed'])
 WHEN e.action='contribution_returned' THEN t.state='refunding'
 WHEN e.action IN ('cancel','ruling','open_bitcoin') THEN t.state=e.state AND t.revision=e.revision
 WHEN e.action='withdraw' AND e.state='withdrawing' THEN t.state=e.state
   -- Registering a checkpoint and entering or leaving a timelock wait
   -- advance the revision without starting another deposit return.
   AND NOT EXISTS (SELECT FROM arket_v1.events prev WHERE prev.trade_id=e.trade_id
     AND prev.kind='trade_changed' AND prev.revision=e.revision-1 AND prev.state='withdrawing')
 WHEN e.action IN ('match','publish','pause','resume','release','escrow_follow_up','dispute')
   OR (e.action='withdraw' AND e.state='paused') THEN t.state=e.state
 ELSE true END`

// A current participant binding is insufficient by itself. A private alert
// also needs that persona in the original audience at the time of the event.
const telegramTradeRecipients = `
 AND s.preferences->>'trades'='true' AND s.since_seq<$1
 AND s.account IN (
   SELECT p.account FROM arket_v1.events e
   JOIN arket_v1.trades t ON t.id=e.trade_id
   JOIN arket_v1.telegram_participants p ON p.trade_id=e.trade_id AND p.actor=ANY(e.audience)
   WHERE e.seq=$1 AND p.actor IN (t.maker,t.taker)
     AND ` + telegramTradeCurrent + `
     AND (NOT (` + takerReturnEvent + `) OR p.actor=t.taker)
     AND (e.action<>'fund_manually' OR p.actor=t.maker)
     AND (e.action<>'chat' OR p.actor<>e.actor)
     -- A taker's timeout recovery can also record complete/matched.
     AND (e.action <> 'complete' OR e.state <> 'matched' OR
       (e.actor=t.maker AND p.actor=t.taker AND t.state='matched' AND t.revision=e.revision
         AND t.details::jsonb->>'makerBondPaired'='true'))
 )`

const telegramOfferRecipients = `
 AND s.preferences->>'offers'='true' AND coalesce((s.preferences->>'offersSince')::bigint,s.since_seq)<$1
 AND NOT EXISTS (
   SELECT 1 FROM arket_v1.events e JOIN arket_v1.trades t ON t.id=e.trade_id
   JOIN arket_v1.telegram_participants p ON p.trade_id=e.trade_id AND p.actor=t.maker
   WHERE e.seq=$1 AND p.account=s.account
 )`

type telegramRecipient struct {
	Account     string
	ChatID      int64
	Version     string
	Preferences TelegramPreferences
}

func (e telegramEvent) dispatch(ctx context.Context, tx pgx.Tx, after string, remaining *int) (string, error) {
	if !market.ValidID(e.TradeID) {
		return "", nil
	}
	shortID := e.TradeID[len(e.TradeID)-6:] // Same visible reference as the trade room.
	recipients := telegramTradeRecipients
	key := "trade:" + strconv.FormatInt(e.Seq, 10)
	var message string
	var offer telegramOffer
	if t := e.Listing; t != nil {
		var ok bool
		offer, ok = readTelegramOffer(*t, time.Now().Unix())
		if !ok || t.Id != e.TradeID || t.Revision != e.Revision {
			return "", nil
		}
		recipients = telegramOfferRecipients
		key = "listing:" + e.TradeID + ":" + e.Revision
		message = offer.message(shortID)
	} else {
		message = telegramTradeMessage(shortID, e.Action, e.State)
		if message == "" {
			return "", nil
		}
		if e.Action == "complete" && e.State == "matched" {
			key = "pairing:" + e.TradeID + ":" + e.Revision
		}
	}

	rows, err := tx.Query(ctx, `SELECT s.account,s.chat_id,s.version,s.preferences
		FROM arket_v1.telegram_subscriptions s
		WHERE s.chat_id IS NOT NULL AND s.account>$2`+recipients+`
		ORDER BY s.account LIMIT $3 FOR SHARE OF s`, e.Seq, after, *remaining+1)
	if err != nil {
		return "", err
	}
	page, err := pgx.CollectRows(rows, pgx.RowToStructByPos[telegramRecipient])
	if err != nil {
		return "", err
	}
	for _, r := range page {
		if *remaining == 0 {
			return after, nil
		}
		*remaining--
		after = r.Account
		if e.Listing != nil && !slices.ContainsFunc(r.Preferences.Rules, offer.matches) {
			continue
		}
		if e.Action == "payout" {
			// The delayed invitation would otherwise block the ready alert at
			// the head of this chat's queue. Leave leased deliveries alone.
			if _, err := tx.Exec(ctx, `DELETE FROM arket_v1.telegram_outbox
				WHERE account=$1 AND version=$2 AND attempts=0 AND event_key LIKE $3`,
				r.Account, r.Version, "pairing:"+e.TradeID+":%"); err != nil {
				return "", err
			}
		}
		if err := enqueueTelegram(ctx, tx, r.ChatID, r.Account, r.Version, key, message); err != nil {
			return "", err
		}
	}
	return "", nil
}

// DispatchTelegramEvents advances the committed cursor and inserts its
// deliveries in one transaction. An account cursor resumes a popular offer
// without requiring a transaction large enough to visit every subscriber.
func (s *Store) DispatchTelegramEvents(ctx context.Context) (bool, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	var seq, high int64
	var account string
	if err := tx.QueryRow(ctx, `SELECT event_seq,event_account FROM arket_v1.telegram_state
		WHERE singleton FOR UPDATE`).Scan(&seq, &account); err != nil {
		return false, err
	}
	var active bool
	if err := tx.QueryRow(ctx, `SELECT coalesce(max(seq),0), EXISTS(
		SELECT 1 FROM arket_v1.telegram_subscriptions WHERE chat_id IS NOT NULL)
		FROM arket_v1.events`).Scan(&high, &active); err != nil {
		return false, err
	}
	if seq >= high && account == "" {
		return false, nil
	}
	if !active {
		seq, account = high, ""
	} else {
		// Read the high-water mark first so every binding committed before an
		// event in this page is also visible to the recovery projection.
		if err := syncTelegramParticipants(ctx, tx); err != nil {
			return false, err
		}
		start := seq
		if account == "" {
			start++
		}
		rows, err := tx.Query(ctx, telegramEventsSQL, start, high)
		if err != nil {
			return false, err
		}
		events, err := pgx.CollectRows(rows, pgx.RowToStructByPos[telegramEvent])
		if err != nil {
			return false, err
		}
		remaining := 100
		for _, e := range events {
			seq = e.Seq
			account, err = e.dispatch(ctx, tx, account, &remaining)
			if err != nil {
				return false, err
			}
			if account != "" || remaining == 0 {
				break
			}
		}
	}
	if _, err := tx.Exec(ctx, `UPDATE arket_v1.telegram_state SET event_seq=$1,event_account=$2 WHERE singleton`, seq, account); err != nil {
		return false, err
	}
	return seq < high || account != "", tx.Commit(ctx)
}
