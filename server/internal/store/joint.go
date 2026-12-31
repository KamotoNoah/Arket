package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Only an executable joint transaction may claim a listing. The original
// command and both recovery records must already be durable at this point.
var errJointBusy = errors.New("listing is being updated")
var errJointPending = errors.New("An approved take is being confirmed.")

type jointDispatch struct {
	consent wire.SignedTradeCommand
	funding market.Submission
}

func jointKey(id string) string { return "joint:" + id }

func jointOwner(ctx context.Context, q rowQuerier, id string) (string, error) {
	var digest string
	err := q.QueryRow(ctx, `SELECT digest FROM arket_v1.commands WHERE actor=$1 AND command_id=$2`, escrowReservationOwner, jointKey(id)).Scan(&digest)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return digest, err
}

// Check after locking the old listing, including when a draft would replace
// it. Only its exact match may change the revision while funding is in flight.
func checkJointOwner(ctx context.Context, tx pgx.Tx, t wire.Trade, d market.TradeDetails, c wire.TradeCommand) error {
	if t.State != "listed" || d.OfflinePairing == nil || !d.OfflinePairing.Joint {
		return nil
	}
	owner, err := jointOwner(ctx, tx, t.Id)
	if err != nil {
		return err
	}
	if owner != "" && (c.Action != "match" || owner != market.TradeDigest(c)) {
		return errJointPending
	}
	return nil
}

func (d *TradeDispatch) prepareJoint(ctx context.Context, q rowQuerier, c wire.WriterCommand, id string) error {
	if c.Phase != "submit" || d.Completion != nil || d.PrepareJoint == nil {
		return errors.New("joint funding needs its signed submission")
	}
	var raw, approval []byte
	t, err := scanTrade(q.QueryRow(ctx, `SELECT `+tradeColumns+`,
 (SELECT p.signed FROM arket_v1.pending_observations p WHERE p.actor=$2 AND p.command_id=$3 AND p.trade_id=t.id AND p.revision=t.revision AND p.account=$4 AND p.operation=$5 AND p.expires_at>now()),
 (SELECT g.result FROM arket_v1.commands g WHERE g.actor=$6 AND g.command_id='offline-pairing:'||(t.details::jsonb#>>'{locks,0,txid}') AND g.digest=t.id AND g.status=200)
 FROM arket_v1.trades t WHERE t.id=$1 AND t.state='listed' AND NOT EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=$6 AND command_id=$7)`,
		c.Scope.TradeId, c.Scope.Actor, id, c.Key, c.OperationId, escrowReservationOwner, jointKey(c.Scope.TradeId)), &raw, &approval)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && raw == nil {
		return ErrTakeAdmission
	}
	if err != nil {
		return err
	}
	var grant market.OfflineGrant
	var j jointDispatch
	if json.Unmarshal(raw, &j.consent) != nil || json.Unmarshal(approval, &grant) != nil {
		return errors.New("missing joint funding consent")
	}
	j.funding, err = d.PrepareJoint(t, j.consent, grant)
	if err == nil {
		d.joint = &j
	}
	return err
}

