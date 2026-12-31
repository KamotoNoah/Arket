package httpapi

import (
	"arket/server/internal/ark"
	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"google.golang.org/grpc/status"
	"log/slog"
	"reflect"
	"slices"
	"strings"
	"time"
)

type writerSubmission struct {
	SignedArkTx   string   `json:"signedArkTx"`
	CheckpointTxs []string `json:"checkpointTxs"`
}

func (a *API) executeWriterCall(ctx context.Context, request wire.WriterExecution) (result applicationResult, failure *applicationError) {
	c := request.Authorization.Command
	if c.Action != "dispatch" {
		failure = &applicationError{400, "invalid_writer", "Execution requires an exact trade dispatch command."}
		return
	}
	if failure = authenticateWriter(request.Authorization); failure != nil {
		return
	}
	hash := sha256.Sum256([]byte(request.Payload))
	var points []string
	var submit writerSubmission
	var final struct {
		ArkTxid            string   `json:"arkTxid"`
		FinalCheckpointTxs []string `json:"finalCheckpointTxs"`
	}
	var canonical []byte
	var checkpoints []string
	var submission *psbt.Packet
	valid := hex.EncodeToString(hash[:]) == c.Digest
	if c.Phase == "submit" {
		valid = valid && json.Unmarshal([]byte(request.Payload), &submit) == nil
		canonical, _ = json.Marshal(submit)
		tx, err := psbt.NewFromRawBytes(strings.NewReader(submit.SignedArkTx), true)
		submission = tx
		valid = valid && err == nil && len(submit.SignedArkTx) <= ark.MaxFinancialPSBTChars
		if valid {
			valid = tx.UnsignedTx.TxHash().String() == c.OperationId && len(tx.UnsignedTx.TxIn) > 0 && len(tx.UnsignedTx.TxIn) <= 100
		}
		checkpoints = submit.CheckpointTxs
	} else {
		valid = valid && json.Unmarshal([]byte(request.Payload), &final) == nil && final.ArkTxid == c.OperationId
		canonical, _ = json.Marshal(final)
		checkpoints = final.FinalCheckpointTxs
	}
	valid = valid && bytes.Equal(canonical, []byte(request.Payload)) && len(checkpoints) > 0 && len(checkpoints) <= 100
	signedSubmit := c.Phase == "submit"
	publishing := signedSubmit && request.Completion != nil
	// Only a signed maker deposit can carry publication on submit. Bind each
	// signed checkpoint to one Ark input, regardless of checkpoint order.
	var inputs map[[32]byte]bool
	if publishing && valid {
		inputs = make(map[[32]byte]bool, len(checkpoints))
		for i, in := range submission.UnsignedTx.TxIn {
			inputs[in.PreviousOutPoint.Hash] = in.PreviousOutPoint.Index == 0 && len(submission.Inputs[i].TaprootScriptSpendSig) > 0
		}
		valid = len(inputs) == len(submission.Inputs) && len(inputs) == len(checkpoints)
	}
	for _, encoded := range checkpoints {
		if len(encoded) > ark.MaxFinancialPSBTChars {
			valid = false
			break
		}
		packet, err := psbt.NewFromRawBytes(strings.NewReader(encoded), true)
		if err != nil || len(packet.UnsignedTx.TxIn) == 0 {
			valid = false
			break
		}
		signedSubmit = signedSubmit && len(packet.Inputs) == 1 && len(packet.Inputs[0].TaprootScriptSpendSig) > 0
		if publishing {
			id := packet.UnsignedTx.TxHash()
			valid = valid && inputs[id] && signedSubmit
			delete(inputs, id)
		}
		for _, input := range packet.UnsignedTx.TxIn {
			points = append(points, input.PreviousOutPoint.String())
		}
	}
	valid = valid && len(points) <= 100
	if !valid {
		failure = &applicationError{400, "invalid_financial_payload", "The payload must match the exact signed phase, transaction and digest."}
		return
	}
	if publishing && (request.Preparation == nil || request.Preparation.Command.Action != "funding" || request.Completion.Command.Action != "publish") {
		return applicationResult{}, &applicationError{400, "invalid_completion", "A publication requires its signed funding reservation."}
	}
	if failure = a.authorizeWriterCompletion(c, request.Completion); failure != nil {
		return
	}
	if failure = a.writerScopeCall(ctx, c, &submit); failure != nil {
		return
	}
	if request.Recovery.Account != c.Key {
		failure = &applicationError{400, "recovery_invalid", "Current trade execution requires its exact encrypted recovery and scoped authority."}
		return
	}
	recovery, failure := a.prepareRecovery(ctx, recoveryInput{&request.Recovery, c.Scope.Actor, c.Scope.TradeId, c.Scope.Generation, c.OperationId, string(c.Phase), c.Digest})
	if failure != nil {
		return
	}
	if a.Offchain == nil {
		failure = &applicationError{409, "spending_disabled", "Financial transport is disabled."}
		return
	}
	var receipts wire.WriterReceipts
	var publication wire.StoredCoordinatorRecovery
	if signed := request.Completion; signed != nil && signed.Command.Action == "publish" {
		cmd := signed.Command
		publication, failure = a.prepareRecovery(ctx, recoveryInput{signed.Recovery, cmd.Actor, cmd.TradeId, c.Scope.Generation, cmd.CommandId, "publish", market.TradeDigest(cmd)})
		if failure != nil {
			return
		}
	}
	if signed := request.Preparation; signed != nil {
		cmd := signed.Command
		if cmd.Actor != c.Scope.Actor || cmd.TradeId != c.Scope.TradeId ||
			signed.Recovery == nil || signed.Recovery.Account != c.Key || signed.TakeObservation != nil {
			return applicationResult{}, &applicationError{400, "invalid_preparation", "Preparation must bind the exact writer and trade."}
		}
		if _, ok := a.tradeAuthorization(authSession{Actors: []string{c.Scope.Actor}}, *signed); !ok {
			return applicationResult{}, &applicationError{403, "trade_signature", "Invalid trade preparation signature."}
		}
		preparation := store.WriterPreparation{Command: c}
		if c.Phase == "submit" {
			p, ok := depositCommand(c, signed)
			if !ok || cmd.Action != "funding" || int64(p.Locks[0].Vout) >= int64(len(submission.UnsignedTx.TxOut)) {
				return applicationResult{}, &applicationError{400, "invalid_preparation", "Reservation must identify the exact deposit."}
			}
			lock := p.Locks[0]
			output := submission.UnsignedTx.TxOut[lock.Vout]
			if output.Value != lock.Value || hex.EncodeToString(output.PkScript) != lock.Script {
				return applicationResult{}, &applicationError{400, "invalid_preparation", "The submission differs from the reserved deposit."}
			}
			if publishing {
				approved, ok := depositCommand(c, request.Completion)
				p.OfflineGrant = nil // Only the reservation installs the grant.
				if !ok || !reflect.DeepEqual(p, approved) {
					return applicationResult{}, &applicationError{400, "invalid_completion", "Publication must match the exact funding reservation."}
				}
			}
			preparation.Submission = &recovery
		} else {
			p, err := market.DecodeTradePayload(cmd.Payload)
			if cmd.Action != "prepared" || request.Completion == nil || request.Completion.Command.Action != "complete" ||
				err != nil || p.Operation != c.OperationId || p.Generation != c.Scope.Generation || p.Preparation == nil || !slices.Equal(p.Preparation.Checkpoints, checkpoints) {
				return applicationResult{}, &applicationError{400, "invalid_preparation", "Preparation must match the exact operation and final checkpoints."}
			}
		}
		if request.Completion != nil {
			next := request.Completion.Command
			revision, beforeErr := market.Decimal(cmd.ExpectedRevision)
			after, afterErr := market.Decimal(next.ExpectedRevision)
			if beforeErr != nil || afterErr != nil || after != revision+1 || next.CommandId == cmd.CommandId {
				return applicationResult{}, &applicationError{400, "invalid_completion", "Completion must follow the signed preparation."}
			}
		}
		prepared, errResult := a.applyAuthenticatedTrade(ctx, *signed, tradeAdmission{writer: &preparation})
		if preparation.Submission != nil && (errResult != nil || prepared.Status != 200) {
			prepared, errResult = a.recordFundingRefusal(ctx, *signed, prepared, errResult)
		}
		if errResult != nil || prepared.Status != 200 {
			return prepared, errResult
		}
		var receipt wire.Receipt
		if json.Unmarshal(prepared.Body, &receipt) != nil || receipt.CommandId != cmd.CommandId || prepared.Recovery.Signature == "" {
			return applicationResult{}, internalError(errors.New("invalid trade preparation receipt"))
		}
		receipts.Preparation = &receipt
		receipts.Recovery = &prepared.Recovery.Signature
	}
	// A refused reservation must leave no publish command to resume.
	if publication.Signature != "" {
		archive, failure := a.persistRecovery(ctx, publication)
		if failure != nil {
			return applicationResult{}, failure
		}
		if publishing {
			receipts.CompletionRecovery = &archive.Signature
		} else {
			receipts.Recovery = &archive.Signature
		}
	}
	// Admission may stop with its caller. Only a durably started effect needs
	// to outlive that wait.
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	started := time.Now()
	var sdkTime time.Duration
	ready := func(ctx context.Context) error {
		start := time.Now()
		defer func() { sdkTime += time.Since(start) }()
		return a.Offchain.Ready(ctx)
	}
	var script string
	dispatch := store.TradeDispatch{
		StoredCoordinatorRecovery: recovery,
		PrepareJoint: func(t wire.Trade, signed wire.SignedTradeCommand, grant market.OfflineGrant) (market.Submission, error) {
			packet, err := a.prepareJoint(ctx, c, t, signed, grant, submit)
			if err == nil {
				submit = writerSubmission{SignedArkTx: packet.SignedArkTx, CheckpointTxs: packet.CheckpointTxs}
				signedSubmit = true
			}
			return packet, err
		},
		Completion: request.Completion,
		CheckTrade: func(trade wire.Trade, matchedTakeReturn bool) error {
			var err error
			script, err = checkTradePayout(trade, matchedTakeReturn, c, submit, final.FinalCheckpointTxs, request.Completion)
			return err
		},
	}
	var stalled *time.Timer
	watch := func() { a.watchScript(scriptWatch{operation: c.OperationId, script: script}) }
	defer func() {
		if stalled != nil && stalled.Stop() && receipts.Completion == nil {
			watch()
		}
	}()
	out, err := a.Store.ExecuteWriter(ctx, c, dispatch, ready, func(admission context.Context) (body []byte, err error) {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(admission), 15*time.Second)
		defer cancel()
		start := time.Now()
		defer func() {
			elapsed := time.Since(start)
			sdkTime += elapsed
			if err != nil {
				code := status.Code(err)
				if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
					code = status.FromContextError(err).Code()
				}
				// The provider's own reason names a refused transaction; it carries no
				// secret and is what the saved operation needs to explain the stall.
				reason := status.Convert(err).Message()
				slog.Warn("Ark payment reply missing", "phase", c.Phase, "rpc_code", code.String(), "reason", string([]byte(reason[:min(len(reason), 240)])), "elapsed_ms", elapsed.Milliseconds())
			}
		}()
		// The exact completion is now durable. Fast successful replies need
		// no stream. Watch a slow call while the response is still missing.
		if script != "" && a.Service != nil && a.Service.watches != nil {
			stalled = time.AfterFunc(time.Second, watch)
		}
		if c.Phase == "submit" {
			id, tx, cps, e := a.Offchain.SubmitTx(ctx, submit.SignedArkTx, submit.CheckpointTxs)
			if e != nil {
				return nil, e
			}
			return json.Marshal(struct {
				ArkTxid             string   `json:"arkTxid"`
				FinalArkTx          string   `json:"finalArkTx"`
				SignedCheckpointTxs []string `json:"signedCheckpointTxs"`
			}{id, tx, cps})
		}
		if e := a.Offchain.FinalizeTx(ctx, final.ArkTxid, final.FinalCheckpointTxs); e != nil {
			return nil, e
		}
		return []byte(`{}`), nil
	}, points...)
	if err != nil {
		failure = internalError(err)
		return
	}
	if out.Status == 200 {
		result.Recovery.Signature = out.RecoverySignature
		if request.Preparation != nil && c.Phase == "submit" {
			if err := json.Unmarshal(out.Body, &receipts.Submission); err != nil {
				return applicationResult{}, internalError(err)
			}
		}
		if request.Completion != nil {
			// The writer has persisted its result and released the dispatch locks.
			// A delayed observation cannot change or erase an accepted Ark effect.
			receipts.Completion = a.applyWriterCompletion(ctx, c, request.Completion)
			if receipts.Completion == nil && !out.Replayed {
				// The wallet may have disconnected after the accepted effect.
				wake, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
				err := a.Store.AdvanceWriterObservation(wake, request.Completion.Command, c.OperationId)
				cancel()
				if err != nil {
					slog.Warn("could not advance pending trade observation", "error", err)
				}
			}
		} else if a.Service != nil && (c.Phase == "finalize" || signedSubmit && request.Preparation == nil) {
			// A signed submit may have finalized inline. Wake the exact-output check.
			a.wakePendingObservation(ctx, c.OperationId)
		}
		if request.Preparation != nil || request.Completion != nil {
			out.Body, err = json.Marshal(receipts)
			if err != nil {
				return applicationResult{}, internalError(err)
			}
		}
	}
	if out.Timing != nil {
		result.Timing = out.Timing
		result.TimingReceipt = c.OperationId + ":" + string(c.Phase)
		if out.Replayed {
			result.Replayed = true
		}
	} else if out.Replayed {
		result.UnknownTiming = true
		result.Timing = wire.ServiceTiming{"coordinatorMs": float64(time.Since(started).Microseconds()) / 1000}
	} else {
		result.Timing = wire.ServiceTiming{"sdkMs": float64(sdkTime.Microseconds()) / 1000, "coordinatorMs": float64((time.Since(started) - sdkTime).Microseconds()) / 1000}
	}
	result.Status, result.Body = out.Status, out.Body
	return
}

