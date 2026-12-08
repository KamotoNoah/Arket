package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
)

// Exact recovery commands share the existing durable command table. The account
// signature controls archive access; the application boundary verifies the trade actor
// and original coordinator before anything is committed here.
func (s *Store) SaveCoordinatorRecovery(ctx context.Context, value wire.StoredCoordinatorRecovery) (wire.StoredCoordinatorRecovery, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return value, err
	}
	defer tx.Rollback(ctx)
	value, err = saveCoordinatorRecovery(ctx, tx, value)
	if err != nil {
		return value, err
	}
	return value, tx.Commit(ctx)
}

// HasCoordinatorRecovery checks that the exact authenticated record was
// committed. A valid envelope supplied by a caller is only a proposed save.
func (s *Store) HasCoordinatorRecovery(ctx context.Context, r wire.CoordinatorRecovery) (bool, error) {
	var saved bool
	err := s.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.commands
WHERE actor=$1 AND command_id=$2 AND digest=$3 AND status=202)`,
		r.Account, market.RecoveryID(r), market.RecoveryDigest(r)).Scan(&saved)
	return saved, err
}

var ErrTakeAdmission = errors.New("the listing or standing pass is no longer available")

type standingTake struct {
	TradeID  string
	Revision string
	Rate     market.RateQuote
}

type TakeWriterGrant struct {
	Signature string `json:"-"`
	Actor     string
	Funding   string
	Return    string
}

func (s *Store) TakeWriterGrant(ctx context.Context, c wire.WriterCommand) (*TakeWriterGrant, error) {
	if c.Scope == nil {
		return nil, nil
	}
	id := "take-writer"
	if c.OperationId != "" {
		id += ":" + c.OperationId
	}
	var raw []byte
	err := s.Pool.QueryRow(ctx, `SELECT result FROM arket_v1.commands WHERE actor=$1 AND command_id=$2`,
		market.WriterKey(c), id).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var grant TakeWriterGrant
	if err := json.Unmarshal(raw, &grant); err != nil {
		return nil, err
	}
	if grant.Actor != c.Scope.Actor || c.OperationId != "" && c.OperationId != grant.Funding && c.OperationId != grant.Return {
		return nil, nil
	}
	return &grant, nil
}

// PrepareTake locks the same listing as match and availability. The receipt
// grants this exact attempt permission to proceed and leaves the listing public.
func (s *Store) PrepareTake(ctx context.Context, c wire.TradeCommand, rate market.RateQuote,
	standing *market.StandingPresentation, value wire.StoredCoordinatorRecovery, window *market.StandingWindowProof, settlementValid bool, grant ...TakeWriterGrant) (wire.StoredCoordinatorRecovery, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return value, err
	}
	defer tx.Rollback(ctx)
	current, err := scanTrade(tx.QueryRow(ctx, `SELECT `+tradeColumns+` FROM arket_v1.trades WHERE id=$1 FOR UPDATE`, c.TradeId))
	if err != nil {
		return value, err
	}
	r := value.Recovery
	refusalID := "take-refused:" + c.CommandId
	commandDigest := market.TradeDigest(c)
	var denied bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=$1 AND command_id=$2)`,
		c.Actor, refusalID).Scan(&denied); err != nil {
		return value, err
	}
	if denied {
		return value, ErrTakeAdmission
	}
	refuse := func() (wire.StoredCoordinatorRecovery, error) {
		if _, err := tx.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result) VALUES($1,$2,$3,409,$4)`,
			c.Actor, refusalID, commandDigest, []byte("{}")); err != nil {
			return value, err
		}
		if err := tx.Commit(ctx); err != nil {
			return value, err
		}
		return value, ErrTakeAdmission
	}
	var retained bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=$1 AND command_id=$2 AND digest=$3 AND status=202)`,
		r.Account, market.RecoveryID(r), market.RecoveryDigest(r)).Scan(&retained); err != nil {
		return value, err
	}
	if !retained {
		d, err := market.ReadDetails(current)
		if !settlementValid || err != nil || d.DirectFunding == nil || market.RetiredTradeHeld(current) || current.State != "listed" || current.Revision != c.ExpectedRevision ||
			market.OfferExpired(d, time.Now().Unix()) || market.VerifyRate(rate, d.Arbiter, true) != nil {
			return refuse()
		}
		if window != nil {
			if _, err := reserveStandingWindow(ctx, tx, c, *window, true); err != nil {
				if errors.Is(err, errStandingWindow) {
					// Do not commit private accounting or a pass redemption from
					// a failed reservation. No writer authority has been issued.
					return value, ErrTakeAdmission
				}
				return value, err
			}
		} else {
			return refuse()
		}
	}
	if len(grant) != 0 {
		raw, err := json.Marshal(grant[0])
		if err != nil {
			return value, err
		}
		key, digest := market.TradeWriterKey(r.Account, c.TradeId, r.Generation), market.TradeDigest(c)
		_, err = tx.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result) VALUES ($1,'take-writer',$2,202,$3)