// No external call while the listing is locked. A competing writer, expiry,
// withdrawal or ordinary take must see either the whole decision or none.
func (j *jointDispatch) arm(ctx context.Context, conn *pgxpool.Conn, key string, c wire.WriterCommand) error {
	tx, err := conn.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	cmd := j.consent.Command
	t, err := scanTrade(tx.QueryRow(ctx, `SELECT `+tradeColumns+` FROM arket_v1.trades WHERE id=$1 FOR UPDATE NOWAIT`, cmd.TradeId))
	var db *pgconn.PgError
	if errors.As(err, &db) && db.Code == "55P03" {
		return errJointBusy
	}
	if err != nil {
		return err
	}
	d, err := market.ReadDetails(t)
	if err != nil {
		return err
	}
	if t.State != "listed" || t.Taker != nil || t.Revision != cmd.ExpectedRevision || d.Generation != c.Scope.Generation || market.OfferExpired(d, time.Now().Unix()) || time.Now().Unix() > d.LatestMatchAt {
		return ErrTakeAdmission
	}
	packet, err := json.Marshal(j.funding)
	if err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result) VALUES($1,$2,$3,202,$4) ON CONFLICT DO NOTHING`, escrowReservationOwner, jointKey(t.Id), market.TradeDigest(cmd), packet)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrTakeAdmission
	}
	tag, err = tx.Exec(ctx, `UPDATE arket_v1.pending_observations SET expires_at='infinity',due=now()+`+writerObservationFallback+`
 WHERE actor=$1 AND command_id=$2 AND operation=$3 AND account=$4 AND signed=$5 AND expires_at>clock_timestamp()`, cmd.Actor, cmd.CommandId, c.OperationId, c.Key, j.consent)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrTakeAdmission
	}
	tag, err = tx.Exec(ctx, `UPDATE arket_v1.writer_operations SET effect_started=true WHERE key=$1 AND operation_id=$2 AND phase='submit' AND NOT effect_started AND NOT completed AND digest=$3`, key, c.OperationId, c.Digest)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errors.New("joint funding already dispatched")
	}
	return tx.Commit(ctx)
}

// Retire only an unstarted writer. Both the encrypted recovery and the
// exact negative decision survive a lost admission response.
func refuseJoint(ctx context.Context, conn *pgxpool.Conn, c wire.WriterCommand) (Result, error) {
	tx, err := conn.Begin(ctx)
	if err != nil {
		return Result{}, err
	}
	defer tx.Rollback(ctx)
	key := market.WriterKey(c)
	tag, err := tx.Exec(ctx, `UPDATE arket_v1.writer_operations SET completed=true WHERE key=$1 AND operation_id=$2 AND phase='submit' AND digest=$3 AND NOT effect_started`, key, c.OperationId, c.Digest)
	if err != nil {
		return Result{}, err
	}
	if tag.RowsAffected() != 1 {
		return Result{}, errors.New("cannot retire attempted joint funding")
	}
	if err = recordJointRefusal(ctx, tx, key, c.Scope.Actor, c.Scope.TradeId, c.OperationId); err != nil {
		return Result{}, err
	}
	return result(409, wire.Failure{Code: "take_admission", Message: "The offer is no longer available. No funds were sent."}), tx.Commit(ctx)
}

// A seller can disappear between preparation and dispatch. Close a stale
// authorization on its next status read only if it never crossed the fence.
func (s *Store) CloseUnsentJoint(ctx context.Context, c wire.TradeCommand, r wire.CoordinatorRecovery, id string) (bool, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	key := market.TradeWriterKey(r.Account, c.TradeId, r.Generation)
	var locked bool
	if err = tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock(hashtextextended($1,1))`, key).Scan(&locked); err != nil || !locked {
		return false, err
	}
	var stale bool
	err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=$1 AND command_id=$2 AND digest=$3 AND status=202)
 AND NOT EXISTS(SELECT 1 FROM arket_v1.writer_operations WHERE key=$1 AND operation_id=$4 AND effect_started)
 AND NOT EXISTS(SELECT 1 FROM arket_v1.pending_observations p JOIN arket_v1.trades t ON t.id=p.trade_id WHERE p.actor=$5 AND p.command_id=$6
 AND p.operation=$4 AND p.expires_at>now() AND p.revision=t.revision AND t.state='listed')`,
		key, "take-writer:"+id, market.TradeDigest(c), id, c.Actor, c.CommandId).Scan(&stale)
	if err != nil || !stale {
		return false, err
	}
	if _, err = tx.Exec(ctx, `UPDATE arket_v1.writer_operations SET completed=true WHERE key=$1 AND operation_id=$2 AND NOT effect_started`, key, id); err != nil {
		return false, err
	}
	if err = recordJointRefusal(ctx, tx, key, c.Actor, c.TradeId, id); err != nil {
		return false, err
	}
	return true, tx.Commit(ctx)
}

func recordJointRefusal(ctx context.Context, tx pgx.Tx, key, actor, trade, id string) error {
	tag, err := tx.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result)
 SELECT $1,'take-refused:'||(convert_from(result,'UTF8')::jsonb->>'Joint'),digest,409,$4 FROM arket_v1.commands WHERE actor=$2 AND command_id=$3 AND status=202 ON CONFLICT(actor,command_id) DO UPDATE SET status=excluded.status
 WHERE arket_v1.commands.digest=excluded.digest AND arket_v1.commands.status=409`, actor, key, "take-writer:"+id, []byte("{}"))
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errors.New("missing joint writer grant")
	}
	if _, err = tx.Exec(ctx, `DELETE FROM arket_v1.pending_observations WHERE actor=$1 AND operation=$2`, actor, id); err != nil {
		return err
	}
	return preserveTakeStanding(ctx, tx, wire.TradeCommand{TradeId: trade, Actor: actor}, id)
}

