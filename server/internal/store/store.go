package store

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"strconv"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed schema.sql
var schema string

//go:embed follow_up.sql
var followUpSchema string

//go:embed pending_takes.sql
var pendingTakesSchema string

type Store struct {
	Pool     *pgxpool.Pool
	Treasury *market.Treasury
}

func Open(ctx context.Context, url string) (*Store, error) {
	p, err := pgxpool.New(ctx, url)
	if err != nil {
		return nil, err
	}
	if err = p.Ping(ctx); err != nil {
		p.Close()
		return nil, err
	}
	return &Store{Pool: p}, nil
}

// Expiry is enforced on use. Keep cleanup work bounded independently of login traffic.
func (s *Store) CleanExpiredSessions(ctx context.Context) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		_, err := s.Pool.Exec(ctx, `WITH stale AS (
          DELETE FROM arket_v1.challenges WHERE nonce IN (SELECT nonce FROM arket_v1.challenges WHERE expires_at<now() ORDER BY expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED)
        ) DELETE FROM arket_v1.sessions WHERE token_hash IN (SELECT token_hash FROM arket_v1.sessions WHERE expires_at<now()-interval '1 hour' ORDER BY expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED)`)
		if err != nil && ctx.Err() == nil {
			slog.Warn("session cleanup failed", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// CheckDeployment is read-only and precedes schema creation and fixture seeding.
func (s *Store) CheckDeployment(ctx context.Context, network, coordinator string) error {
	var matches bool
	err := s.Pool.QueryRow(ctx, `SELECT network=$1 AND coordinator=$2 FROM arket_deployment.identity WHERE singleton`, network, coordinator).Scan(&matches)
	if err != nil {
		return fmt.Errorf("read provisioned database identity: %w", err)
	}
	if !matches {
		return errors.New("database network or coordinator does not match this deployment")
	}
	return nil
}

func (s *Store) Migrate(ctx context.Context) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(186201)`); err != nil {
		return err
	}
	// The canonical schema is created in one transaction. Reopening an
	// initialized store checks the follow-up index before taking any DDL locks.
	var initialized bool
	if err = tx.QueryRow(ctx, `SELECT to_regclass('arket_v1.trades') IS NOT NULL`).Scan(&initialized); err != nil {
		return err
	}
	if !initialized {
		if _, err = tx.Exec(ctx, schema); err != nil {
			return err
		}
	}
	if _, err = tx.Exec(ctx, `CREATE TABLE IF NOT EXISTS arket_v1.offer_cycles (
 trade_id text NOT NULL REFERENCES arket_v1.trades(id),generation text NOT NULL,maker text NOT NULL,
 standing_window text,snapshot jsonb NOT NULL,PRIMARY KEY(trade_id,generation))`); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, pendingTakesSchema); err != nil {
		return err
	}
	var listingColumn bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_attribute WHERE attrelid='arket_v1.events'::regclass AND attname='listing' AND NOT attisdropped)`).Scan(&listingColumn); err != nil {
		return err
	}
	if !listingColumn {
		if _, err = tx.Exec(ctx, `ALTER TABLE arket_v1.events ADD COLUMN listing jsonb`); err != nil {
			return err
		}
	}
	var followUpReady bool
	if err = tx.QueryRow(ctx, `SELECT to_regprocedure('arket_v1.escrow_follow_up_due(text)') IS NOT NULL
		AND to_regclass('arket_v1.trades_follow_up_due') IS NOT NULL`).Scan(&followUpReady); err != nil {
		return err
	}
	if !followUpReady {
		if _, err = tx.Exec(ctx, followUpSchema); err != nil {
			return err
		}
	}
	if s.Treasury != nil {
		if _, err = tx.Exec(ctx, "CREATE TABLE IF NOT EXISTS arket_v1.treasury (descriptor text PRIMARY KEY, last_index integer NOT NULL CHECK(last_index>=0))"); err != nil {
			return err
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return err
	}
	return s.CheckSchema(ctx)
}

// Validate retained stores without rewriting terms or taking DDL locks. Preview
// replacement uses the same read-only check before stopping the running service.
func (s *Store) CheckSchema(ctx context.Context) error {
	_, err := s.Pool.Exec(ctx, `SELECT `+tradeColumns+` FROM arket_v1.trades LIMIT 0;
SELECT trade_id,due_at FROM arket_v1.bitcoin_handoffs LIMIT 0;
SELECT transport_key FROM arket_v1.sessions LIMIT 0;
SELECT serial,trade_id,actor,count FROM arket_v1.standing_spent LIMIT 0;
SELECT trade_id,actor,count FROM arket_v1.standing_issued LIMIT 0;
SELECT window_key,count,revision,closed,close_actor,close_command,close_account,close_archive FROM arket_v1.standing_windows LIMIT 0;
SELECT trade_id,actor,window_key,operation,writer_key,outcome FROM arket_v1.standing_window_trades LIMIT 0`)
	if err != nil {
		return fmt.Errorf("coordinator schema is incomplete; reconcile the database with schema.sql before starting (saved records must be preserved): %w", err)
	}
	var availability bool
	if err = s.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='arket_v1.trades'::regclass AND conname='trades_state_check' AND pg_get_constraintdef(oid) LIKE '%''paused''%')`).Scan(&availability); err != nil || !availability {
		return fmt.Errorf("coordinator state constraint needs the explicit backed-up offer-availability deployment step; saved records must be preserved")
	}
	// The canonical dispute reservation insert has no writer-key column.
	// An old mandatory column would fail the insert after approval; do not
	// start on that schema or rewrite it as part of startup.
	var extraRequired bool
	err = s.Pool.QueryRow(ctx, `SELECT EXISTS (
 SELECT 1 FROM information_schema.columns WHERE table_schema='arket_v1'
 AND table_name='trade_bitcoin_inputs' AND column_name='key'
 AND is_nullable='NO' AND column_default IS NULL)`).Scan(&extraRequired)
	if err != nil {
		return fmt.Errorf("check retained dispute reservation schema: %w", err)
	}
	if extraRequired {
		return fmt.Errorf("arket_v1.trade_bitcoin_inputs.key is required without a default, but the current dispute reservation has no writer key; retained data must not be rewritten at startup")
	}
	return nil
}

// Fixture quotes are read-only examples; no sample execution path exists.
func (s *Store) Seed(ctx context.Context) error {
	_, err := s.Pool.Exec(ctx, `INSERT INTO arket_v1.trades
 (id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,minimum_sats,maximum_sats,maximum_fiat_minor)
 VALUES ('00000000-0000-4000-8000-000000000001','listed','seller',repeat('a',64),150000,'USD',12500,'arket-market-v4',true,150000,150000,12500),
 ('00000000-0000-4000-8000-000000000002','listed','buyer',repeat('b',64),200000,'USD',16600,'arket-market-v4',true,200000,200000,16600)
 ON CONFLICT DO NOTHING`)
	return err
}

const tradeFields = `id, revision::text, state, maker_role, maker, taker, principal_sats::text, fiat_currency, fiat_minor::text, policy_id, fixture, minimum_sats::text, maximum_sats::text, maximum_fiat_minor::text, trade_window`
const tradeColumns = tradeFields + `, details`
const tradeSummary = tradeFields + `, NULL::text`

// Read only recovery routing and amounts, never historical PSBTs/chat/evidence.
// The full detail remains a separate bounded exact read when locally missing.
const tradeRecoverySummary = tradeFields + `, jsonb_build_object(
 'generation',recovery_details->'generation','outcome',recovery_details->'outcome',
 'executor',recovery_details->'executor','allocation',recovery_details->'allocation','locks',recovery_details->'locks',
 'bitcoin',CASE WHEN recovery_details->'bitcoin' IS NOT NULL THEN '{}'::jsonb END,
 'preparation',CASE WHEN recovery_details#>'{preparation,response,arkTxid}' IS NOT NULL THEN jsonb_build_object('response',jsonb_build_object('arkTxid',recovery_details#>'{preparation,response,arkTxid}')) END,
 'earlyCancellation',CASE WHEN recovery_details->'earlyCancellation' IS NOT NULL THEN jsonb_build_object(
   'consent',jsonb_build_object('command',jsonb_build_object('actor',recovery_details#>'{earlyCancellation,consent,command,actor}')),
   'returns',(SELECT jsonb_object_agg(key,jsonb_build_object('preparation',jsonb_build_object('response',jsonb_build_object('arkTxid',value#>'{preparation,response,arkTxid}'))))
     FROM jsonb_each(recovery_details#>'{earlyCancellation,returns}'))) END)::text`
const currentTrades = `policy_id='` + market.PolicyID + `'`

func scanTrade(row pgx.Row, extra ...any) (wire.Trade, error) {
	t, err := scanTradeRecord(row, extra...)
	if err != nil {
		return t, err
	}
	return tradeWithFees(t, market.Fees)
}

func tradeWithFees(t wire.Trade, fees func(int64) (int64, int64, error)) (wire.Trade, error) {
	sats, err := market.Decimal(t.PrincipalSats)
	if err != nil {
		return t, err
	}
	maker, taker, err := fees(sats)
	if err != nil {
		return t, err
	}
	t.MakerBondSats = strconv.FormatInt(market.Bond(t, "maker_bond"), 10)
	t.TakerBondSats = strconv.FormatInt(market.Bond(t, "taker_bond"), 10)
	t.MakerFeeSats = strconv.FormatInt(maker, 10)
	t.TakerFeeSats = strconv.FormatInt(taker, 10)
	return t, nil
}

// Inspection reads stored terms without applying today's pricing to retained funds.
func scanTradeRecord(row pgx.Row, extra ...any) (wire.Trade, error) {
	var t wire.Trade
	var tradeWindow *int64
	fields := []any{&t.Id, &t.Revision, &t.State, &t.MakerRole, &t.Maker, &t.Taker, &t.PrincipalSats, &t.FiatCurrency, &t.FiatMinor, &t.PolicyId, &t.Fixture, &t.MinimumSats, &t.MaximumSats, &t.MaximumFiatMinor, &tradeWindow, &t.Details}
	err := row.Scan(append(fields, extra...)...)
	if err != nil {
		return t, err
	}
	if tradeWindow != nil {
		window := int(*tradeWindow)
		t.TradeWindow = &window
	}
	return t, nil
}

// Public book rows carry display fields only. Opening one reads the current signed listing.
func listingSummary(t wire.Trade) (wire.Trade, error) {
	var d struct {
		MinimumFiat    *string
		PremiumBps     *int
		PublicUntil    *int64
		PaymentMethods []string
		Maker          struct{ Appearance *string }
	}
	if t.Details != nil {
		if err := json.Unmarshal([]byte(*t.Details), &d); err != nil {
			return wire.Trade{}, err
		}
	}
	if d.PaymentMethods == nil {
		d.PaymentMethods = []string{}
	}
	return wire.Trade{Id: t.Id, Revision: t.Revision, State: t.State, MakerRole: t.MakerRole, Maker: t.Maker,
		PrincipalSats: t.PrincipalSats, MinimumSats: t.MinimumSats, MaximumSats: t.MaximumSats, MaximumFiatMinor: t.MaximumFiatMinor,
		FiatCurrency: t.FiatCurrency, FiatMinor: t.FiatMinor, PolicyId: t.PolicyId, Fixture: t.Fixture,
		MakerBondSats: t.MakerBondSats, TakerBondSats: t.TakerBondSats, MakerFeeSats: t.MakerFeeSats, TakerFeeSats: t.TakerFeeSats,
		ListingDisplay: &wire.ListingDisplay{MinimumFiat: d.MinimumFiat, PremiumBps: d.PremiumBps, PublicUntil: d.PublicUntil, Methods: d.PaymentMethods, Appearance: d.Maker.Appearance}}, nil
}
func (s *Store) Snapshot(ctx context.Context, actors []string, listed bool, after string, history bool, through string) (wire.Snapshot, error) {
	out := wire.Snapshot{Trades: []wire.Trade{}}
	tx, err := s.Pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return out, err
	}
	defer tx.Rollback(ctx)
	if err = tx.QueryRow(ctx, `SELECT coalesce(max(seq),0)::text FROM arket_v1.events`).Scan(&out.Cursor); err != nil {
		return out, err
	}
	closed := `(state IN ('completed','withdrawn','refunded','resolved') OR
 (state='refunding' AND details::jsonb->>'outcome'='early_refund' AND EXISTS (
 SELECT 1 FROM jsonb_each(details::jsonb#>'{earlyCancellation,returns}') r
 WHERE r.key=ANY($1) AND coalesce(r.value->>'observed','')<>'')))`
	where := `(maker=ANY($1) OR taker=ANY($1)) AND NOT (` + closed + `)`
	args := []any{actors, after}
	from := "arket_v1.trades"
	columns := tradeColumns
	if history {
		where = `(maker=ANY($1) OR taker=ANY($1)) AND (` + closed + `)`
		// History is a reconstructible view. Signed PSBTs, evidence and chat
		// admission material are fetched only when a participant opens a row.
		// An independent return is still shared unfinished work: keep its exact
		// details so that participant history never hides the peer's recovery.
		columns = tradeFields + `, CASE WHEN state='refunding' THEN details ELSE NULL::text END`
	}
	if listed {
		from += " CROSS JOIN LATERAL (SELECT details::jsonb AS d OFFSET 0) AS listing"
		columns = tradeFields + `,jsonb_build_object('minimumFiat',d->'minimumFiat','premiumBps',d->'premiumBps',
            'publicUntil',d->'publicUntil','paymentMethods',d->'paymentMethods','maker',jsonb_build_object('appearance',d#>'{maker,appearance}'))::text`
		where = `state='listed' AND (coalesce((details::jsonb->>'publicUntil')::bigint,0)=0 OR (details::jsonb->>'publicUntil')::bigint>extract(epoch from clock_timestamp()))`
		args = []any{after}
		where += ` AND id > $1`
	} else {
		where += ` AND id > $2`
		if through != "" {
			where += ` AND id <= $3`
			args = append(args, through)
		}
	}
	// IDs are immutable: state/revision changes cannot move a pagination boundary.
	// This is an entity list, not a timestamped payment ledger.
	where += ` AND NOT (state='draft' AND (coalesce((details::jsonb->>'discardedAt')::bigint,0)>0 OR (coalesce((details::jsonb->>'draftExpiresAt')::bigint,0)>0 AND (details::jsonb->>'draftExpiresAt')::bigint<=extract(epoch from clock_timestamp()) AND coalesce(jsonb_array_length(details::jsonb->'locks'),0)=0 AND coalesce(details::jsonb->'funding','{}'::jsonb)='{}'::jsonb))) AND ` + currentTrades
	rows, err := tx.Query(ctx, `SELECT `+columns+` FROM `+from+` WHERE `+where+` ORDER BY id LIMIT 51`, args...)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	pageBytes := 0
	for rows.Next() {
		t, e := scanTrade(rows)
		if e != nil {
			return out, e
		}
		if listed {
			t, e = listingSummary(t)
			if e != nil {
				return out, e
			}
		}
		if !listed {
			encoded, err := json.Marshal(t)
			if err != nil {
				return out, err
			}
			if pageBytes+len(encoded) > 4<<20 && len(out.Trades) > 0 {
				last := out.Trades[len(out.Trades)-1].Id
				out.Next = &last
				break
			}
			pageBytes += len(encoded)
		}
		out.Trades = append(out.Trades, t)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return out, err
	}
	if len(out.Trades) > 50 {
		next := out.Trades[49].Id
		out.Next = &next
		out.Trades = out.Trades[:50]
	}
	return out, tx.Commit(ctx)
}
func (s *Store) Listing(ctx context.Context, id string) (wire.Trade, error) {
	return scanTrade(s.Pool.QueryRow(ctx, `SELECT `+tradeColumns+` FROM arket_v1.trades WHERE id=$1 AND state='listed' AND (coalesce((details::jsonb->>'publicUntil')::bigint,0)=0 OR (details::jsonb->>'publicUntil')::bigint>extract(epoch from clock_timestamp())) AND `+currentTrades, id))
}
func (s *Store) Trade(ctx context.Context, actors []string, id string, summary bool) (wire.Trade, error) {
	columns, projection := tradeColumns, ""
	if summary {
		columns = tradeRecoverySummary
		// Materialize the JSON cast once while projecting the small summary.
		projection = ` CROSS JOIN LATERAL (SELECT t.details::jsonb AS recovery_details OFFSET 0) recovery`
	}
	var seq *string
	var at *time.Time
	trade, err := scanTrade(s.Pool.QueryRow(ctx, `SELECT `+columns+`,recent.seq::text,recent.occurred_at FROM arket_v1.trades t`+projection+` LEFT JOIN LATERAL(SELECT seq,occurred_at FROM arket_v1.events WHERE trade_id=t.id AND kind='trade_changed' ORDER BY seq DESC LIMIT 1) recent ON true WHERE id=$1 AND (maker=ANY($2) OR taker=ANY($2)) AND `+currentTrades, id, actors), &seq, &at)
	trade.EventSeq = seq
	if err == nil && summary {
		d, e := market.ReadDetails(trade)
		if e != nil {
			return trade, e
		}
		trade, e = market.TradeSummary(trade, d)
		if e != nil {
			return trade, e
		}
	}
	if at != nil {
		stamp := at.UTC().Format(time.RFC3339Nano)
		trade.EventAt = &stamp
	}
	return trade, err
}

type Result struct {
	RecoverySignature string
	Status            int
	Body              json.RawMessage
	Timing            wire.ServiceTiming // Local diagnostic metadata, never part of exact response bytes.
	Replayed          bool
}

func result(status int, v any) Result {
	b, _ := json.Marshal(v)
	return Result{Status: status, Body: b}
}

type Event struct {
	Seq    string      `json:"seq"`
	Change wire.Change `json:"change"`
}

func (s *Store) Events(ctx context.Context, sessionHash string, after, through int64) ([]Event, error) {
	rows, err := s.Pool.Query(ctx, `WITH grants AS (SELECT ARRAY(SELECT actor FROM arket_v1.session_actors WHERE token_hash=$2) AS actors),
 page AS (SELECT e.*,g.actors FROM arket_v1.events e CROSS JOIN grants g
 WHERE seq>$1 AND seq<=$3 AND (audience IS NULL OR audience && g.actors) ORDER BY seq LIMIT 100)
 SELECT e.seq::text,CASE WHEN e.kind='listing_changed' AND e.state='removed' THEN 'listing_removed' ELSE e.kind END,e.trade_id,e.revision::text,e.listing,`+updateColumns+`
 FROM page e JOIN arket_v1.trades t ON t.id=e.trade_id ORDER BY e.seq`, after, sessionHash, through)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Event{}
	for rows.Next() {
		var e Event
		var update tradeUpdateRow
		dest := []any{&e.Seq, &e.Change.Kind, &e.Change.TradeId, &e.Change.Revision, &e.Change.Listing}
		if err = rows.Scan(append(dest, update.dest()...)...); err != nil {
			return nil, err
		}
		e.Change.Update = update.project(e.Seq, e.Change.TradeId)
		out = append(out, e)
	}
	return out, rows.Err()
}

// Only roles leave SQL. Audience is captured at commit, so a later taker grant
// never grants access to the maker's earlier private events.
const updateColumns = `e.action,e.state,e.occurred_at,
 CASE WHEN e.actor=ANY(e.actors) THEN 'you' WHEN e.action IN ('ruling','escrow_follow_up') THEN 'platform' ELSE 'peer' END,
 CASE WHEN t.maker=ANY(e.audience) AND t.maker=ANY(e.actors) THEN t.maker_role
 WHEN t.taker=ANY(e.audience) AND t.taker=ANY(e.actors) THEN CASE WHEN t.maker_role='buyer' THEN 'seller' ELSE 'buyer' END END`

type tradeUpdateRow struct {
	action, state, role *string
	at                  *time.Time
	source              wire.TradeUpdateSource
}

func (r *tradeUpdateRow) dest() []any {
	return []any{&r.action, &r.state, &r.at, &r.source, &r.role}
}

func (r *tradeUpdateRow) project(seq, id string) *wire.TradeUpdate {
	if r.action == nil || r.state == nil || r.at == nil || r.role == nil {
		return nil
	}
	return &wire.TradeUpdate{Seq: seq, TradeId: id, Action: *r.action, State: *r.state,
		OccurredAt: r.at.UTC().Format(time.RFC3339Nano), Source: r.source, ViewerRole: wire.TradeUpdateViewerRole(*r.role)}
}

const TradeUpdatePageSize = 30

// The history page uses current persona grants and the original event audience.
// The heads query uses the existing (trade_id,seq) index, one row per granted ID.
func (s *Store) TradeUpdates(ctx context.Context, sessionHash string, before int64, ids []string) ([]wire.TradeUpdate, error) {
	const grants = `WITH grants AS (SELECT ARRAY(SELECT actor FROM arket_v1.session_actors WHERE token_hash=$1) AS actors) `
	const private = `e.kind<>'listing_changed' AND e.occurred_at IS NOT NULL AND e.action IS NOT NULL AND e.state IS NOT NULL AND e.audience && g.actors`
	query := grants + `SELECT e.seq::text,e.trade_id,` + updateColumns + `
 FROM grants g
 CROSS JOIN LATERAL (SELECT id FROM arket_v1.trades WHERE maker=ANY(g.actors)
 UNION SELECT id FROM arket_v1.trades WHERE taker=ANY(g.actors)) requested
 JOIN arket_v1.trades t ON t.id=requested.id
 CROSS JOIN LATERAL (SELECT e.*,g.actors FROM arket_v1.events e WHERE e.trade_id=t.id
 AND e.seq <= $2 AND ` + private + ` ORDER BY e.seq DESC LIMIT 31) e
 ORDER BY e.seq DESC LIMIT 31`
	last := int64(math.MaxInt64)
	if before != 0 {
		last = before - 1
	}
	args := []any{sessionHash, last}
	if len(ids) != 0 {
		query = grants + `SELECT e.seq::text,e.trade_id,` + updateColumns + `
 FROM unnest($2::text[]) requested(trade_id) JOIN arket_v1.trades t ON t.id=requested.trade_id CROSS JOIN grants g
 CROSS JOIN LATERAL (SELECT e.*,g.actors FROM arket_v1.events e WHERE e.trade_id=t.id AND ` + private + `
 ORDER BY e.seq DESC LIMIT 1) e ORDER BY e.seq DESC`
		args = []any{sessionHash, ids}
	}
	rows, err := s.Pool.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []wire.TradeUpdate{}
	for rows.Next() {
		var seq, id string
		var update tradeUpdateRow
		if err := rows.Scan(append([]any{&seq, &id}, update.dest()...)...); err != nil {
			return nil, err
		}
		if value := update.project(seq, id); value != nil {
			out = append(out, *value)
		}
	}
	return out, rows.Err()
}
func (s *Store) Cursor(ctx context.Context) (int64, error) {
	var seq int64
	err := s.Pool.QueryRow(ctx, `SELECT coalesce(max(seq),0) FROM arket_v1.events`).Scan(&seq)
	return seq, err
}

// Recent display is ordered by committed transitions, not UUIDs or relay clocks.
// Existing dual-signed recovery bindings identify the account's participants.
// Only ten full rows leave SQL; no recovery ciphertext leaves this read.
func (s *Store) RecentTrades(ctx context.Context, account string, known map[string]string) (wire.Snapshot, error) {
	out := wire.Snapshot{Trades: []wire.Trade{}, Cursor: "0"}
	bytes := 0
	// One SQL snapshot binds the full rows to their committed ordering metadata.
	rows, err := s.Pool.Query(ctx, `WITH recent AS (
 SELECT e.trade_id,max(e.seq) AS sequence,max(e.occurred_at) AS at
 FROM arket_v1.events e JOIN arket_v1.trades t ON t.id=e.trade_id
 WHERE e.kind='trade_changed' AND e.occurred_at IS NOT NULL AND `+currentTrades+`
 AND EXISTS(SELECT 1 FROM arket_v1.commands c WHERE c.actor=$1 AND c.command_id LIKE 'recovery:%'
 AND convert_from(c.result,'UTF8')::jsonb#>>'{recovery,trade_id}'=t.id
 AND (convert_from(c.result,'UTF8')::jsonb#>>'{recovery,actor}'=t.maker OR convert_from(c.result,'UTF8')::jsonb#>>'{recovery,actor}'=t.taker))
 GROUP BY e.trade_id ORDER BY max(e.seq) DESC LIMIT 10)
 SELECT `+tradeColumns+`,r.sequence::text,r.at FROM arket_v1.trades t JOIN recent r ON t.id=r.trade_id ORDER BY r.sequence DESC`, account)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var seq string
		var at time.Time
		trade, err := scanTrade(rows, &seq, &at)
		if err != nil {
			return out, err
		}
		stamp := at.UTC().Format(time.RFC3339Nano)
		trade.EventAt = &stamp
		trade.EventSeq = &seq
		// Hints only suppress redundant details after account selection. Keep
		// the committed event metadata and every changed revision intact.
		if revision, ok := known[trade.Id]; ok && revision == trade.Revision {
			trade.Details = nil
		}
		encoded, err := json.Marshal(trade)
		if err != nil {
			return out, err
		}
		// Complete rows only. The second JSON string layer and base64 service
		// envelope still fit when several cases contain full encrypted evidence.
		if bytes+len(encoded) > 4<<20 {
			if len(out.Trades) == 0 {
				return out, errors.New("recent trade exceeds the bounded display reply")
			}
			break
		}
		bytes += len(encoded)
		if len(out.Trades) == 0 {
			out.Cursor = seq
		}
		out.Trades = append(out.Trades, trade)
	}
	return out, rows.Err()
}
