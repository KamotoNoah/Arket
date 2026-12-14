package store

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
)

func writerReservationScope(c wire.WriterCommand) string {
	if c.Scope != nil && (c.Action == "dispatch" || c.Action == "authorize") {
		return escrowReservationOwner
	}
	return ""
}

func savedWriter(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, c wire.WriterCommand) (Result, bool, error) {
	var digest string
	var saved Result
	var retired bool
	err := q.QueryRow(ctx, `SELECT digest,status,result,retired FROM (
		SELECT digest,status,result,false AS retired FROM arket_v1.writer_commands WHERE key=$1 AND command_id=$2
		UNION ALL
		SELECT digest,status,result,true AS retired FROM arket_v1.commands WHERE actor=$3 AND command_id=$4
	) AS authority ORDER BY retired DESC LIMIT 1`, market.WriterKey(c), c.CommandId, writerReservationScope(c), retiredOperation(c.OperationId)).Scan(&digest, &saved.Status, &saved.Body, &retired)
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
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,1)),
		CASE WHEN $2<>'' THEN pg_advisory_xact_lock(hashtextextended($3,4)) END`,
		market.WriterKey(c), writerReservationScope(c), c.OperationId); err != nil {
		return Result{}, err
	}
	digest := market.WriterDigest(c)
	if saved, found, e := savedWriter(ctx, tx, c); e != nil {
		return Result{}, e
	} else if found {
		if saved.Status == 200 && c.Action == "dispatch" && inputs != nil {
			if _, err = tx.Exec(ctx, `UPDATE arket_v1.writer_operations SET input_points=$4,account_key=$5 WHERE key=$1 AND operation_id=$2 AND phase=$3`, market.WriterKey(c), c.OperationId, c.Phase, inputs, c.Key); err != nil {
				return Result{}, err
			}
		}
		if recovery != nil && saved.Status == 200 {
			stored, err := saveCoordinatorRecovery(ctx, tx, *recovery)
			if err != nil {
				return Result{}, err
			}
			saved.RecoverySignature = stored.Signature
		}
		if err = tx.Commit(ctx); err != nil {
			return Result{}, err
		}
		return saved, nil
	}
	state := wire.WriterState{Fence: "0", Device: "", ExpiresAt: "", ActiveOperation: ""}
	var fence int64
	var expiry time.Time
	var now time.Time
	if err = tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
		return Result{}, err
	}
	err = tx.QueryRow(ctx, `SELECT device,fence,expires_at,active_operation FROM arket_v1.wallet_writers WHERE key=$1 FOR UPDATE`, market.WriterKey(c)).Scan(&state.Device, &fence, &expiry, &state.ActiveOperation)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return Result{}, err
	}
	err = nil // No row is the initial fence-zero state, not an unavailable service.
	state.Fence = strconv.FormatInt(fence, 10)
	if fence > 0 {
		state.ExpiresAt = expiry.UTC().Format(time.RFC3339Nano)
	}
	out := result(200, state)
	reject := func(code, message string) { out = result(409, wire.Failure{Code: code, Message: message}) }
	expected, _ := market.Decimal(c.ExpectedFence)
	owner := state.Device == c.Device && expected == fence && fence > 0
	switch c.Action {
	case "status":
	case "claim":
		switch {
		case expected != fence:
			reject("writer_stale", "The writer fence changed. Read the current claim before retrying.")
		case state.ActiveOperation != "":
			reject("writer_uncertain", "An authorized financial operation still needs Ark reconciliation. New writer authority remains blocked.")
		case fence > 0 && now.Before(expiry) && !owner:
			reject("writer_busy", "This wallet is active in another browser. Release its writer claim first.")
		default:
			if !owner || !now.Before(expiry) {
				fence++
			}
			state = wire.WriterState{Fence: strconv.FormatInt(fence, 10), Device: c.Device, ExpiresAt: now.Add(2 * time.Minute).UTC().Format(time.RFC3339Nano), ActiveOperation: ""}
			_, err = tx.Exec(ctx, `INSERT INTO arket_v1.wallet_writers(key,device,fence,expires_at) VALUES ($1,$2,$3,$4) ON CONFLICT(key) DO UPDATE SET device=$2,fence=$3,expires_at=$4`, market.WriterKey(c), c.Device, fence, now.Add(2*time.Minute))
			out = result(200, state)
		}
	case "release":
		if !owner {
			reject("writer_stale", "Only the current device and fence can release a writer claim.")
		} else if state.ActiveOperation != "" {
			reject("writer_uncertain", "An authorized financial operation still needs Ark reconciliation. Release is blocked.")
		} else {
			_, err = tx.Exec(ctx, `UPDATE arket_v1.wallet_writers SET expires_at='epoch' WHERE key=$1`, market.WriterKey(c))
			state.ExpiresAt = time.Unix(0, 0).UTC().Format(time.RFC3339Nano)
			out = result(200, state)
		}
	case "reconcile", "resume", "cancel":
		var originalDigest string
		var dispatched, completed bool
		e := tx.QueryRow(ctx, `SELECT digest,dispatched,completed FROM arket_v1.writer_operations WHERE key=$1 AND operation_id=$2 AND phase='submit'`, market.WriterKey(c), c.OperationId).Scan(&originalDigest, &dispatched, &completed)
		if errors.Is(e, pgx.ErrNoRows) && c.Action == "cancel" && owner && state.ActiveOperation == "" && c.Scope != nil {
			// The current writer may retire a standing preparation that has
			// not reached authorization. Commit a completed submit fence in
			// the same transaction, so a delayed dispatch cannot recreate it.
			var reserved bool
			if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.standing_window_trades WHERE trade_id=$1 AND actor=$2 AND operation=$3 AND writer_key=$4 AND outcome IS NULL)`, c.Scope.TradeId, c.Scope.Actor, c.OperationId, market.WriterKey(c)).Scan(&reserved); err != nil {
				return Result{}, err
			}
			if reserved {
				if _, err = tx.Exec(ctx, `INSERT INTO arket_v1.writer_operations(key,operation_id,phase,digest,device,fence,completed) VALUES($1,$2,'submit',$3,$4,$5,true)`, market.WriterKey(c), c.OperationId, c.Digest, c.Device, fence); err != nil {
					return Result{}, err
				}
				if err = retireUndispatchedStanding(ctx, tx, c); err != nil {
					return Result{}, err
				}
				break
			}
		}
		if errors.Is(e, pgx.ErrNoRows) || e == nil && originalDigest != c.Digest {
			reject("writer_intent_conflict", "Recover the exact authorized submission first.")
			break
		}
		if e != nil {
			return Result{}, e
		}
		if expected != fence || state.ActiveOperation != c.OperationId || completed {
			reject("writer_stale", "The active operation or writer fence changed.")
			break
		}
		switch c.Action {
		case "cancel":
			// A boarding intent can be cancelled after registration only when
			// its exact delete proof was acknowledged, and no commitment call
			// or swept-only partial disclosure was ever started. MuSig state
			// is abandoned, never reconstructed.
			// Cancellation never deletes retained bytes or input reservations.
			var aborted bool
			if dispatched {
				e = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.writer_operations WHERE key=$1 AND operation_id=$2 AND phase='submit'
 AND effect_request IS NOT NULL
 AND convert_from(effect_request,'UTF8')::jsonb->>'kind'='boarding-register'
 AND (NOT effect_started OR EXISTS(SELECT 1 FROM arket_v1.writer_operations WHERE key=$1 AND operation_id=$2 AND phase='abort' AND effect_result IS NOT NULL))
 AND NOT EXISTS(SELECT 1 FROM arket_v1.writer_operations WHERE key=$1 AND operation_id=$2 AND effect_started AND (phase='finalize' OR phase='signatures' AND EXISTS(SELECT 1 FROM arket_v1.writer_operations initial WHERE initial.key=$1 AND initial.operation_id=$2 AND initial.phase='submit' AND convert_from(initial.effect_request,'UTF8')::jsonb->>'sweptRecovery'='true'))))`, market.WriterKey(c), c.OperationId).Scan(&aborted)
				if e != nil {
					return Result{}, e
				}
			}
			if dispatched && !aborted || !owner && now.Before(expiry) {
				reject("writer_uncertain", "Issued dispatch authority cannot be cancelled or timed out.")
				break
			}
			fallthrough
		case "reconcile":
			_, err = tx.Exec(ctx, `UPDATE arket_v1.writer_operations SET completed=true WHERE key=$1 AND operation_id=$2`, market.WriterKey(c), c.OperationId)
			if err == nil {
				idleExpiry := time.Unix(0, 0)
				// Completing this intent does not renew or discard its owner's
				// remaining idle lease. Foreign reconciliation grants no authority.
				if owner && now.Before(expiry) {
					idleExpiry = expiry
				}
				_, err = tx.Exec(ctx, `UPDATE arket_v1.wallet_writers SET active_operation='',expires_at=$2 WHERE key=$1`, market.WriterKey(c), idleExpiry)
			}
			if err == nil && c.Action == "cancel" && !dispatched {
				err = retireUndispatchedStanding(ctx, tx, c)
			}
			state.ActiveOperation = ""
			if !owner || !now.Before(expiry) {
				state.ExpiresAt = time.Unix(0, 0).UTC().Format(time.RFC3339Nano)
			}
			out = result(200, state)
		case "resume":
			if now.Before(expiry) && !owner {
				reject("writer_busy", "Release or wait for the previous device lease before recovery.")
				break
			}
			// Transfer only this durable intent. Claims and other operations stay
			// blocked; dispatch evidence and exact phase digests never reset.
			fence++
			_, err = tx.Exec(ctx, `UPDATE arket_v1.wallet_writers SET device=$2,fence=$3,expires_at=$4 WHERE key=$1`, market.WriterKey(c), c.Device, fence, now.Add(2*time.Minute))
			if err == nil {
				_, err = tx.Exec(ctx, `UPDATE arket_v1.writer_operations SET device=$3,fence=$4 WHERE key=$1 AND operation_id=$2`, market.WriterKey(c), c.OperationId, c.Device, fence)
			}
			state.Device, state.Fence, state.ExpiresAt = c.Device, strconv.FormatInt(fence, 10), now.Add(2*time.Minute).UTC().Format(time.RFC3339Nano)
			out = result(200, state)
		}
	case "authorize", "dispatch", "receipt":
		if !owner {
			reject("writer_stale", "Financial authority belongs to another device or fence.")
			break
		}
		if !now.Before(expiry) && state.ActiveOperation != c.OperationId {
			reject("writer_expired", "Renew the writer claim before authorizing financial work.")
			break
		}
		if state.ActiveOperation != "" && state.ActiveOperation != c.OperationId {
			reject("writer_uncertain", "Reconcile the existing financial operation before authorizing another.")
			break
		}
		if c.Action == "receipt" {
			break
		} // Read-only lookup under the same lock below.
		var stopped bool
		err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.writer_operations WHERE key=$1 AND operation_id=$2 AND phase='abort' AND effect_started)`, market.WriterKey(c), c.OperationId).Scan(&stopped)
		if err != nil {
			return Result{}, err
		}
		if stopped && c.Phase != "abort" {
			reject("writer_aborting", "The original batch is being cancelled. Its signing session cannot continue.")
			break
		}
		if c.Phase == "abort" {
			var committed bool
			err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.writer_operations WHERE key=$1 AND operation_id=$2 AND effect_started AND (phase='finalize' OR phase='signatures' AND EXISTS(SELECT 1 FROM arket_v1.writer_operations initial WHERE initial.key=$1 AND initial.operation_id=$2 AND initial.phase='submit' AND convert_from(initial.effect_request,'UTF8')::jsonb->>'sweptRecovery'='true')))`, market.WriterKey(c), c.OperationId).Scan(&committed)
			if err != nil {
				return Result{}, err
			}
			if committed {
				reject("writer_uncertain", "The commitment may have been submitted. Observe it; cancellation is forbidden.")
				break
			}
		}
		var operationDigest, device string
		var completed bool
		var operationFence int64
		e := tx.QueryRow(ctx, `SELECT digest,device,fence,completed FROM arket_v1.writer_operations WHERE key=$1 AND operation_id=$2 AND phase=$3`, market.WriterKey(c), c.OperationId, c.Phase).Scan(&operationDigest, &device, &operationFence, &completed)
		if e == nil {
			if completed || operationDigest != c.Digest || device != c.Device || operationFence != fence {
				reject("writer_intent_conflict", "The financial operation is bound to different exact bytes or writer authority.")
				break
			}
		} else if !errors.Is(e, pgx.ErrNoRows) {
			return Result{}, e
		} else {
			// Dispatch creates the exact authorization and marks issued authority
			// in this same transaction. Separate authorization remains cancellable
			// until dispatch, but is not a prerequisite or extra client round trip.
			// Finalization cannot obtain a fence without an already dispatched submit.
			if c.Phase != "submit" {
				var submitted bool
				e = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.writer_operations WHERE key=$1 AND operation_id=$2 AND phase='submit' AND dispatched AND NOT completed)`, market.WriterKey(c), c.OperationId).Scan(&submitted)
				if e != nil {
					return Result{}, e
				}
				if !submitted {
					reject("writer_not_submitted", "The exact submission must be dispatched before finalization.")
					break
				}
			}
			_, err = tx.Exec(ctx, `INSERT INTO arket_v1.writer_operations(key,operation_id,phase,digest,device,fence,account_key) VALUES ($1,$2,$3,$4,$5,$6,$7)`, market.WriterKey(c), c.OperationId, c.Phase, c.Digest, c.Device, fence, c.Key)
		}
		if err != nil {
			return Result{}, err
		}
		_, err = tx.Exec(ctx, `UPDATE arket_v1.wallet_writers SET active_operation=$2 WHERE key=$1`, market.WriterKey(c), c.OperationId)
		if err == nil && c.Action == "dispatch" {
			_, err = tx.Exec(ctx, `UPDATE arket_v1.writer_operations SET dispatched=true WHERE key=$1 AND operation_id=$2 AND phase=$3`, market.WriterKey(c), c.OperationId, c.Phase)
		}
		state.ActiveOperation = c.OperationId
		out = result(200, state)
	}
	if err != nil {
		return Result{}, err
	}
	if out.Status == 200 && recovery != nil {
		stored, err := saveCoordinatorRecovery(ctx, tx, *recovery)
		if err != nil {
			return Result{}, err
		}
		out.RecoverySignature = stored.Signature
	}
	if out.Status == 200 && c.Action == "dispatch" && inputs != nil {
		if _, err = tx.Exec(ctx, `UPDATE arket_v1.writer_operations SET input_points=$4,account_key=$5 WHERE key=$1 AND operation_id=$2 AND phase=$3`, market.WriterKey(c), c.OperationId, c.Phase, inputs, c.Key); err != nil {
			return Result{}, err
		}
	}
	// Status reads are current, never replayed from a stale cache. Mutating
	// commands save both accepted and rejected results for exact uncertain retries.
	if c.Action != "status" && c.Action != "receipt" {
		_, err = tx.Exec(ctx, `INSERT INTO arket_v1.writer_commands(key,command_id,digest,status,result) VALUES ($1,$2,$3,$4,$5)`, market.WriterKey(c), c.CommandId, digest, out.Status, []byte(out.Body))
		if err != nil {
			return Result{}, err
		}
	}
	if err = tx.Commit(ctx); err != nil {
		return Result{}, err
	}
	return out, nil
}