func removeJoint(ctx context.Context, tx pgx.Tx, c wire.TradeCommand) error {
	tag, err := tx.Exec(ctx, `DELETE FROM arket_v1.commands WHERE actor=$1 AND command_id=$2 AND digest=$3 AND status=202`, escrowReservationOwner, jointKey(c.TradeId), market.TradeDigest(c))
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errors.New("joint dispatch differs from the selected take")
	}
	return nil
}

// A saved dispatch remains private. It carries the actual seller inputs
// needed to resume a pending registration after transport or process loss.
func (s *Store) JointDispatch(ctx context.Context, c wire.TradeCommand) (t wire.Trade, funding market.Submission, grant market.OfflineGrant, ok bool, err error) {
	var tx, approval []byte
	t, err = scanTrade(s.Pool.QueryRow(ctx, `SELECT `+tradeColumns+`,
 (SELECT result FROM arket_v1.commands WHERE actor=$2 AND command_id=$3 AND digest=$4 AND status=202),
 (SELECT result FROM arket_v1.commands WHERE actor=$2 AND command_id='offline-pairing:'||(t.details::jsonb#>>'{locks,0,txid}') AND digest=t.id AND status=200)
 FROM arket_v1.trades t WHERE id=$1`, c.TradeId, escrowReservationOwner, jointKey(c.TradeId), market.TradeDigest(c)), &tx, &approval)
	if err != nil || tx == nil {
		return
	}
	if err = json.Unmarshal(tx, &funding); err != nil {
		return
	}
	err = json.Unmarshal(approval, &grant)
	ok = err == nil
	return
}

