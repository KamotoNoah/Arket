package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Retain consent once. The encrypted archive is already stored under the
// account and recovery ID. Provider observations cannot be supplied by a job.
const insertObservation = `INSERT INTO arket_v1.pending_observations
 (actor,command_id,trade_id,revision,operation,signed,account,recovery_id,expires_at,due)`

func observationConsent(signed wire.SignedTradeCommand) wire.SignedTradeCommand {
	return wire.SignedTradeCommand{Command: signed.Command, Signature: signed.Signature}
}

// A joint take cannot exist at Ark until arm updates this row. Schedule
// only expiry cleanup until then. Independent takes can arrive immediately.
func queueMatch(ctx context.Context, tx pgx.Tx, signed wire.SignedTradeCommand, r wire.CoordinatorRecovery, grant TakeWriterGrant, quotedAt string) error {
	asOf, err := time.Parse(time.RFC3339Nano, quotedAt)
	if err != nil {
		return err
	}
	c := signed.Command
	_, err = tx.Exec(ctx, insertObservation+` VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,CASE WHEN $10 THEN $9 ELSE now() END)`,
		c.Actor, c.CommandId, c.TradeId, c.ExpectedRevision, grant.Funding, observationConsent(signed), r.Account, market.RecoveryID(r), asOf.Add(market.RateQuoteLifetime), grant.Joint != "")
	return err
}

const (
	writerObservationLifetime = "interval '10 minutes'"
	writerObservationFallback = "interval '8 seconds'"
)

func armWriter(ctx context.Context, conn *pgxpool.Conn, key string, c wire.WriterCommand, dispatch TradeDispatch) error {
	if dispatch.joint != nil {
		return dispatch.joint.arm(ctx, conn, key, c)
	}
	// Autocommit before transport. The operation remains fenced even if this
	// process disappears immediately after the write or during the SDK call.
	start := `UPDATE arket_v1.writer_operations SET effect_started=true WHERE key=$1 AND operation_id=$2 AND phase=$3 AND NOT effect_started`
	args := []any{key, c.OperationId, c.Phase}
	if signed := dispatch.Completion; signed != nil {
		// Arm observation and finalization together. Never retry the financial
		// effect, even when the provider reply or this process is lost.
		start = `WITH armed AS (` + start + ` RETURNING operation_id) ` + insertObservation +
			` SELECT $4,$5,$6,$7,operation_id,$8,$9,$10,now()+` + writerObservationLifetime + `,now()+` + writerObservationFallback + ` FROM armed`
		cmd := signed.Command
		recovery := dispatch.Recovery
		if cmd.Action == "publish" {
			if signed.Recovery == nil || signed.Recovery.Account != recovery.Account {
				return errors.New("publication needs its own recovery archive")
			}
			recovery = *signed.Recovery
			// A provider that only countersigned the submitted checkpoints
			// still needs finalize. Re-arm only the identical publication.
			if c.Phase == "finalize" {
				start += ` WHERE true ON CONFLICT (actor,command_id) DO UPDATE
 SET expires_at=EXCLUDED.expires_at,due=EXCLUDED.due
 WHERE pending_observations.operation=EXCLUDED.operation AND pending_observations.signed=EXCLUDED.signed
 AND pending_observations.account=EXCLUDED.account AND pending_observations.recovery_id=EXCLUDED.recovery_id`
			}
		}
		consent := observationConsent(*signed)
		args = append(args, cmd.Actor, cmd.CommandId, cmd.TradeId, cmd.ExpectedRevision, consent, recovery.Account, market.RecoveryID(recovery))
	}
	tag, err := conn.Exec(ctx, start, args...)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errors.New("writer operation could not be armed")
	}
	return nil
}

// WakePendingObservation accelerates a Take after finalization. The existing
// due time still covers a process crash or a missing provider reply.
func (s *Store) WakePendingObservation(ctx context.Context, operation string) (bool, error) {
	tag, err := s.Pool.Exec(ctx, `UPDATE arket_v1.pending_observations SET due=now() WHERE operation=$1`, operation)
	return tag.RowsAffected() > 0, err
}

// AdvanceWriterObservation shortens only the original crash fallback. A
// slow finalization can outlive it, in which case the worker owns the retry.
func (s *Store) AdvanceWriterObservation(ctx context.Context, c wire.TradeCommand, operation string) error {
	_, err := s.Pool.Exec(ctx, `UPDATE arket_v1.pending_observations SET due=now()+interval '250 milliseconds'
 WHERE actor=$1 AND command_id=$2 AND operation=$3 AND due>now()+interval '250 milliseconds'
 AND due=expires_at-`+writerObservationLifetime+`+`+writerObservationFallback,
		c.Actor, c.CommandId, operation)
	return err
}

// PendingObservation is bound to the original command and its stored archive.
// The caller must authenticate the command and independently observe outputs.
type PendingObservation struct {
	Signed                  wire.SignedTradeCommand
	Generation, Operation   string
	OtherWinner, SealedTake bool
}