ON CONFLICT(actor,command_id) DO NOTHING`, key, digest, raw)
		if err != nil {
			return value, err
		}
		tag, err := tx.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result)
SELECT $1,command_id,$2,202,$3 FROM unnest($4::text[]) AS scoped(command_id)
ON CONFLICT(actor,command_id) DO UPDATE SET status=excluded.status WHERE arket_v1.commands.digest=excluded.digest`,
			key, digest, raw, []string{"take-writer:" + grant[0].Funding, "take-writer:" + grant[0].Return})
		if err != nil {
			return value, err
		}
		if tag.RowsAffected() != 2 {
			return value, errors.New("the take writer has conflicting exact operation bytes")
		}
	}
	if !retained && len(grant) > 0 && grant[0].Signature != "" {
		signed, err := json.Marshal(wire.SignedTradeCommand{Command: c, Signature: grant[0].Signature})
		if err != nil {
			return value, err
		}
		asOf, err := time.Parse(time.RFC3339Nano, rate.AsOf)
		if err != nil {
			return value, err
		}
		_, err = tx.Exec(ctx, `INSERT INTO arket_v1.pending_takes(actor,command_id,trade_id,revision,operation,signed,account,recovery_id,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, c.Actor, c.CommandId, c.TradeId, c.ExpectedRevision, grant[0].Funding, signed, r.Account, market.RecoveryID(r), asOf.Add(market.RateQuoteLifetime))
		if err != nil {
			return value, err
		}
	}
	value, err = saveCoordinatorRecovery(ctx, tx, value)
	if err != nil {
		return value, err
	}
	return value, tx.Commit(ctx)
}

func lockStandingPass(ctx context.Context, tx pgx.Tx, serial string, command wire.TradeCommand) (bool, error) {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, "take-standing:"+serial); err != nil {
		return false, err
	}
	var digest string
	var raw []byte
	err := tx.QueryRow(ctx, `SELECT digest,result FROM arket_v1.commands WHERE actor=$1 AND command_id='take-standing'`, serial).Scan(&digest, &raw)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && digest == market.TradeDigest(command) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	var previous standingTake
	if err = json.Unmarshal(raw, &previous); err != nil {
		return false, err
	}
	trade, err := scanTrade(tx.QueryRow(ctx, `SELECT `+tradeColumns+` FROM arket_v1.trades WHERE id=$1`, previous.TradeID))
	if err != nil {
		return false, err
	}
	d, err := market.ReadDetails(trade)
	if err != nil {
		return false, err
	}
	return trade.State != "listed" || trade.Revision != previous.Revision ||
		market.OfferExpired(d, time.Now().Unix()) || market.VerifyRate(previous.Rate, d.Arbiter, true) != nil, nil
}

func saveCoordinatorRecovery(ctx context.Context, tx pgx.Tx, value wire.StoredCoordinatorRecovery) (wire.StoredCoordinatorRecovery, error) {
	r := value.Recovery
	id, digest := market.RecoveryID(r), market.RecoveryDigest(r)
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, r.Account+":"+id); err != nil {
		return value, err
	}
	var previous string
	var raw []byte
	err := tx.QueryRow(ctx, `SELECT digest,result FROM arket_v1.commands WHERE actor=$1 AND command_id=$2`, r.Account, id).Scan(&previous, &raw)
	if err == nil {
		if previous != digest {
			return value, errors.New("exact recovery command has conflicting bytes")
		}
		if err = json.Unmarshal(raw, &value); err != nil {
			return value, err
		}
	} else if errors.Is(err, pgx.ErrNoRows) {
		// Sequence order must also be commit order for this account. A later
		// page must not step over an earlier, still-uncommitted recovery row.
		if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, r.Account+":recovery-archive"); err != nil {
			return value, err
		}
		raw, err = json.Marshal(value)
		if err != nil {
			return value, err
		}
		_, err = tx.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result) VALUES ($1,$2,$3,202,$4)`, r.Account, id, digest, raw)
	}
	if err != nil {
		return value, err
	}
	return value, nil
}