// The session lock covers the current-fence check AND SDK transport, and uses
// the same key as handover. No SQL transaction spans the external call. A saved
// preparation/status response cannot provide this exclusion. A crash or lost
// acknowledgement leaves durable attempted evidence; it never permits resending.
func (s *Store) ExecuteWriter(ctx context.Context, c wire.WriterCommand, recovery *wire.StoredCoordinatorRecovery, payload []byte, ready func(context.Context) error, effect func(context.Context) ([]byte, error), inputs ...string) (returned Result, returnedErr error) {
	startedAt := time.Now()
	conn, err := s.Pool.Acquire(ctx)
	if err != nil {
		return Result{}, err
	}
	dbQueueTime := time.Since(startedAt)
	defer conn.Release()
	lockStarted := time.Now()
	if _, err = conn.Exec(ctx, `SELECT pg_advisory_lock(hashtextextended($1,1))`, market.WriterKey(c)); err != nil {
		// Cancellation while acquiring a session lock has an uncertain outcome.
		_ = conn.Conn().Close(context.Background())
		return Result{}, err
	}
	writerLockTime := time.Since(lockStarted)
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if _, e := conn.Exec(cleanup, `SELECT pg_advisory_unlock(hashtextextended($1,1))`, market.WriterKey(c)); e != nil {
			_ = conn.Conn().Close(cleanup) // Never return a locked session to the pool.
		}
	}()
	inputGuardStarted := time.Now()
	if c.Action != "receipt" {
		// Intermediate batch phases inherit the exact original intent's inputs.
		if len(inputs) == 0 && c.Phase != "submit" {
			err = conn.QueryRow(ctx, `SELECT input_points FROM arket_v1.writer_operations WHERE key=$1 AND operation_id=$2 AND phase='submit'`, market.WriterKey(c), c.OperationId).Scan(&inputs)
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return Result{}, err
			}
		}
		inputs = append([]string(nil), inputs...)
		slices.Sort(inputs)
		inputs = slices.Compact(inputs)
		if len(inputs) > 100 {
			return Result{}, errors.New("financial input set exceeds its bound")
		}
		for _, point := range inputs {
			pos := strings.IndexByte(point, ':')
			if pos != 64 || !market.ValidKey(point[:pos]) {
				return Result{}, errors.New("invalid financial input")
			}
			index, e := strconv.ParseUint(point[pos+1:], 10, 32)
			if e != nil || strconv.FormatUint(index, 10) != point[pos+1:] {
				return Result{}, errors.New("invalid financial input index")
			}
		}
		if len(inputs) > 0 {
			if _, err = conn.Exec(ctx, `SELECT pg_advisory_lock(hashtextextended(point,2)) FROM unnest($1::text[]) point ORDER BY point`, inputs); err != nil {
				_ = conn.Conn().Close(context.Background())
				return Result{}, err
			}
			defer func() {
				cleanup, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancel()
				if _, e := conn.Exec(cleanup, `SELECT pg_advisory_unlock(hashtextextended(point,2)) FROM unnest($1::text[]) point`, inputs); e != nil {
					_ = conn.Conn().Close(cleanup)
				}
			}()
			// A NEW statement/snapshot after waiting for the lock is essential:
			// the competing authorization may have committed while we waited.
			var trade, generation string
			if c.Scope != nil {
				trade, generation = c.Scope.TradeId, c.Scope.Generation
			}
			var frozen, renewing bool
			if err = conn.QueryRow(ctx, `SELECT
				EXISTS(SELECT 1 FROM arket_v1.trade_bitcoin_inputs WHERE point=ANY($1::text[]) AND (operation_id<>$3 OR trade_id<>$4 OR generation<>$5)),
				EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=$2 AND command_id IN
					(SELECT 'retired-ruling-input:'||point FROM unnest($1::text[]) point
					 UNION ALL SELECT 'renewal-sponsor-input:'||point FROM unnest($1::text[]) point))`,
				inputs, escrowReservationOwner, c.OperationId, trade, generation).Scan(&frozen, &renewing); err != nil {
				return Result{}, err
			}
			if frozen {
				return result(409, wire.Failure{Code: "bitcoin_authorized", Message: "Another trade already reserved these inputs. Resume its saved transaction."}), nil
			}
			if renewing {
				return result(409, wire.Failure{Code: "ruling_renewed", Message: "The original escrow is reserved for renewal."}), nil
			}
			{
				if err = conn.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.writer_operations WHERE (account_key=$1 OR key=$1) AND NOT completed AND (input_points && $2::text[] OR dispatched AND cardinality(input_points)=0) AND NOT(key=$3 AND operation_id=$4))`, c.Key, inputs, market.WriterKey(c), c.OperationId).Scan(&frozen); err != nil {
					return Result{}, err
				}
				if frozen {
					return result(409, wire.Failure{Code: "financial_inputs_reserved", Message: "These inputs belong to another unresolved operation. Unrelated funds remain available."}), nil
				}
			}
		}
	}
	inputGuardTime := time.Since(inputGuardStarted)
	out, err := writer(ctx, conn, c, recovery, inputs)
	defer func() {
		if returnedErr == nil && returned.Status == 200 {
			returned.RecoverySignature = out.RecoverySignature
		}
	}()
	if err != nil || out.Status != 200 {
		return out, err
	}
	if payload != nil {
		if _, err = conn.Exec(ctx, `UPDATE arket_v1.writer_operations SET effect_request=$4 WHERE key=$1 AND operation_id=$2 AND phase=$3 AND digest=$5 AND effect_request IS NULL`, market.WriterKey(c), c.OperationId, c.Phase, payload, c.Digest); err != nil {
			return Result{}, err
		}
	}
	if c.Action == "receipt" {
		var digest string
		var started bool
		var body []byte
		var timing string
		err = conn.QueryRow(ctx, `SELECT digest,effect_started,effect_result,coalesce(effect_timing,'') FROM arket_v1.writer_operations WHERE key=$1 AND operation_id=$2 AND phase=$3`, market.WriterKey(c), c.OperationId, c.Phase).Scan(&digest, &started, &body, &timing)
		if errors.Is(err, pgx.ErrNoRows) {
			return result(409, wire.Failure{Code: "financial_not_started", Message: "The exact effect was never started."}), nil
		}
		if err != nil {
			return Result{}, err
		}
		if digest != c.Digest {
			return result(409, wire.Failure{Code: "writer_intent_conflict", Message: "Recover the exact saved request."}), nil
		}
		if !started {
			return result(409, wire.Failure{Code: "financial_not_started", Message: "The exact effect was never started."}), nil
		}
		if body != nil {
			return Result{Status: 200, Body: body, Timing: readEffectTiming(timing), Replayed: true}, nil
		}
		return result(409, wire.Failure{Code: "financial_uncertain", Message: "The effect started without a saved reply. Do not repeat it."}), nil
	}
	var started bool
	var saved []byte
	var timing string
	// Always recheck current authority, including retries with a historical
	// successful command result. Handover cannot pass this session lock.
	err = conn.QueryRow(ctx, `SELECT o.effect_started,o.effect_result,coalesce(o.effect_timing,'')
        FROM arket_v1.writer_operations o JOIN arket_v1.wallet_writers w ON w.key=o.key
        WHERE o.key=$1 AND o.operation_id=$2 AND o.phase=$3 AND o.digest=$4
        AND o.device=$5 AND o.fence=$6 AND NOT o.completed AND o.dispatched
        AND w.device=o.device AND w.fence=o.fence AND w.active_operation=o.operation_id
        AND ($3='abort' OR NOT EXISTS(SELECT 1 FROM arket_v1.writer_operations stop
          WHERE stop.key=o.key AND stop.operation_id=o.operation_id AND stop.phase='abort' AND stop.effect_started))
        AND ($3<>'abort' OR NOT EXISTS(SELECT 1 FROM arket_v1.writer_operations effect
          WHERE effect.key=o.key AND effect.operation_id=o.operation_id AND effect.effect_started
          AND (effect.phase='finalize' OR effect.phase='signatures' AND EXISTS(
            SELECT 1 FROM arket_v1.writer_operations initial WHERE initial.key=o.key AND initial.operation_id=o.operation_id
            AND initial.phase='submit' AND convert_from(initial.effect_request,'UTF8')::jsonb->>'sweptRecovery'='true'))))`,
		market.WriterKey(c), c.OperationId, c.Phase, c.Digest, c.Device, c.ExpectedFence).Scan(&started, &saved, &timing)
	if errors.Is(err, pgx.ErrNoRows) {
		return result(409, wire.Failure{Code: "writer_stale", Message: "Financial authority changed before the SDK call."}), nil
	}
	if err != nil {
		return Result{}, err
	}
	if saved != nil {
		return Result{Status: 200, Body: saved, Timing: readEffectTiming(timing), Replayed: true}, nil
	}
	if started {
		out = result(409, wire.Failure{Code: "financial_uncertain", Message: "The exact effect may already have reached Ark. Recover its response or observe outputs; do not resubmit."})
		out.Timing = readEffectTiming(timing)
		out.Replayed = true
		return out, nil
	}
	sdkStart := time.Now()
	if err = ready(ctx); err != nil {
		return result(503, wire.Failure{Code: "financial_not_started", Message: "Ark preflight is unavailable. The exact operation remains saved and has not been sent."}), nil
	}
	preflightTime := time.Since(sdkStart)
	// Autocommit before transport. The operation remains fenced even if this
	// process disappears immediately after the write or during the SDK call.
	if _, err = conn.Exec(ctx, `UPDATE arket_v1.writer_operations SET effect_started=true WHERE key=$1 AND operation_id=$2 AND phase=$3`, market.WriterKey(c), c.OperationId, c.Phase); err != nil {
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
		_, _ = conn.Exec(receiptCtx, `UPDATE arket_v1.writer_operations SET effect_timing=$4 WHERE key=$1 AND operation_id=$2 AND phase=$3`, market.WriterKey(c), c.OperationId, c.Phase, timing)
		out = result(409, wire.Failure{Code: "financial_uncertain", Message: "The Ark response was interrupted. Recover the exact operation before continuing."})
		out.Timing = readEffectTiming(timing)
		return out, nil
	}
	if _, err = conn.Exec(receiptCtx, `UPDATE arket_v1.writer_operations SET effect_result=$4,effect_timing=$5 WHERE key=$1 AND operation_id=$2 AND phase=$3`, market.WriterKey(c), c.OperationId, c.Phase, body, timing); err != nil {
		return Result{}, err
	}
	return Result{Status: 200, Body: body, Timing: readEffectTiming(timing)}, nil
}

func (s *Store) WriterRequest(ctx context.Context, key, id, phase string) ([]byte, error) {
	var payload []byte
	err := s.Pool.QueryRow(ctx, `SELECT effect_request FROM arket_v1.writer_operations WHERE key=$1 AND operation_id=$2 AND phase=$3`, key, id, phase).Scan(&payload)
	return payload, err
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

func (s *Store) WriterEffect(ctx context.Context, key, id, phase string) ([]byte, error) {
	var payload []byte
	err := s.Pool.QueryRow(ctx, `SELECT effect_result FROM arket_v1.writer_operations
WHERE key=$1 AND operation_id=$2 AND phase=$3 AND effect_result IS NOT NULL`, key, id, phase).Scan(&payload)
	return payload, err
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
		if _, err = tx.Exec(ctx, `UPDATE arket_v1.wallet_writers SET active_operation='' WHERE key=$1 AND active_operation=$2`, key, operation); err != nil {
			return false, err
		}
	}
	_, err = tx.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result) VALUES($1,$2,$3,$4,$5)`, escrowReservationOwner, retiredOperation(operation), digest, refusal.Status, refusal.Body)
	return err == nil, err
}