// ObservePending claims one due record without holding a connection across
// the callback. Only a committed receipt or an obsolete record ends a retry.
func (s *Store) ObservePending(ctx context.Context, authority string, check func(PendingObservation) (obsolete bool, err error)) (bool, error) {
	var actor, id, trade, revision, operation, account, recoveryID string
	var raw, archive []byte
	var obsolete bool
	var job PendingObservation
	err := s.Pool.QueryRow(ctx, `WITH candidate AS (
 SELECT actor,command_id FROM arket_v1.pending_observations WHERE due<=now()
 ORDER BY due,actor,command_id LIMIT 1 FOR UPDATE SKIP LOCKED
 ), job AS (
 UPDATE arket_v1.pending_observations p SET due=now()+interval '4 seconds' FROM candidate c
 WHERE (p.actor,p.command_id)=(c.actor,c.command_id) RETURNING p.*,coalesce(p.signed->'command'->>'action','') AS action
 ), decision AS (
 SELECT j.*,t.revision AS current_revision,t.state,
 coalesce(j.action='match' AND t.taker<>j.actor,false) AS other_winner
 FROM job j LEFT JOIN arket_v1.trades t ON t.id=j.trade_id
 )
 SELECT j.actor,j.command_id,j.trade_id,j.revision::text,j.operation,j.account,j.recovery_id,j.signed,
 CASE WHEN j.action IN ('match','publish') AND (j.current_revision=j.revision OR j.other_winner) AND j.expires_at>now() THEN r.result END,
 (j.expires_at<=now() OR r.command_id IS NULL OR NOT j.other_winner AND
  (j.current_revision IS DISTINCT FROM j.revision OR (j.action='match' AND j.state<>'listed') OR (j.action='publish' AND j.state<>'draft'))),
 j.other_winner, j.action='match' AND NOT j.other_winner AND j.expires_at='infinity'
 FROM decision j LEFT JOIN arket_v1.commands r ON r.actor=j.account AND r.command_id=j.recovery_id AND r.status=202`).Scan(
		&actor, &id, &trade, &revision, &operation, &account, &recoveryID, &raw, &archive, &obsolete, &job.OtherWinner, &job.SealedTake)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	discard := func(reason error) (bool, error) {
		// A stale match observer may finish after another taker wins and
		// a second observer starts the return. Only that return can retire
		// an extended row, and only after a successful terminal check.
		_, err := s.Pool.Exec(ctx, `DELETE FROM arket_v1.pending_observations p WHERE actor=$1 AND command_id=$2 AND operation=$3
			AND (expires_at<>'infinity' OR $4)
			AND ($5 OR NOT EXISTS (SELECT 1 FROM arket_v1.trades t WHERE t.id=p.trade_id AND t.taker<>p.actor))`,
			actor, id, operation, job.OtherWinner && reason == nil && !obsolete, job.OtherWinner || job.Signed.Command.Action != "match")
		return true, errors.Join(reason, err)
	}
	if obsolete {
		return discard(nil)
	}
	if err := json.Unmarshal(raw, &job.Signed); err != nil {
		return discard(err)
	}
	c := job.Signed.Command
	if c.Actor != actor || c.CommandId != id || c.TradeId != trade || c.ExpectedRevision != revision ||
		job.Signed.Recovery != nil || job.Signed.TakeObservation != nil {
		return discard(errors.New("invalid stored observation consent"))
	}
	var scope struct{ Generation, Operation string }
	if json.Unmarshal([]byte(c.Payload), &scope) != nil || !market.ValidID(scope.Generation) ||
		!market.ValidKey(operation) || scope.Operation != operation {
		return discard(errors.New("invalid stored observation scope"))
	}
	job.Generation, job.Operation = scope.Generation, operation
	switch c.Action {
	case "match", "publish":
		var archived wire.StoredCoordinatorRecovery
		if json.Unmarshal(archive, &archived) != nil || market.RecoveryID(archived.Recovery) != recoveryID ||
			archived.Recovery.Authority != authority || archived.Recovery.Account != account || archived.Recovery.TradeId != trade ||
			archived.Recovery.Phase != string(c.Action) || archived.Recovery.OperationId != id ||
			archived.Recovery.Generation != job.Generation || archived.Recovery.RequestDigest != market.TradeDigest(c) {
			return discard(errors.New("invalid stored deposit recovery"))
		}
		job.Signed.Recovery = &archived.Recovery
	case "complete":
		if recoveryID != market.RecoveryID(wire.CoordinatorRecovery{Authority: authority, TradeId: trade,
			Generation: job.Generation, OperationId: operation, Phase: "finalize"}) {
			return discard(errors.New("invalid stored completion scope"))
		}
	default:
		return discard(errors.New("unsupported stored observation"))
	}
	done, err := check(job)
	if done {
		return discard(err)
	}
	return true, err
}

// Receipt and retirement must commit together, including when a connected
// wallet beats the background observation to the same result.
func commitTradeResult(ctx context.Context, tx pgx.Tx, c wire.TradeCommand, out Result, publicationKey string) (Result, error) {
	insert := `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result,publication_key)
 VALUES ($1,$2,$3,$4,$5,lower(nullif($6,''))) ON CONFLICT (publication_key) WHERE publication_key IS NOT NULL DO NOTHING`
	args := []any{c.Actor, c.CommandId, market.TradeDigest(c), out.Status, out.Body, publicationKey}
	if out.Status == 200 {
		switch {
		case c.Action == "match" || c.Action == "publish":
			insert = `WITH observed AS (DELETE FROM arket_v1.pending_observations WHERE actor=$1 AND command_id=$2) ` + insert
		case c.Action == "complete" && c.Payload != "":
			// Either participant can record a pairing. An independent return
			// clears only its exact leg, even if a peer has another one pending.
			insert = `WITH observed AS (DELETE FROM arket_v1.pending_observations WHERE operation=($7::jsonb->>'operation') AND trade_id=$8) ` + insert
			args = append(args, c.Payload, c.TradeId)
		}
	}
	tag, err := tx.Exec(ctx, insert, args...)
	if err != nil {
		return Result{}, err
	}
	if tag.RowsAffected() == 0 {
		// Roll back the entire draft, including any rollover and event.
		return result(409, wire.Failure{Code: "trade_exists", Message: "This deposit key already belongs to an offer."}), nil
	}
	return out, tx.Commit(ctx)
}