func (s *Store) CoordinatorArchive(ctx context.Context, account, after string) (wire.CoordinatorArchive, error) {
	var position uint64
	var err error
	if after != "" {
		if len(after) != 64 || after[:48] != strings.Repeat("0", 48) {
			return wire.CoordinatorArchive{}, errors.New("invalid recovery archive cursor")
		}
		position, err = strconv.ParseUint(after[48:], 16, 63)
		if err != nil {
			return wire.CoordinatorArchive{}, errors.New("invalid recovery archive cursor")
		}
	}
	tx, err := s.Pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return wire.CoordinatorArchive{}, err
	}
	defer tx.Rollback(ctx)
	var head uint64
	if err = tx.QueryRow(ctx, `SELECT coalesce(max(recovery_seq),0) FROM arket_v1.commands WHERE actor=$1 AND command_id LIKE 'recovery:%'`, account).Scan(&head); err != nil {
		return wire.CoordinatorArchive{}, err
	}
	if position > head {
		return wire.CoordinatorArchive{}, errors.New("recovery cursor exceeds retained account history")
	}
	rows, err := tx.Query(ctx, `SELECT r.recovery_seq,r.result, accepted.result FROM arket_v1.commands r
LEFT JOIN arket_v1.commands accepted ON accepted.actor=convert_from(r.result,'UTF8')::jsonb#>>'{recovery,actor}'
 AND accepted.command_id=convert_from(r.result,'UTF8')::jsonb#>>'{recovery,operation_id}'
 AND accepted.status=200 AND convert_from(r.result,'UTF8')::jsonb#>>'{recovery,phase}'='match'
WHERE r.actor=$1 AND r.command_id LIKE 'recovery:%' AND r.recovery_seq>$2 ORDER BY r.recovery_seq LIMIT 33`, account, int64(position))
	if err != nil {
		return wire.CoordinatorArchive{}, err
	}
	defer rows.Close()
	boundary := ""
	if head > 0 {
		boundary = fmt.Sprintf("%064x", head)
	}
	out := wire.CoordinatorArchive{Records: []wire.StoredCoordinatorRecovery{}, Cursor: after, Account: account, Network: market.Network, Coordinator: market.Coordinator, Head: boundary}
	retainedBytes := 0
	for rows.Next() {
		var sequence uint64
		var raw, accepted []byte
		if err = rows.Scan(&sequence, &raw, &accepted); err != nil {
			return out, err
		}
		if len(out.Records) == 32 || len(out.Records) > 0 && retainedBytes+len(raw)+len(accepted) > 4<<20 {
			next := out.Cursor
			out.Next = &next
			break
		}
		var record wire.StoredCoordinatorRecovery
		if err = json.Unmarshal(raw, &record); err != nil {
			return out, err
		}
		if len(accepted) != 0 {
			var receipt wire.Receipt
			if err = json.Unmarshal(accepted, &receipt); err != nil {
				return out, err
			}
			record.MatchReceipt = &receipt
		}
		out.Records = append(out.Records, record)
		retainedBytes += len(raw) + len(accepted)
		out.Cursor = fmt.Sprintf("%064x", sequence)
	}
	if err = rows.Err(); err != nil {
		return out, err
	}
	rows.Close()
	if out.Next == nil {
		// Existing receipts bind disposable actors to this account. Check all
		// known accepted financial commands, pending contributions and writer
		// phases in the same SQL snapshot; zero rows is valid only with coverage.
		err = tx.QueryRow(ctx, `WITH recovery AS MATERIALIZED (
 SELECT (convert_from(result,'UTF8')::jsonb->'recovery')-'payload'-'signature'-'actor_signature' AS r FROM arket_v1.commands WHERE actor=$1 AND command_id LIKE 'recovery:%'),
 members AS (SELECT DISTINCT r->>'actor' AS actor,r->>'trade_id' AS trade FROM recovery)
 SELECT NOT EXISTS(SELECT 1 FROM arket_v1.writer_operations w WHERE (w.account_key=$1 OR w.key=$1) AND NOT EXISTS(
 SELECT 1 FROM recovery WHERE r->>'operation_id'=w.operation_id AND r->>'phase'=w.phase AND r->>'request_digest'=w.digest))
 AND NOT EXISTS(SELECT 1 FROM arket_v1.wallet_writers w WHERE w.active_operation<>'' AND
 (w.key=$1 OR EXISTS(SELECT 1 FROM arket_v1.writer_operations o WHERE o.key=w.key AND o.account_key=$1)) AND NOT EXISTS(
 SELECT 1 FROM recovery WHERE r->>'operation_id'=w.active_operation AND r->>'phase'='submit'))
 AND NOT EXISTS(SELECT 1 FROM arket_v1.events e JOIN members m ON m.actor=e.actor AND m.trade=e.trade_id WHERE e.action=ANY($2) AND NOT EXISTS(
 SELECT 1 FROM recovery WHERE r->>'actor'=e.actor AND r->>'trade_id'=e.trade_id AND r->>'operation_id'=e.command_id AND r->>'phase'=e.action))
 AND NOT EXISTS(SELECT 1 FROM arket_v1.trades t JOIN members m ON m.trade=t.id CROSS JOIN LATERAL jsonb_each(coalesce(t.details::jsonb->'funding','{}')) f
 WHERE f.key=m.actor AND NOT EXISTS(SELECT 1 FROM recovery JOIN arket_v1.commands c ON c.actor=m.actor AND c.command_id=r->>'operation_id'
 WHERE r->>'actor'=m.actor AND r->>'trade_id'=m.trade AND r->>'phase'='funding' AND c.status BETWEEN 200 AND 299
 AND ((convert_from(c.result,'UTF8')::jsonb->'trade'->>'details')::jsonb->'funding'->m.actor->>'operation')=f.value->>'operation'))`, account, market.RecoveryActions).Scan(&out.Complete)
		if err != nil {
			return out, err
		}
	}
	return out, tx.Commit(ctx)
}

