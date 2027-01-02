package store

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
)

func savedWriter(ctx context.Context, q rowQuerier, c wire.WriterCommand) (Result, bool, error) {
	if c.Action == "status" {
		// Reads always report the current fence.
		return Result{}, false, nil
	}
	var digest string
	var saved Result
	var retired bool
	err := q.QueryRow(ctx, `SELECT digest,status,result,retired FROM (
		SELECT digest,status,result,false AS retired FROM arket_v1.writer_commands WHERE key=$1 AND command_id=$2
		UNION ALL
		SELECT digest,status,result,true AS retired FROM arket_v1.commands WHERE actor=$3 AND command_id=$4 AND $5
	) AS authority ORDER BY retired DESC LIMIT 1`, market.WriterKey(c), c.CommandId, escrowReservationOwner, retiredOperation(c.OperationId), c.Action == "dispatch").Scan(&digest, &saved.Status, &saved.Body, &retired)
	if errors.Is(err, pgx.ErrNoRows) {
		return Result{}, false, nil
	}
	if err != nil {
		return Result{}, false, err
	}
	if retired {
		if saved.Status == 409 {
			return saved, true, nil
		}
		return result(409, wire.Failure{Code: "ruling_renewed", Message: "Review the payout on the renewed escrow."}), true, nil
	}
	if digest != market.WriterDigest(c) {
		return result(409, wire.Failure{Code: "command_conflict", Message: "This writer command ID already has different bytes."}), true, nil
	}
	return saved, true, nil
}

// Completion retries return saved bytes without another Ark observation.
func (s *Store) WriterResult(ctx context.Context, c wire.WriterCommand) (Result, bool, error) {
	return savedWriter(ctx, s.Pool, c)
}

// A durable operation fence outlives its device lease. No timeout/release can
// clear uncertain financial work. Reconcile is called only after the HTTP
// boundary independently observes the exact outputs through the fixed Ark reader.
// This coordinates application authority; it cannot revoke wallet keys or block
// direct Ark transactions or revoke existing Bitcoin signatures. Application SDK
// dispatch uses ExecuteWriter's runtime lock, rather than a saved status response.
func (s *Store) Writer(ctx context.Context, c wire.WriterCommand) (Result, error) {
	if c.Action == "dispatch" {
		return Result{}, errors.New("dispatch requires ExecuteWriter")
	}
	return writer(ctx, s.Pool, c, nil, nil)
}