// A lost response can leave two copies of one signed request in flight.
// Serialize a definitive pre-effect refusal against admission of that same
// reservation. Only this durable decision can release the wallet's inputs.
func (a *API) recordFundingRefusal(ctx context.Context, signed wire.SignedTradeCommand, result applicationResult, failure *applicationError) (applicationResult, *applicationError) {
	var refusal wire.Failure
	if failure != nil && failure.Status == 409 {
		refusal = wire.Failure{Code: failure.Code, Message: failure.Message}
	} else if failure != nil || result.Status != 409 || json.Unmarshal(result.Body, &refusal) != nil {
		return result, failure
	}
	switch refusal.Code {
	case "draft_expired", "standing_admission", "revision_changed":
		saved, err := a.Store.RefuseTradeInputs(ctx, signed.Command, refusal)
		if err != nil {
			return applicationResult{}, internalError(err)
		}
		return a.savedTradeResult(ctx, signed, saved)
	}
	return result, failure
}

// Recheck the signed phase against the participant view read under the dispatch locks.
func checkTradePayout(trade wire.Trade, matchedTakeReturn bool, c wire.WriterCommand, submit writerSubmission, finalCheckpoints []string, completion *wire.SignedTradeCommand) (string, error) {
	d, err := market.ReadDetails(trade)
	if err != nil || d.Generation != c.Scope.Generation {
		return "", errors.New("payout generation changed")
	}
	// The monitor may have finished this exact spend while the writer was
	// waiting on its input lock. Recover via observation, never dispatch again.
	if d.MakerBondPaired && c.Scope.Actor == trade.Maker && slices.ContainsFunc(d.Locks, func(l market.Lock) bool {
		return l.Role == "maker_bond" && l.Txid == c.OperationId && l.Vout == 0
	}) {
		return "", store.ErrObservedPairing
	}
	if d.EarlyCancellation != nil && d.EarlyCancellation.Returns[c.Scope.Actor].Automatic {
		return "", errors.New("the coordinator is executing the signed return")
	}
	if err := checkWriterCompletion(trade, d, c, completion, finalCheckpoints); err != nil {
		return "", err
	}
	if matchedTakeReturn {
		if d.Outcome != "early_refund" || d.EarlyCancellation == nil ||
			trade.Taker == nil || c.Scope.Actor != *trade.Taker {
			return "", errors.New("the exact take return has no coordinator authorization")
		}
		leg := d.EarlyCancellation.Returns[c.Scope.Actor]
		tx, err := market.ParsePSBT(leg.Payout.SignedArkTx)
		if err != nil || tx.UnsignedTx.TxID() != c.OperationId {
			return "", errors.New("the exact take return differs from the committed cancellation")
		}
		if c.Phase == "submit" {
			// The returning taker adds their signature after the coordinator commits this leg.
			signed, err := market.ParsePSBT(submit.SignedArkTx)
			if err != nil || market.VerifyPreparedTransaction(signed, tx, d.EscrowSigner()) != nil ||
				!sameCheckpointTransactions(submit.CheckpointTxs, leg.Payout.CheckpointTxs) {
				return "", errors.New("the signed take return differs from the committed cancellation")
			}
		}
	}

	if c.Phase == "submit" && !matchesTradeSpend(trade, d, c, &submit) {
		return "", errors.New("the submission differs from the authorized trade transaction")
	}
	if completion != nil && completion.Command.Action == "publish" {
		return d.Funding[trade.Maker].Locks[0].Script, nil
	}
	if c.Phase == "submit" {
		return "", nil
	}
	if d.Outcome == "early_refund" {
		d, err = market.EarlyReturnPlan(trade, d, c.Scope.Actor)
		if err != nil {
			return "", err
		}
	}
	if d.Released != nil && d.Outcome != "withdrawal" {
		tx, err := market.ParsePSBT(d.Released.SignedArkTx)
		if err != nil || tx.UnsignedTx.TxHash().String() != c.OperationId || market.Role(trade, c.Scope.Actor) != market.Executor(d) || d.Preparation == nil || !slices.Equal(finalCheckpoints, d.Preparation.Checkpoints) {
			return "", errors.New("exact payout preparation must be committed before finalization")
		}
	}
	// Payouts consume escrow. Never subscribe to a payout destination.
	if completion != nil && len(d.Locks) > 0 {
		return d.Locks[0].Script, nil
	}
	return "", nil
}