// ReadTakeStatus reads the committed decisions together. Provider observations
// and the wallet's local dispatch evidence have separate lifetimes.
func (s *Store) ReadTakeStatus(ctx context.Context, c wire.TradeCommand, recovery wire.CoordinatorRecovery, operation, authority string) (wire.TakeStatus, error) {
	var status wire.TakeStatus
	var receipt, authorized []byte
	var refused, prepared, awaiting bool
	err := s.Pool.QueryRow(ctx, `SELECT
 (SELECT result FROM arket_v1.commands WHERE actor=$1 AND command_id=$2 AND digest=$3 AND status=200),
 (SELECT result FROM arket_v1.commands WHERE actor=$4 AND command_id=$5 AND digest=$3 AND status=200),
 EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=$1 AND command_id=$6 AND digest=$3 AND status=409),
 (EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=$7 AND command_id=$8 AND digest=$9 AND status=202) AND
  EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=$11 AND command_id=$12 AND digest=$3 AND status=202)),
 EXISTS(SELECT 1 FROM arket_v1.trades WHERE id=$10 AND taker<>$1),
 EXISTS(SELECT 1 FROM arket_v1.pending_takes p JOIN arket_v1.trades t ON t.id=p.trade_id
 WHERE p.actor=$1 AND p.command_id=$2 AND p.expires_at>now() AND t.state='listed' AND t.revision=p.revision)`,
		c.Actor, c.CommandId, market.TradeDigest(c), authority, "take-return:"+operation, "take-refused:"+c.CommandId,
		recovery.Account, market.RecoveryID(recovery), market.RecoveryDigest(recovery), c.TradeId, market.TradeWriterKey(recovery.Account, c.TradeId, recovery.Generation), "take-writer:"+operation).Scan(&receipt, &authorized, &refused, &prepared, &status.OtherWinner, &awaiting)
	if err != nil {
		return status, err
	}
	switch {
	case receipt != nil:
		status.State = "matched"
		err = json.Unmarshal(receipt, &status.Receipt)
	case authorized != nil:
		status.State = "return_authorized"
		var saved TakeReturn
		if err = json.Unmarshal(authorized, &saved); err != nil {
			return status, err
		}
		if saved.Receipt != nil {
			status.Batch = &wire.TakeBatchReceipt{Returned: saved.Receipt.Returned, Commitment: saved.Receipt.Commitment}
		} else if saved.Refresh != nil {
			status.Refresh = &wire.TakeBatchApproval{Proof: saved.Refresh.Proof, Message: saved.Refresh.Message, Forfeits: saved.Refresh.Forfeits}
		} else {
			status.Payout = &wire.TakeReturnPayout{SignedArkTx: saved.SignedArkTx, CheckpointTxs: saved.CheckpointTxs, PendingProof: saved.PendingProof}
		}
	case refused:
		status.State = "refused"
	case prepared:
		status.State = "prepared"
		if awaiting {
			status.AwaitingMatch = &awaiting
		}
	default:
		status.State = "unknown"
		status.OtherWinner = false
	}
	return status, err
}
