package store

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"slices"
	"strconv"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed schema.sql
var schema string

//go:embed schema_check.sql
var schemaCheck string

//go:embed pending_chat.sql
var pendingChatSchema string

type Store struct {
	Pool     *pgxpool.Pool
	Treasury *market.Treasury
}

type rowQuerier interface {
	QueryRow(context.Context, string, ...any) pgx.Row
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
        ), expired_chat AS (
          DELETE FROM arket_v1.pending_chat WHERE (trade_id,command_id) IN (
            SELECT trade_id,command_id FROM arket_v1.pending_chat WHERE expires_at<=floor(extract(epoch FROM now()))::bigint ORDER BY expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED)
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

func (s *Store) InitializeSchema(ctx context.Context) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(186201)`); err != nil {
		return err
	}
	// Avoid taking a DDL lock on a current deployment.
	var initialized, counters, chat bool
	if err = tx.QueryRow(ctx, `SELECT to_regclass('arket_v1.trades') IS NOT NULL,
 (SELECT count(*)=2 FROM pg_attribute WHERE attrelid=to_regclass('arket_v1.standing_windows')
  AND attname IN ('extra','forfeited') AND NOT attisdropped),
 to_regclass('arket_v1.pending_chat') IS NOT NULL OR EXISTS (
  SELECT FROM pg_attribute WHERE attrelid=to_regclass('arket_v1.trade_chat') AND attname='seen' AND NOT attisdropped)`).Scan(&initialized, &counters, &chat); err != nil {
		return err
	}
	if !initialized {
		if _, err = tx.Exec(ctx, schema); err != nil {
			return err
		}
	} else if !counters {
		// Keep existing pass counts and start tracking additional points from here.
		if _, err = tx.Exec(ctx, `ALTER TABLE arket_v1.standing_windows
 ADD COLUMN IF NOT EXISTS extra bigint NOT NULL DEFAULT 0 CHECK (extra >= 0),
 ADD COLUMN IF NOT EXISTS forfeited boolean NOT NULL DEFAULT false`); err != nil {
			return err
		}
	}
	if !chat {
		if _, err = tx.Exec(ctx, pendingChatSchema); err != nil {
			return err
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return err
	}
	return s.CheckSchema(ctx)
}

// CheckSchema validates the same schema for startup and read-only preflight.
func (s *Store) CheckSchema(ctx context.Context) error {
	_, err := s.Pool.Exec(ctx, `SELECT `+tradeColumns+` FROM arket_v1.trades LIMIT 0;
SELECT descriptor,last_index FROM arket_v1.treasury LIMIT 0;
SELECT actor,command_id,digest,status,result,recovery_seq,publication_key FROM arket_v1.commands LIMIT 0;
SELECT seq,kind,trade_id,revision,occurred_at,actor,action,command_id,state,listing,audience FROM arket_v1.events LIMIT 0;
SELECT trade_id,command_id,message,created_at,seen FROM arket_v1.trade_chat LIMIT 0;
SELECT trade_id,command_id,message,created_at,expires_at FROM arket_v1.pending_chat LIMIT 0;
SELECT trade_id,generation,maker,standing_window,snapshot FROM arket_v1.offer_cycles LIMIT 0;
SELECT actor,command_id,trade_id,revision,operation,signed,account,recovery_id,expires_at,due FROM arket_v1.pending_observations LIMIT 0;
SELECT trade_id,dispute_id,participant,ordinal,message_id,author,cipher,signature,created_at FROM arket_v1.case_chat LIMIT 0;
SELECT arket_v1.escrow_follow_up_due(details) FROM arket_v1.trades LIMIT 0;
SELECT point,trade_id,generation,operation_id FROM arket_v1.trade_bitcoin_inputs LIMIT 0;
SELECT trade_id,package,due_at FROM arket_v1.bitcoin_handoffs LIMIT 0;
SELECT nonce,expires_at FROM arket_v1.challenges LIMIT 0;
SELECT token_hash,actor,transport_key,expires_at FROM arket_v1.sessions LIMIT 0;
SELECT token_hash,actor FROM arket_v1.session_actors LIMIT 0;
SELECT key,device,fence,expires_at FROM arket_v1.wallet_writers LIMIT 0;
SELECT key,command_id,digest,status,result FROM arket_v1.writer_commands LIMIT 0;
SELECT key,operation_id,phase,digest,completed,effect_started,effect_result,effect_timing,input_points,account_key FROM arket_v1.writer_operations LIMIT 0;
SELECT serial FROM arket_v1.standing_spent LIMIT 0;
SELECT window_key,count,extra,forfeited,revision,closed,close_actor,close_command,close_account,close_archive FROM arket_v1.standing_windows LIMIT 0;
SELECT trade_id,actor,window_key,operation,writer_key,outcome FROM arket_v1.standing_window_trades LIMIT 0`)
	if err != nil {
		return fmt.Errorf("coordinator schema is incomplete: %w", err)
	}
	var activeSubmit, availability, policy, publicationKey, standingAttempts bool
	var missing string
	if err = s.Pool.QueryRow(ctx, schemaCheck, market.PolicyID).Scan(&activeSubmit, &availability, &policy, &publicationKey, &standingAttempts, &missing); err != nil {
		return err
	}
	if missing != "" {
		return fmt.Errorf("coordinator schema is missing %s", missing)
	}
	if !activeSubmit {
		return errors.New("missing unique writer_active_submit index for pending submissions")
	}
	if !standingAttempts {
		return errors.New("standing reservations require one active attempt per participant")
	}
	if !policy {
		return fmt.Errorf("incompatible trade policy: use a fresh database for %s", market.PolicyID)
	}
	if !publicationKey {
		return errors.New("missing unique publication key index commands_publication_key")
	}
	if !availability {
		return errors.New("trade state constraint does not support paused offers")
	}
	return nil
}

// Fixture quotes are read-only examples; no sample execution path exists.
func (s *Store) Seed(ctx context.Context) error {
	_, err := s.Pool.Exec(ctx, `INSERT INTO arket_v1.trades
 (id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,minimum_sats,maximum_sats,maximum_fiat_minor)
 VALUES ('00000000-0000-4000-8000-000000000001','listed','seller',repeat('a',64),150000,'USD',12500,$1,true,150000,150000,12500),
 ('00000000-0000-4000-8000-000000000002','listed','buyer',repeat('b',64),200000,'USD',16600,$1,true,200000,200000,16600)
 ON CONFLICT DO NOTHING`, market.PolicyID)
	return err
}

const tradeFields = `id, revision::text, state, maker_role, maker, taker, principal_sats::text, fiat_currency, fiat_minor::text, policy_id, fixture, minimum_sats::text, maximum_sats::text, maximum_fiat_minor::text, trade_window, economics`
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

func scanTrade(row pgx.Row, extra ...any) (wire.Trade, error) {
	t, err := scanTradeRecord(row, extra...)
	if err != nil {
		return t, err
	}
	maker, taker, err := market.TradeFees(t)
	if err != nil {
		return t, err
	}
	t.MakerBondSats = strconv.FormatInt(market.Bond(t, "maker_bond"), 10)
	t.TakerBondSats = strconv.FormatInt(market.Bond(t, "taker_bond"), 10)
	t.MakerFeeSats = strconv.FormatInt(maker, 10)
	t.TakerFeeSats = strconv.FormatInt(taker, 10)
	return t, nil
}

// Inspection projects the stored fields even when financial details cannot be decoded.
func scanTradeRecord(row pgx.Row, extra ...any) (wire.Trade, error) {
	var t wire.Trade
	var tradeWindow *int64
	fields := []any{&t.Id, &t.Revision, &t.State, &t.MakerRole, &t.Maker, &t.Taker, &t.PrincipalSats, &t.FiatCurrency, &t.FiatMinor, &t.PolicyId, &t.Fixture, &t.MinimumSats, &t.MaximumSats, &t.MaximumFiatMinor, &tradeWindow, &t.Economics, &t.Details}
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
		PaymentOptions []market.PaymentOption
		Maker          struct{ Appearance *string }
	}
	if t.Details != nil {
		if err := json.Unmarshal([]byte(*t.Details), &d); err != nil {
			return wire.Trade{}, err
		}
	}
	return wire.Trade{Id: t.Id, Revision: t.Revision, State: t.State, MakerRole: t.MakerRole, Maker: t.Maker,
		PrincipalSats: t.PrincipalSats, MinimumSats: t.MinimumSats, MaximumSats: t.MaximumSats, MaximumFiatMinor: t.MaximumFiatMinor,
		FiatCurrency: t.FiatCurrency, FiatMinor: t.FiatMinor, PolicyId: t.PolicyId, Fixture: t.Fixture,
		Economics: t.Economics, MakerBondSats: t.MakerBondSats, TakerBondSats: t.TakerBondSats, MakerFeeSats: t.MakerFeeSats, TakerFeeSats: t.TakerFeeSats,
		ListingDisplay: &wire.ListingDisplay{MinimumFiat: d.MinimumFiat, PremiumBps: d.PremiumBps, PublicUntil: d.PublicUntil, Methods: market.PaymentMethods(d.PaymentOptions), Appearance: d.Maker.Appearance}}, nil
}

// Only the seller who authorized a mixed pairing needs the private spend.
// Other readers track output zero using the authenticated pairing receipt.
func participantView(t wire.Trade, actors []string) (wire.Trade, error) {
	if t.Details == nil || t.State != "matched" || t.MakerRole != "seller" || slices.Contains(actors, t.Maker) {
		return t, nil
	}
	d, err := market.ReadDetails(t)
	if err != nil {
		return wire.Trade{}, err
	}
	if d.Outcome == "pairing" {
		d.Released = nil
		market.PutDetails(&t, d)
	}
	return t, nil
}

// Share one decode of each offer between the public projection and its
// expiry check. Keep the state predicate on trades for the listed index.
const listingFrom = "arket_v1.trades CROSS JOIN LATERAL (SELECT details::jsonb AS d OFFSET 0) AS listing"
const visibleListing = `state='listed' AND (coalesce((d->>'publicUntil')::bigint,0)=0 OR (d->>'publicUntil')::bigint>extract(epoch from clock_timestamp()))`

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
		from = listingFrom
		columns = tradeFields + `,jsonb_build_object('minimumFiat',d->'minimumFiat','premiumBps',d->'premiumBps',
            'publicUntil',d->'publicUntil','paymentOptions',d->'paymentOptions','maker',jsonb_build_object('appearance',d#>'{maker,appearance}'))::text`
		where = visibleListing + ` AND id > $1`
		args = []any{after}
	} else {
		where += ` AND id > $2`
		if through != "" {
			where += ` AND id <= $3`
			args = append(args, through)
		}
	}
	// IDs are immutable: state/revision changes cannot move a pagination boundary.
	// This is an entity list, not a timestamped payment ledger.
	if !listed && !history {
		where += ` AND NOT (state='draft' AND (coalesce((details::jsonb->>'discardedAt')::bigint,0)>0 OR (coalesce((details::jsonb->>'draftExpiresAt')::bigint,0)>0 AND (details::jsonb->>'draftExpiresAt')::bigint<=extract(epoch from clock_timestamp()) AND coalesce(jsonb_array_length(details::jsonb->'locks'),0)=0 AND coalesce(details::jsonb->'funding','{}'::jsonb)='{}'::jsonb)))`
	}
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
			t, e = participantView(t, actors)
			if e != nil {
				return out, e
			}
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
	return scanTrade(s.Pool.QueryRow(ctx, `SELECT `+tradeColumns+` FROM `+listingFrom+` WHERE id=$1 AND `+visibleListing, id))
}
func (s *Store) Trade(ctx context.Context, actors []string, id string, summary bool) (wire.Trade, error) {
	return participantTrade(ctx, s.Pool, actors, id, summary)
}

func participantTrade(ctx context.Context, q rowQuerier, actors []string, id string, summary bool) (wire.Trade, error) {
	columns, projection := tradeColumns, ""
	if summary {
		columns = tradeRecoverySummary
		// Materialize the JSON cast once while projecting the small summary.
		projection = ` CROSS JOIN LATERAL (SELECT t.details::jsonb AS recovery_details OFFSET 0) recovery`
	}
	var seq *string
	var at *time.Time
	// Only the maker can reconstruct this spend. Keep its operator signatures
	// out of stored trade details, peer responses, listings and summaries.
	var proof []byte
	evidence := "NULL::bytea"
	if !summary {
		evidence = `CASE WHEN t.maker=ANY($2) AND t.taker IS NOT NULL AND t.details::jsonb->>'makerBondPaired'='true'
			THEN (SELECT result FROM arket_v1.commands WHERE actor='` + escrowReservationOwner + `'
			AND command_id='pairing-proof:'||t.id||':'||(t.details::jsonb#>>'{pairingConsent,signature}')) END`
	}
	trade, err := scanTrade(q.QueryRow(ctx, `SELECT `+columns+`,recent.seq::text,recent.occurred_at,`+evidence+` FROM arket_v1.trades t`+projection+` LEFT JOIN LATERAL(SELECT seq,occurred_at FROM arket_v1.events WHERE trade_id=t.id AND kind='trade_changed' ORDER BY seq DESC LIMIT 1) recent ON true WHERE id=$1 AND (maker=ANY($2) OR taker=ANY($2))`, id, actors), &seq, &at, &proof)
	trade.EventSeq = seq
	if err == nil && !summary {
		trade, err = participantView(trade, actors)
		if err == nil && len(proof) > 0 {
			d, e := market.ReadDetails(trade)
			if e != nil {
				return trade, e
			}
			d.PairingSignatures = proof
			market.PutDetails(&trade, d)
		}
	}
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

type EventPage struct {
	Events []Event `json:"events"`
	Cursor string  `json:"cursor"`
	More   bool    `json:"more"`
}

func (s *Store) Events(ctx context.Context, sessionHash string, after, through int64) (EventPage, error) {
	page := EventPage{Events: []Event{}, Cursor: strconv.FormatInt(through, 10)}
	if after == through {
		return page, nil
	}
	// Read one extra visible row. Only a complete page may advance the
	// cursor past changes for other participants.
	rows, err := s.Pool.Query(ctx, `WITH grants AS (SELECT ARRAY(SELECT actor FROM arket_v1.session_actors WHERE token_hash=$2) AS actors),
 page AS (SELECT e.*,g.actors FROM arket_v1.events e CROSS JOIN grants g
 WHERE seq>$1 AND seq<=$3 AND (audience IS NULL OR audience && g.actors) ORDER BY seq LIMIT 101)
 SELECT e.seq::text,CASE WHEN e.kind='listing_changed' AND e.state='removed' THEN 'listing_removed' ELSE e.kind END,e.trade_id,e.revision::text,e.listing,`+updateColumns+`
 FROM page e JOIN arket_v1.trades t ON t.id=e.trade_id ORDER BY e.seq`, after, sessionHash, through)
	if err != nil {
		return EventPage{}, err
	}
	defer rows.Close()
	for rows.Next() {
		if len(page.Events) == 100 {
			page.More = true
			page.Cursor = page.Events[len(page.Events)-1].Seq
			break
		}
		var e Event
		var update tradeUpdateRow
		dest := []any{&e.Seq, &e.Change.Kind, &e.Change.TradeId, &e.Change.Revision, &e.Change.Listing}
		if err = rows.Scan(append(dest, update.dest()...)...); err != nil {
			return EventPage{}, err
		}
		e.Change.Update = update.project(e.Seq, e.Change.TradeId)
		page.Events = append(page.Events, e)
	}
	return page, rows.Err()
}

// Both traders must refresh this financial revision, but only the taker
// owns the automatic return. The maker sees a quiet cancellation update.
const takerReturnEvent = `e.action IN ('contribution_returned','return_follow_up')`

// The seller can intervene only on the unmodified match, before cutoff.
// A stale alert must never ask them to fund an already secured sale.
const manualFundingDue = `t.maker_role='seller' AND t.state='matched' AND e.revision=t.revision
 AND (t.details::jsonb->>'fundingDeadline')::bigint>extract(epoch FROM now())`

// Only roles leave SQL. Audience is captured at commit, so a later taker grant
// never grants access to the maker's earlier private events. The only other
// origin for a private change is the platform, including automatic returns
// that share an action with a participant command.
const updateColumns = `CASE WHEN ` + takerReturnEvent + ` AND t.maker=ANY(e.actors) THEN 'review'
 WHEN e.action='fund_manually' THEN CASE WHEN t.maker=ANY(e.actors) AND ` + manualFundingDue + ` THEN e.action ELSE 'review' END
 ELSE e.action END,e.state,e.occurred_at,
 CASE WHEN e.actor=ANY(e.actors) THEN 'you' WHEN e.actor=ANY(e.audience) THEN 'peer' ELSE 'platform' END,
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

type TradeUpdatePage struct {
	Updates []wire.TradeUpdate `json:"updates"`
	Next    string             `json:"next,omitempty"`
	Cursor  string             `json:"cursor,omitempty"`
}

// The history page uses current persona grants and the original event audience.
// The heads query uses the existing (trade_id,seq) index, one row per granted ID.
func (s *Store) TradeUpdates(ctx context.Context, sessionHash string, before int64, ids []string) (TradeUpdatePage, error) {
	const grants = `WITH grants AS (SELECT ARRAY(SELECT actor FROM arket_v1.session_actors WHERE token_hash=$1) AS actors) `
	const private = `e.kind<>'listing_changed' AND e.occurred_at IS NOT NULL AND e.action IS NOT NULL AND e.state IS NOT NULL AND e.audience && g.actors`
	query := grants + `SELECT ''::text,e.seq::text,e.trade_id,` + updateColumns + `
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
		// Start a live watch at the same snapshot as the private heads. A
		// quiet trade must not replay days of unrelated public listings.
		query = grants + `SELECT (SELECT max(seq)::text FROM arket_v1.events),e.seq::text,e.trade_id,` + updateColumns + `
 FROM unnest($2::text[]) requested(trade_id) JOIN arket_v1.trades t ON t.id=requested.trade_id CROSS JOIN grants g
 CROSS JOIN LATERAL (SELECT e.*,g.actors FROM arket_v1.events e WHERE e.trade_id=t.id AND ` + private + `
 ORDER BY e.seq DESC LIMIT 1) e ORDER BY e.seq DESC`
		args = []any{sessionHash, ids}
	}
	rows, err := s.Pool.Query(ctx, query, args...)
	if err != nil {
		return TradeUpdatePage{}, err
	}
	defer rows.Close()
	const pageSize = 30
	page := TradeUpdatePage{Updates: []wire.TradeUpdate{}}
	for rows.Next() {
		var seq, id string
		var update tradeUpdateRow
		if err := rows.Scan(append([]any{&page.Cursor, &seq, &id}, update.dest()...)...); err != nil {
			return TradeUpdatePage{}, err
		}
		if value := update.project(seq, id); value != nil {
			page.Updates = append(page.Updates, *value)
		}
	}
	if len(page.Updates) > pageSize {
		page.Updates = page.Updates[:pageSize]
		page.Next = page.Updates[pageSize-1].Seq
	}
	return page, rows.Err()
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
	// Decode each account binding once. Look up the newest committed event
	// only for trades this account participates in. Its clock can run backward.
	// Revision hints suppress repeated details only after membership selection.
	rows, err := s.Pool.Query(ctx, `WITH bindings AS MATERIALIZED (
 SELECT DISTINCT b.trade_id, b.actor
 FROM arket_v1.commands c
 CROSS JOIN LATERAL jsonb_to_record(convert_from(c.result,'UTF8')::jsonb->'recovery') AS b(account text,trade_id text,actor text)
 WHERE c.actor=$1 AND c.command_id LIKE 'recovery:%' AND b.account=c.actor
), recent AS (
 SELECT DISTINCT t.id AS trade_id,e.seq,e.occurred_at
 FROM bindings b JOIN arket_v1.trades t ON t.id=b.trade_id AND b.actor IN (t.maker,t.taker)
 CROSS JOIN LATERAL (
   SELECT seq,occurred_at FROM arket_v1.events
   WHERE trade_id=t.id AND kind='trade_changed' AND occurred_at IS NOT NULL
   ORDER BY seq DESC LIMIT 1
 ) e
 ORDER BY e.seq DESC LIMIT 10)
 SELECT `+tradeFields+`,CASE WHEN ($2::jsonb->>t.id)=t.revision::text THEN NULL ELSE t.details END,
 r.seq::text,r.occurred_at FROM arket_v1.trades t JOIN recent r ON t.id=r.trade_id ORDER BY r.seq DESC`, account, known)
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
		trade, err = participantView(trade, nil)
		if err != nil {
			return out, err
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