func writer(ctx context.Context, db interface {
	Begin(context.Context) (pgx.Tx, error)
}, c wire.WriterCommand, recovery *wire.StoredCoordinatorRecovery, inputs []string) (Result, error) {
	tx, err := db.Begin(ctx)
	if err != nil {
		return Result{}, err
	}
	defer tx.Rollback(ctx)
	key := market.WriterKey(c)
	lock, namespace := key, 1
	if c.Action == "dispatch" {
		// ExecuteWriter holds the writer lock on this session through transport.
		// Only the operation lock against payout retirement is still needed.
		lock, namespace = c.OperationId, 4
	}
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,$2))`, lock, namespace); err != nil {
		return Result{}, err
	}
	out, found, err := savedWriter(ctx, tx, c)
	if err != nil {
		return Result{}, err
	}
	if !found {
		out, err = applyWriter(ctx, tx, key, c, inputs)
		if err != nil {
			return Result{}, err
		}
		if c.Action != "status" {
			_, err = tx.Exec(ctx, `INSERT INTO arket_v1.writer_commands(key,command_id,digest,status,result) VALUES ($1,$2,$3,$4,$5)`, key, c.CommandId, market.WriterDigest(c), out.Status, []byte(out.Body))
			if err != nil {
				return Result{}, err
			}
		}
	}
	if out.Status == 200 && recovery != nil {
		stored, err := saveCoordinatorRecovery(ctx, tx, *recovery)
		if err != nil {
			return Result{}, err
		}
		out.RecoverySignature = stored.Signature
	}
	if err = tx.Commit(ctx); err != nil {
		return Result{}, err
	}
	return out, nil
}

func applyWriter(ctx context.Context, tx pgx.Tx, key string, c wire.WriterCommand, inputs []string) (Result, error) {
	var state wire.WriterState
	var fence int64
	var expiry time.Time
	err := tx.QueryRow(ctx, `SELECT device,fence,expires_at,
        coalesce((SELECT operation_id FROM arket_v1.writer_operations
            WHERE key=$1 AND phase='submit' AND NOT completed),'')
        FROM arket_v1.wallet_writers WHERE key=$1 FOR UPDATE`, key).Scan(&state.Device, &fence, &expiry, &state.ActiveOperation)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return Result{}, err
	}
	state.Fence = strconv.FormatInt(fence, 10)
	if fence > 0 {
		state.ExpiresAt = expiry.UTC().Format(time.RFC3339Nano)
	}
	if c.Action == "status" {
		return result(200, state), nil
	}
	var now time.Time
	if err = tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
		return Result{}, err
	}
	reject := func(code, message string) (Result, error) {
		return result(409, wire.Failure{Code: code, Message: message}), nil
	}
	expected, _ := market.Decimal(c.ExpectedFence)
	owner := state.Device == c.Device && expected == fence && fence > 0
	switch c.Action {
	case "claim":
		switch {
		case expected != fence:
			return reject("writer_stale", "The writer fence changed. Read the current claim before retrying.")
		case state.ActiveOperation != "":
			return reject("writer_uncertain", "An authorized financial operation still needs Ark reconciliation. New writer authority remains blocked.")
		case fence > 0 && now.Before(expiry) && !owner:
			return reject("writer_busy", "This wallet is active in another browser. Release its writer claim first.")
		default:
			if !owner || !now.Before(expiry) {
				fence++
			}
			state = wire.WriterState{Fence: strconv.FormatInt(fence, 10), Device: c.Device, ExpiresAt: now.Add(2 * time.Minute).UTC().Format(time.RFC3339Nano), ActiveOperation: ""}
			_, err = tx.Exec(ctx, `INSERT INTO arket_v1.wallet_writers(key,device,fence,expires_at) VALUES ($1,$2,$3,$4) ON CONFLICT(key) DO UPDATE SET device=$2,fence=$3,expires_at=$4`, key, c.Device, fence, now.Add(2*time.Minute))
		}
	case "release":
		if !owner {
			return reject("writer_stale", "Only the current device and fence can release a writer claim.")
		} else if state.ActiveOperation != "" {
			return reject("writer_uncertain", "An authorized financial operation still needs Ark reconciliation. Release is blocked.")
		} else {
			_, err = tx.Exec(ctx, `UPDATE arket_v1.wallet_writers SET expires_at='epoch' WHERE key=$1`, key)
			state.ExpiresAt = time.Unix(0, 0).UTC().Format(time.RFC3339Nano)
		}
	case "cancel":
		// Only an unused standing preparation can be cancelled. Retire
		// its exact submit ID atomically so a delayed dispatch stays blocked.
		if !owner || state.ActiveOperation != "" || c.Scope == nil {
			return reject("writer_uncertain", "Issued dispatch authority cannot be cancelled or timed out.")
		}
		var window string
		e := tx.QueryRow(ctx, `SELECT window_key FROM arket_v1.standing_window_trades
			WHERE trade_id=$1 AND actor=$2 AND operation=$3 AND writer_key=$4 AND outcome IS NULL
			AND NOT EXISTS(SELECT 1 FROM arket_v1.writer_operations WHERE key=$4 AND operation_id=$3)`,
			c.Scope.TradeId, c.Scope.Actor, c.OperationId, key).Scan(&window)
		if errors.Is(e, pgx.ErrNoRows) {
			return reject("writer_intent_conflict", "This standing preparation is unavailable or has already been dispatched.")
		}
		if e != nil {
			return Result{}, e
		}
		if _, err = tx.Exec(ctx, `INSERT INTO arket_v1.writer_operations(key,operation_id,phase,digest,completed) VALUES($1,$2,'submit',$3,true)`, key, c.OperationId, c.Digest); err == nil {
			err = finishStandingWindowTrade(ctx, tx, window, c.Scope.TradeId, c.Scope.Actor, standingPreserve)
		}
	case "reconcile", "resume":
		var originalDigest string
		var completed bool
		e := tx.QueryRow(ctx, `SELECT digest,completed FROM arket_v1.writer_operations WHERE key=$1 AND operation_id=$2 AND phase='submit'`, key, c.OperationId).Scan(&originalDigest, &completed)
		if errors.Is(e, pgx.ErrNoRows) || e == nil && originalDigest != c.Digest {
			return reject("writer_intent_conflict", "Recover the exact authorized submission first.")
		}
		if e != nil {
			return Result{}, e
		}
		if expected != fence || state.ActiveOperation != c.OperationId || completed {
			return reject("writer_stale", "The active operation or writer fence changed.")
		}
		switch c.Action {
		case "reconcile":
			_, err = tx.Exec(ctx, `UPDATE arket_v1.writer_operations SET completed=true WHERE key=$1 AND operation_id=$2`, key, c.OperationId)
			state.ActiveOperation = ""
			// Keep any remaining owner lease. Reconciliation grants no new authority.
			if err == nil && (!owner || !now.Before(expiry)) {
				_, err = tx.Exec(ctx, `UPDATE arket_v1.wallet_writers SET expires_at='epoch' WHERE key=$1`, key)
				state.ExpiresAt = time.Unix(0, 0).UTC().Format(time.RFC3339Nano)
			}
		case "resume":
			if now.Before(expiry) && !owner {
				return reject("writer_busy", "Release or wait for the previous device lease before recovery.")
			}
			// Transfer only this durable intent. Claims and other operations stay
			// blocked; dispatch evidence and exact phase digests never reset.
			fence++
			_, err = tx.Exec(ctx, `UPDATE arket_v1.wallet_writers SET device=$2,fence=$3,expires_at=$4 WHERE key=$1`, key, c.Device, fence, now.Add(2*time.Minute))
			state.Device, state.Fence, state.ExpiresAt = c.Device, strconv.FormatInt(fence, 10), now.Add(2*time.Minute).UTC().Format(time.RFC3339Nano)
		}
	case "dispatch":
		if !owner {
			return reject("writer_stale", "Financial authority belongs to another device or fence.")
		}
		if !now.Before(expiry) && state.ActiveOperation != c.OperationId {
			return reject("writer_expired", "Renew the writer claim before authorizing financial work.")
		}
		if state.ActiveOperation != "" && state.ActiveOperation != c.OperationId {
			return reject("writer_uncertain", "Reconcile the existing financial operation before authorizing another.")
		}
		var operationDigest string
		var completed bool
		e := tx.QueryRow(ctx, `SELECT digest,completed FROM arket_v1.writer_operations WHERE key=$1 AND operation_id=$2 AND phase=$3`, key, c.OperationId, c.Phase).Scan(&operationDigest, &completed)
		if e == nil {
			if completed || operationDigest != c.Digest {
				return reject("writer_intent_conflict", "The financial operation is bound to different exact bytes or writer authority.")
			}
		} else if !errors.Is(e, pgx.ErrNoRows) {
			return Result{}, e
		} else {
			if c.Phase == "finalize" && state.ActiveOperation != c.OperationId {
				return reject("writer_not_submitted", "The exact submission must be dispatched before finalization.")
			}
			_, err = tx.Exec(ctx, `INSERT INTO arket_v1.writer_operations(key,operation_id,phase,digest,account_key,input_points)
                VALUES ($1,$2,$3,$4,$5,$6)`, key, c.OperationId, c.Phase, c.Digest, c.Key, inputs)
		}
		state.ActiveOperation = c.OperationId
	default:
		return Result{}, errors.New("unknown writer action")
	}
	return result(200, state), err
}

// TradeDispatch binds the durable recovery to the check of the current payout.
// CheckTrade only inspects the signed payload and the supplied participant view.
type TradeDispatch struct {
	PrepareJoint func(wire.Trade, wire.SignedTradeCommand, market.OfflineGrant) (market.Submission, error)
	joint        *jointDispatch
	wire.StoredCoordinatorRecovery
	Completion *wire.SignedTradeCommand
	CheckTrade func(trade wire.Trade, matchedTakeReturn bool) error
}

// All reads under the writer and input locks use the session that owns them.
// Requesting a second connection here can exhaust even a multi-connection pool
// when several independent writers dispatch at once.
func (d *TradeDispatch) check(ctx context.Context, q rowQuerier, c wire.WriterCommand, replay bool) error {
	grant, err := takeWriterGrant(ctx, q, c)
	if err != nil {
		return err
	}
	if grant != nil {
		if grant.Joint != "" && c.OperationId == grant.Funding {
			return d.prepareJoint(ctx, q, c, grant.Joint)
		}
		standalone := c.OperationId != grant.Return
		if !standalone {
			var automatic bool
			if err := q.QueryRow(ctx, `SELECT true, convert_from(result,'UTF8')::jsonb ? 'automatic'
				FROM arket_v1.commands WHERE actor=$1 AND command_id=$2 AND status=200`,
				d.Recovery.Authority, "take-return:"+grant.Funding).Scan(&standalone, &automatic); err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
			if automatic {
				return errors.New("the coordinator executes the approved outbid return")
			}
		}
		if standalone {
			if d.Completion != nil {
				return errors.New("a take grant cannot authorize trade completion")
			}
			return nil
		}
		// A winner's cancellation can share the losing return's transaction ID.
		// Without that return authorization, require the committed cancellation.
	}
	if replay {
		return nil
	}
	trade, err := participantTrade(ctx, q, []string{c.Scope.Actor}, c.Scope.TradeId, false)
	if err != nil {
		return err
	}
	return d.CheckTrade(trade, grant != nil)
}

// The session lock covers the current-fence check AND SDK transport, and uses
// the same key as handover. No SQL transaction spans the external call. A saved
// preparation/status response cannot provide this exclusion. A crash or lost
// acknowledgement leaves durable attempted evidence; it never permits resending.
func (s *Store) ExecuteWriter(ctx context.Context, c wire.WriterCommand, dispatch TradeDispatch, ready func(context.Context) error, effect func(context.Context) ([]byte, error), inputs ...string) (returned Result, returnedErr error) {
	if c.Action != "dispatch" || c.Scope == nil || dispatch.CheckTrade == nil || dispatch.Signature == "" ||
		dispatch.Completion != nil &&
			!(c.Phase == "finalize" && dispatch.Completion.Command.Action == "complete" ||
				(c.Phase == "submit" || c.Phase == "finalize") && dispatch.Completion.Command.Action == "publish") {
		return Result{}, errors.New("execution requires a trade dispatch, its recovery receipt and a payout check")
	}
	key := market.WriterKey(c)
	startedAt := time.Now()
	conn, err := s.Pool.Acquire(ctx)
	if err != nil {
		return Result{}, err
	}
	dbQueueTime := time.Since(startedAt)
	defer conn.Release()
	lockStarted := time.Now()
	if _, err = conn.Exec(ctx, `SELECT pg_advisory_lock(hashtextextended($1,1))`, key); err != nil {
		// Cancellation while acquiring a session lock has an uncertain outcome.
		_ = conn.Conn().Close(context.Background())
		return Result{}, err
	}
	writerLockTime := time.Since(lockStarted)
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if _, e := conn.Exec(cleanup, `SELECT pg_advisory_unlock(hashtextextended($1,1))`, key); e != nil {
			_ = conn.Conn().Close(cleanup) // Never return a locked session to the pool.
		}
	}()
	inputGuardStarted := time.Now()
	guard := writerInputGuard{conn: conn}
	defer guard.release()
	var jointConflict error
	if failure, err := guard.admit(ctx, c, inputs); err != nil {
		return Result{}, err
	} else if failure != nil {
		if failure.Code == "bitcoin_authorized" {
			jointConflict = jointInputConflict(ctx, conn, c)
		}
		if jointConflict == nil {
			return result(409, *failure), nil
		}
		if !errors.Is(jointConflict, ErrTakeAdmission) && !errors.Is(jointConflict, ErrJointSaleUnavailable) {
			return Result{}, jointConflict
		}
	}
	inputGuardTime := time.Since(inputGuardStarted)
	out, err := writer(ctx, conn, c, &dispatch.StoredCoordinatorRecovery, guard.points)
	defer func() {
		if returnedErr == nil && returned.Status == 200 {
			returned.RecoverySignature = out.RecoverySignature
		}
	}()
	if err != nil || out.Status != 200 {
		return out, err
	}
	var startedOrRecovered bool
	var saved []byte
	var timing string
	// Always recheck current authority, including retries with a historical
	// successful command result. Handover cannot pass this session lock.
	err = conn.QueryRow(ctx, `SELECT o.effect_started OR EXISTS(
            SELECT 1 FROM arket_v1.commands WHERE actor=$7 AND command_id=$8),
        o.effect_result,coalesce(o.effect_timing,'')
        FROM arket_v1.writer_operations o JOIN arket_v1.wallet_writers w ON w.key=o.key
        WHERE o.key=$1 AND o.operation_id=$2 AND o.phase=$3 AND o.digest=$4
        AND w.device=$5 AND w.fence=$6 AND NOT o.completed`,
		key, c.OperationId, c.Phase, c.Digest, c.Device, c.ExpectedFence,
		escrowReservationOwner, finalizedPairing(c.OperationId)).Scan(&startedOrRecovered, &saved, &timing)
	if errors.Is(err, pgx.ErrNoRows) {
		return result(409, wire.Failure{Code: "writer_stale", Message: "Financial authority changed before the SDK call."}), nil
	}
	if err != nil {
		return Result{}, err
	}
	if saved != nil {
		if dispatch.Completion != nil {
			if err = dispatch.check(ctx, conn, c, true); err != nil {
				return result(409, wire.Failure{Code: "invalid_completion", Message: "The saved operation does not authorize trade completion."}), nil
			}
		}
		return Result{Status: 200, Body: saved, Timing: readEffectTiming(timing), Replayed: true}, nil
	}
	if startedOrRecovered {
		out = result(409, wire.Failure{Code: "financial_uncertain", Message: "The exact effect may already have reached Ark. Recover its response or observe outputs; do not resubmit."})
		out.Timing = readEffectTiming(timing)
		out.Replayed = true
		return out, nil
	}
	if jointConflict != nil {
		return refuseJoint(ctx, conn, c, jointConflict)
	}
	err = dispatch.check(ctx, conn, c, false)
	if errors.Is(err, ErrTakeAdmission) || errors.Is(err, ErrJointSaleUnavailable) {
		return refuseJoint(ctx, conn, c, err)
	}
	if errors.Is(err, ErrObservedPairing) {
		return result(409, wire.Failure{Code: "financial_uncertain", Message: "The paired deposit was recorded while the wallet was away. Check the exact Ark outputs."}), nil
	}
	sdkStart := time.Now()
	if err == nil {
		err = ready(ctx)
	}
	if err != nil {
		return result(503, wire.Failure{Code: "financial_not_started", Message: "Ark preflight is unavailable. The exact operation remains saved and has not been sent."}), nil
	}
	preflightTime := time.Since(sdkStart)
	if err := armWriter(ctx, conn, key, c, dispatch); err != nil {
		if errors.Is(err, errJointBusy) {
			return result(503, wire.Failure{Code: "financial_not_started", Message: "The offer is being updated. The transaction is saved and has not been sent."}), nil
		}
		if errors.Is(err, ErrTakeAdmission) || errors.Is(err, ErrJointSaleUnavailable) {
			return refuseJoint(ctx, conn, c, err)
		}
		return Result{}, err
	}
	sdkStart = time.Now()
	body, effectErr := effect(ctx)
	sdkTime := preflightTime + time.Since(sdkStart)
	// Persist original dispatch timing with the exact receipt. Coordinator time
	// ends before this receipt write; Transport timing also covers persistence/network.
	// input_guard is a subset of coordinator time, not another wall-clock wait.
	// Session unlock/receipt persistence remain covered only by transport elapsed time.
	measured, _ := json.Marshal(wire.ServiceTiming{
		"sdkMs":                float64(sdkTime.Microseconds()) / 1000,
		"sdkPreflightMs":       float64(preflightTime.Microseconds()) / 1000,
		"coordinatorMs":        float64((time.Since(startedAt) - sdkTime).Microseconds()) / 1000,
		"inputGuardMs":         float64(inputGuardTime.Microseconds()) / 1000,
		"writerLockMs":         float64(writerLockTime.Microseconds()) / 1000,
		"coordinatorDBQueueMs": float64(dbQueueTime.Microseconds()) / 1000,
	})
	timing = string(measured)
	// A successful SDK reply may arrive as its deadline expires. Save it with
	// a fresh bounded budget while retaining the same writer session lock.
	receiptCtx, cancelReceipt := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancelReceipt()
	if effectErr != nil {
		// Diagnostic evidence never certifies success or permits another effect.
		_, _ = conn.Exec(receiptCtx, `UPDATE arket_v1.writer_operations SET effect_timing=$4 WHERE key=$1 AND operation_id=$2 AND phase=$3`, key, c.OperationId, c.Phase, timing)
		out = result(409, wire.Failure{Code: "financial_uncertain", Message: "The Ark response was interrupted. Recover the exact operation before continuing."})
		out.Timing = readEffectTiming(timing)
		return out, nil
	}
	if _, err = conn.Exec(receiptCtx, `UPDATE arket_v1.writer_operations SET effect_result=$4,effect_timing=$5 WHERE key=$1 AND operation_id=$2 AND phase=$3`, key, c.OperationId, c.Phase, body, timing); err != nil {
		return Result{}, err
	}
	return Result{Status: 200, Body: body, Timing: readEffectTiming(timing)}, nil
}

// HasWriterSubmission permits exact receipt recovery after the trade advances.
// The live fence and provider result are checked again under the writer lock.
func (s *Store) HasWriterSubmission(ctx context.Context, c wire.WriterCommand) (bool, error) {
	var found bool
	err := s.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.writer_operations
        WHERE key=$1 AND operation_id=$2 AND phase='submit' AND digest=$3 AND NOT completed)`,
		market.WriterKey(c), c.OperationId, c.Digest).Scan(&found)
	return found, err
}