// Claim both outputs together, under the same row and operation locks as
// commitFundedTake. Only observed but ineligible funding can enter this path.
func (s *Store) AuthorizeJointReturn(ctx context.Context, review market.TakeReview, expiry time.Time, a *market.Authority) (TakeReturn, error) {
	var empty TakeReturn
	d := review.Terms
	c := d.TakerConsent.Command
	id := d.Locks[0].Txid
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return empty, err
	}
	defer tx.Rollback(ctx)
	current, err := scanTrade(tx.QueryRow(ctx, `SELECT `+tradeColumns+` FROM arket_v1.trades WHERE id=$1 FOR UPDATE`, c.TradeId))
	if err != nil {
		return empty, err
	}
	owner, err := jointOwner(ctx, tx, c.TradeId)
	if err != nil {
		return empty, err
	}
	listed, err := market.ReadDetails(current)
	if err != nil || owner != market.TradeDigest(c) || current.State != "listed" || current.Revision != c.ExpectedRevision || current.Taker != nil || expiry.IsZero() {
		return empty, errors.New("joint listing changed")
	}
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, "take-operation:"+id); err != nil {
		return empty, err
	}
	if saved, err := savedTakeReturn(ctx, tx, c, id, d.Arbiter); err != nil {
		return empty, err
	} else if saved != nil {
		return *saved, nil
	}
	now := time.Now()
	if review.Eligibility(current, listed, c.ExpectedRevision, now) == market.TakeUncertain || review.CanCommit(current, listed, expiry, false, now) {
		return empty, errors.New("joint return lacks an ineligible take")
	}
	refund, err := a.SignJointRefund(ctx, review.Candidate, d)
	if err != nil {
		return empty, err
	}
	out := TakeReturn{Submission: refund, Automatic: true}
	raw, err := json.Marshal(out)
	if err != nil {
		return empty, err
	}
	if _, err = tx.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result) VALUES($1,$2,$3,200,$4)`, d.Arbiter, "take-return:"+id, owner, raw); err != nil {
		return empty, err
	}
	return out, tx.Commit(ctx)
}

func (s *Store) FinishJointReturn(ctx context.Context, c wire.TradeCommand, operation string) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	t, err := scanTrade(tx.QueryRow(ctx, `SELECT `+tradeColumns+` FROM arket_v1.trades WHERE id=$1 FOR UPDATE`, c.TradeId))
	if err != nil {
		return err
	}
	d, err := market.ReadDetails(t)
	if err != nil {
		return err
	}
	saved, err := savedTakeReturn(ctx, tx, c, operation, d.Arbiter)
	if err != nil {
		return err
	}
	if t.State != "listed" || t.Revision != c.ExpectedRevision || saved == nil || !saved.Automatic || !saved.Observed {
		return errors.New("joint return not yet observed")
	}
	if err = removeJoint(ctx, tx, c); err != nil {
		return err
	}
	grant, err := claimOfflinePairing(ctx, tx, t, d, market.SaleSource{})
	if err != nil {
		return err
	}
	var raw []byte
	err = tx.QueryRow(ctx, `DELETE FROM arket_v1.pending_observations WHERE actor=$1 AND command_id=$2 AND operation=$3 RETURNING signed`, c.Actor, c.CommandId, operation).Scan(&raw)
	if err != nil {
		return err
	}
	d.JointReturn = &market.JointReturn{Approval: grant.Consent}
	if err = json.Unmarshal(raw, &d.JointReturn.Take); err != nil {
		return err
	}
	if err = preserveTakeStanding(ctx, tx, c, operation); err != nil {
		return err
	}
	return finishJointWithdrawal(ctx, tx, t, d)
}

func finishJointWithdrawal(ctx context.Context, tx pgx.Tx, t wire.Trade, d market.TradeDetails) error {
	var err error
	t.State, d.Outcome = "withdrawn", "withdrawal"
	market.PutDetails(&t, d)
	if err = tx.QueryRow(ctx, `UPDATE arket_v1.trades SET state=$2,details=$3,revision=revision+1 WHERE id=$1 RETURNING revision::text`, t.Id, t.State, t.Details).Scan(&t.Revision); err != nil {
		return err
	}
	if err = applyStandingWindowOutcomes(ctx, tx, t); err != nil {
		return err
	}
	if err = recordTradeChange(ctx, tx, "listed", &t, changeOrigin{actor: d.Arbiter, action: "withdraw"}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// Resume only while this exact command owns the listing. The first input
// lock also serializes recovery with a slow or interrupted wallet submit.
func (s *Store) ResumeJointFunding(ctx context.Context, t wire.Trade, c wire.TradeCommand, bond market.Lock, id string, run func() (bool, error)) error {
	_, err := s.withApprovedSpend(ctx, t, bond, id, finalizedPairing(id), func(conn *pgxpool.Conn, finalized bool) (bool, bool, error) {
		if finalized {
			return false, false, nil
		}
		owner, err := jointOwner(ctx, conn, t.Id)
		if err != nil || owner != market.TradeDigest(c) {
			return false, false, err
		}
		acknowledged, err := run()
		var conflict *JointExcluded
		if errors.As(err, &conflict) {
			return false, false, excludeJoint(ctx, conn, t, c, id, conflict.Expiry)
		}
		return false, acknowledged, err
	})
	return err
}

// JointExcluded requires proof of a competing spend. A timeout or absent
// pending entry on its own cannot release either participant's inputs.
type JointExcluded struct{ Expiry *market.MakerPenalty }

func (*JointExcluded) Error() string { return "joint funding input spent by a different transaction" }

func excludeJoint(ctx context.Context, conn *pgxpool.Conn, t wire.Trade, c wire.TradeCommand, id string, expiry *market.MakerPenalty) error {
	tx, err := conn.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var account string
	err = tx.QueryRow(ctx, `SELECT p.account FROM arket_v1.trades t JOIN arket_v1.pending_observations p ON p.trade_id=t.id
 WHERE t.id=$1 AND t.state='listed' AND t.revision=$2 AND p.actor=$3 AND p.command_id=$4 AND p.operation=$5
 AND p.expires_at='infinity' FOR UPDATE OF t`, t.Id, t.Revision, c.Actor, c.CommandId, id).Scan(&account)
	if err != nil {
		return err
	}
	d, err := market.ReadDetails(t)
	if err != nil {
		return err
	}
	if saved, e := savedTakeReturn(ctx, tx, c, id, d.Arbiter); e != nil || saved != nil {
		return e
	}
	if err = removeJoint(ctx, tx, c); err != nil {
		return err
	}
	key := market.TradeWriterKey(account, t.Id, d.Generation)
	tag, err := tx.Exec(ctx, `UPDATE arket_v1.writer_operations SET completed=true WHERE key=$1 AND operation_id=$2 AND phase='submit' AND effect_started`, key, id)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errors.New("missing joint funding writer")
	}
	if err = recordJointRefusal(ctx, tx, key, c.Actor, t.Id, id); err != nil {
		return err
	}
	if expiry == nil {
		return tx.Commit(ctx)
	}
	if !expiry.Observed || !market.ValidKey(expiry.Operation) || expiry.Operation == id {
		return errors.New("missing observed expiration")
	}
	if err = discardOfflinePairing(ctx, tx, t, d); err != nil {
		return err
	}
	d.ExpiryReturn = expiry
	return finishJointWithdrawal(ctx, tx, t, d)
}
