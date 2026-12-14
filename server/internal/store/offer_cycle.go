package store

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"slices"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
)

// A renewal reuses the trade ID. Only a losing take's return can use the
// archived generation. Preparation and matching always use the live offer.
func (s *Store) TakeReturnOffer(ctx context.Context, current wire.Trade, generation string) (wire.Trade, error) {
	return takeReturnOffer(ctx, s.Pool, current, generation)
}

func takeReturnOffer(ctx context.Context, reader interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, current wire.Trade, generation string) (wire.Trade, error) {
	d, err := market.ReadDetails(current)
	if err != nil || generation == d.Generation {
		return current, err
	}
	var archived wire.Trade
	err = reader.QueryRow(ctx, `SELECT snapshot FROM arket_v1.offer_cycles
		WHERE trade_id=$1 AND generation=$2 AND maker=$3`, current.Id, generation, current.Maker).Scan(&archived)
	if err != nil {
		return wire.Trade{}, err
	}
	terms, err := market.ReadDetails(archived)
	if err != nil || archived.Id != current.Id || archived.Maker != current.Maker || archived.Taker != nil ||
		terms.Generation != generation || terms.DirectFunding == nil {
		return wire.Trade{}, errors.New("invalid archived offer")
	}
	return archived, nil
}

// Archive the completed, unmatched cycle and start its replacement under the same row lock.
func resetReturnedOffer(ctx context.Context, tx pgx.Tx, c wire.TradeCommand, previous string, next wire.Trade, window *int64) (bool, error) {
	old, err := scanTrade(tx.QueryRow(ctx, `SELECT `+tradeColumns+` FROM arket_v1.trades WHERE id=$1 FOR UPDATE`, c.TradeId))
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	d, err := market.ReadDetails(old)
	if err != nil {
		return false, err
	}
	renewed, err := market.ReadDetails(next)
	if err != nil {
		return false, err
	}
	direct := renewed.Rollover != nil
	eligible := old.State == "withdrawn" && d.Outcome == "withdrawal"
	if direct {
		eligible = (old.State == "listed" || old.State == "paused") && d.Outcome == "" && len(d.Funding) == 0 && len(d.Locks) == 1 && d.Rollover == nil
	}
	if !eligible || old.Taker != nil || d.Taker != nil || d.MakerBondPaired || old.Revision != c.ExpectedRevision || d.Generation != previous || !market.OfferExpired(d, time.Now().Unix()) || old.Maker != c.Actor || old.MakerRole != next.MakerRole || d.DirectFunding == nil || d.Operator != renewed.Operator || d.Arbiter != renewed.Arbiter || d.Maker.Address != renewed.Maker.Address || d.Maker.Appearance != renewed.Maker.Appearance || d.Maker.Chat != renewed.Maker.Chat || d.Maker.Key == renewed.Maker.Key {
		return false, nil
	}
	// A sale reserve authorizes one publication only. Keep its original terms
	// in the archived snapshot and require a fresh listing without that authority.
	funding := *d.DirectFunding
	funding.AutoPairSellerMaxSats = ""
	if renewed.DirectFunding == nil || *renewed.DirectFunding != funding {
		return false, nil
	}
	if !reflect.DeepEqual(old.Economics, next.Economics) || old.FiatCurrency != next.FiatCurrency || !reflect.DeepEqual(old.MaximumFiatMinor, next.MaximumFiatMinor) || d.MinimumFiat != renewed.MinimumFiat || d.PremiumBps != renewed.PremiumBps || d.PublicDuration != renewed.PublicDuration || d.ContractDescription != renewed.ContractDescription || d.Window != renewed.Window || !slices.Equal(d.PaymentMethods, renewed.PaymentMethods) || !reflect.DeepEqual(d.PaymentOptions, renewed.PaymentOptions) || !reflect.DeepEqual(d.SWIFT, renewed.SWIFT) || d.Maker.BitcoinAddress != renewed.Maker.BitcoinAddress {
		return false, nil
	}
	snapshot, err := json.Marshal(old)
	if err != nil {
		return false, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO arket_v1.offer_cycles(trade_id,generation,maker,snapshot,standing_window)
 VALUES($1,$2,$3,$4,(SELECT window_key FROM arket_v1.standing_window_trades WHERE trade_id=$1 AND actor=$3 AND outcome=0))`, old.Id, previous, c.Actor, snapshot)
	if err != nil {
		return false, err
	}
	if !direct {
		if _, err = tx.Exec(ctx, `DELETE FROM arket_v1.standing_window_trades WHERE trade_id=$1 AND actor=$2 AND outcome=0`, old.Id, c.Actor); err != nil {
			return false, err
		}
	}
	_, err = tx.Exec(ctx, `UPDATE arket_v1.trades SET state='draft',revision=revision+1,principal_sats=$2,fiat_currency=$3,fiat_minor=$4,details=$5,minimum_sats=$6,maximum_sats=$7,maximum_fiat_minor=$8,trade_window=$9 WHERE id=$1`, old.Id, next.PrincipalSats, next.FiatCurrency, next.FiatMinor, next.Details, next.MinimumSats, next.MaximumSats, next.MaximumFiatMinor, window)
	return err == nil, err
}

// The command and monitor may see the same registration. Only the first
// writer for this operation can advance it to finalization.
func (s *Store) SaveRolloverCheckpoint(ctx context.Context, id, operation, signed string) (bool, error) {
	tag, err := s.Pool.Exec(ctx, `UPDATE arket_v1.trades
 SET details=jsonb_set(details::jsonb,'{rollover,finalCheckpoint}',to_jsonb($3::text))::text
 WHERE id=$1 AND state='draft' AND details::jsonb#>>'{rollover,operation}'=$2
 AND details::jsonb#>>'{rollover,finalCheckpoint}' IS NULL`, id, operation, signed)
	return tag.RowsAffected() == 1, err
}

// The new contract becomes public only after observing its exact output and lifetime.
func (s *Store) FinishRollover(ctx context.Context, t wire.Trade, d market.TradeDetails, lock market.Lock, expiry int64) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	now := time.Now().Unix()
	op := d.Rollover.Operation
	d.Rollover = nil
	d.Locks = []market.Lock{lock}
	d.PublicUntil = market.PublicationDeadline(d, now, expiry)
	t.State = "listed"
	if d.PublicUntil != now+d.PublicDuration {
		t.State = "paused"
		d.PublicUntil = min(now, d.LatestMatchAt)
	}
	market.PutDetails(&t, d)
	err = tx.QueryRow(ctx, `UPDATE arket_v1.trades SET state=$2,details=$3,revision=revision+1 WHERE id=$1 AND state='draft' AND details::jsonb#>>'{rollover,operation}'=$4 RETURNING revision::text`, t.Id, t.State, t.Details, op).Scan(&t.Revision)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(186202)`); err != nil {
		return err
	}
	// The maker signed the renewed draft. Publication is the coordinator's
	// observation, so it has no second maker command in the recovery archive.
	if _, err = tx.Exec(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision,audience,occurred_at,actor,action,state) VALUES('trade_changed',$1,$2,$3,clock_timestamp(),$4,'publish',$5)`, t.Id, t.Revision, []string{t.Maker}, d.Arbiter, t.State); err != nil {
		return err
	}
	if t.State == "listed" {
		summary, err := listingSummary(t)
		if err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision,listing) VALUES('listing_changed',$1,$2,$3)`, t.Id, t.Revision, summary); err != nil {
			return err
		}
	}
	if _, err = tx.Exec(ctx, `SELECT pg_notify('arket_v1_events','')`); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