// Diagnostic metadata has no execution authority. Unreadable retained metadata
// leaves the signed result intact and contributes no invented historical timing.
func readEffectTiming(encoded string) wire.ServiceTiming {
	var timing wire.ServiceTiming
	if json.Unmarshal([]byte(encoded), &timing) != nil {
		return nil
	}
	return timing
}

// Serialize with every scoped dispatch of this operation. A retained provider
// reply or an in-flight writer takes precedence over the conflict observation.
func retirePairingWriter(ctx context.Context, tx pgx.Tx, trade, generation, operation string, refusal Result, digest string) (bool, error) {
	var locked bool
	if err := tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock(hashtextextended($1,4))`, operation).Scan(&locked); err != nil || !locked {
		return false, err
	}
	rows, err := tx.Query(ctx, `SELECT key, account_key FROM arket_v1.writer_operations
		WHERE operation_id=$1 AND phase='submit' AND NOT completed`, operation)
	if err != nil {
		return false, err
	}
	type owner struct{ key, account string }
	var writers []string
	for rows.Next() {
		var w owner
		if err := rows.Scan(&w.key, &w.account); err != nil {
			rows.Close()
			return false, err
		}
		if market.TradeWriterKey(w.account, trade, generation) == w.key {
			writers = append(writers, w.key)
		}
	}
	if err := rows.Err(); err != nil {
		return false, err
	}
	for _, key := range writers {
		if err := tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock(hashtextextended($1,1))`, key).Scan(&locked); err != nil || !locked {
			return false, err
		}
		tag, err := tx.Exec(ctx, `UPDATE arket_v1.writer_operations SET completed=true
			WHERE key=$1 AND operation_id=$2 AND phase='submit' AND effect_result IS NULL AND NOT completed
			AND NOT EXISTS(SELECT 1 FROM arket_v1.writer_operations WHERE key=$1 AND operation_id=$2 AND phase<>'submit')`, key, operation)
		if err != nil || tag.RowsAffected() != 1 {
			return false, err
		}
	}
	_, err = tx.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result) VALUES($1,$2,$3,$4,$5)`, escrowReservationOwner, retiredOperation(operation), digest, refusal.Status, refusal.Body)
	return err == nil, err
}