func matchesTradeSpend(trade wire.Trade, d market.TradeDetails, c wire.WriterCommand, submit *writerSubmission) bool {
	// Reject new wallet submissions before reserving a writer. The scope
	// check can still admit an exact earlier submission for receipt replay.
	if d.Outcome == "pairing" {
		return false
	}
	if trade.State != "releasing" {
		return true
	}
	if c.Scope == nil || d.Released == nil || market.Role(trade, c.Scope.Actor) != "seller" {
		return false
	}
	tx, err := market.ParsePSBT(d.Released.SignedArkTx)
	return err == nil && tx.UnsignedTx.TxID() == c.OperationId &&
		(submit == nil || sameCheckpointTransactions(submit.CheckpointTxs, d.Released.CheckpointTxs))
}

// Submit omits the retained participant checkpoint signatures. Compare the
// transaction identities and leave the checkpoint signatures for finalization.
func sameCheckpointTransactions(sent, retained []string) bool {
	if len(sent) != len(retained) {
		return false
	}
	for i, encoded := range sent {
		actual, err := market.ParsePSBT(encoded)
		original, savedErr := market.ParsePSBT(retained[i])
		if err != nil || savedErr != nil || actual.UnsignedTx.TxHash() != original.UnsignedTx.TxHash() {
			return false
		}
	}
	return true
}
