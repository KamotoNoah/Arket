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
	valid := hex.EncodeToString(hash[:]) == c.Digest
	if c.Phase == "submit" {
		valid = valid && json.Unmarshal([]byte(request.Payload), &submit) == nil
		canonical, _ = json.Marshal(submit)
		tx, err := psbt.NewFromRawBytes(strings.NewReader(submit.SignedArkTx), true)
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
		for _, input := range packet.UnsignedTx.TxIn {
			points = append(points, input.PreviousOutPoint.String())
		}
	}
	valid = valid && len(points) <= 100
	if !valid {
		failure = &applicationError{400, "invalid_financial_payload", "The payload must match the exact signed phase, transaction and digest."}
		return
	}
	if failure = a.authorizeWriterCompletion(c, request.Completion); failure != nil {
		return
	}
	if failure = a.writerScopeCall(ctx, c, &submit); failure != nil {
		return
	}
	if a.TradeAuthority == nil || request.Recovery.Account != c.Key ||
		market.ValidateRecovery(request.Recovery, a.TradeAuthority.PublicKey) != nil ||
		request.Recovery.Actor != c.Scope.Actor || request.Recovery.TradeId != c.Scope.TradeId || request.Recovery.Generation != c.Scope.Generation ||
		request.Recovery.OperationId != c.OperationId || request.Recovery.Phase != string(c.Phase) || request.Recovery.RequestDigest != c.Digest {
		failure = &applicationError{400, "recovery_invalid", "Current trade execution requires its exact encrypted recovery and scoped authority."}
		return
	}
	recovery, err := a.TradeAuthority.RecoveryReceipt(ctx, request.Recovery)
	if err != nil {
		failure = internalError(err)
		return
	}
	if a.Offchain == nil {
		failure = &applicationError{409, "spending_disabled", "Financial transport is disabled."}
		return
	}
	var receipts wire.FinalizationReceipts
	if signed := request.Preparation; signed != nil {
		cmd := signed.Command
		if c.Phase != "finalize" || request.Completion == nil || cmd.Action != "prepared" || cmd.Actor != c.Scope.Actor || cmd.TradeId != c.Scope.TradeId ||
			signed.Recovery == nil || signed.Recovery.Account != c.Key || signed.TakeObservation != nil {
			return applicationResult{}, &applicationError{400, "invalid_preparation", "Preparation must bind the exact writer and payout."}
		}
		if _, ok := a.tradeAuthorization(authSession{Actors: []string{c.Scope.Actor}}, *signed); !ok {
			return applicationResult{}, &applicationError{403, "trade_signature", "Invalid payout preparation signature."}
		}
		p, err := market.DecodeTradePayload(cmd.Payload)
		if err != nil || p.Operation != c.OperationId || p.Generation != c.Scope.Generation || p.Preparation == nil || !slices.Equal(p.Preparation.Checkpoints, checkpoints) {
			return applicationResult{}, &applicationError{400, "invalid_preparation", "Preparation must match the exact operation and final checkpoints."}
		}
		next := request.Completion.Command
		revision, _ := market.Decimal(cmd.ExpectedRevision)
		after, _ := market.Decimal(next.ExpectedRevision)
		if after != revision+1 || next.CommandId == cmd.CommandId {
			return applicationResult{}, &applicationError{400, "invalid_completion", "Completion must follow the signed preparation."}
		}
		prepared, errResult := a.applyAuthenticatedTrade(ctx, *signed, tradeAdmission{writer: &c})
		if errResult != nil || prepared.Status != 200 {
			return prepared, errResult
		}
		var receipt wire.Receipt
		if json.Unmarshal(prepared.Body, &receipt) != nil || receipt.CommandId != cmd.CommandId || prepared.Recovery.Signature == "" {
			return applicationResult{}, internalError(errors.New("invalid payout preparation receipt"))
		}
		receipts.Preparation = &receipt
		receipts.Recovery = &prepared.Recovery.Signature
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
	dispatch := store.TradeDispatch{
		StoredCoordinatorRecovery: recovery,
		Completion:                request.Completion,
		CheckTrade: func(trade wire.Trade, matchedTakeReturn bool) error {
			return checkTradePayout(trade, matchedTakeReturn, c, submit, final.FinalCheckpointTxs, request.Completion)
		},
	}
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
		if request.Completion != nil {
			// The writer has persisted its result and released the dispatch locks.
			// A delayed observation cannot change or erase an accepted Ark effect.
			receipts.Completion = a.applyWriterCompletion(ctx, c, request.Completion)
			out.Body, err = json.Marshal(receipts)
			if err != nil {
				return applicationResult{}, internalError(err)
			}
		} else if c.Phase == "finalize" && a.Service != nil {
			// The durable retry survives a lost finalize reply or a missed wake.
			tag, e := a.Store.Pool.Exec(ctx, `UPDATE arket_v1.pending_observations SET due=now() WHERE operation=$1`, c.OperationId)
			if e == nil && tag.RowsAffected() > 0 {
				select {
				case a.Service.observationWake <- struct{}{}:
				default:
				}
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

// Recheck the signed phase against the participant view read under the dispatch locks.
func checkTradePayout(trade wire.Trade, matchedTakeReturn bool, c wire.WriterCommand, submit writerSubmission, finalCheckpoints []string, completion *wire.SignedTradeCommand) error {
	d, err := market.ReadDetails(trade)
	if err != nil || d.Generation != c.Scope.Generation {
		return errors.New("payout generation changed")
	}
	// The monitor may have finished this exact spend while the writer was
	// waiting on its input lock. Recover via observation, never dispatch again.
	if d.MakerBondPaired && c.Scope.Actor == trade.Maker && slices.ContainsFunc(d.Locks, func(l market.Lock) bool {
		return l.Role == "maker_bond" && l.Txid == c.OperationId && l.Vout == 0
	}) {
		return store.ErrObservedPairing
	}
	if err := checkWriterCompletion(trade, d, c, completion, finalCheckpoints); err != nil {
		return err
	}
	if matchedTakeReturn {
		if d.Outcome != "early_refund" || d.EarlyCancellation == nil ||
			trade.Taker == nil || c.Scope.Actor != *trade.Taker {
			return errors.New("the exact take return has no coordinator authorization")
		}
		leg := d.EarlyCancellation.Returns[c.Scope.Actor]
		tx, err := market.ParsePSBT(leg.Payout.SignedArkTx)
		if err != nil || tx.UnsignedTx.TxID() != c.OperationId {
			return errors.New("the exact take return differs from the committed cancellation")
		}
		if c.Phase == "submit" {
			// The returning taker adds their signature after the coordinator commits this leg.
			signed, err := market.ParsePSBT(submit.SignedArkTx)
			if err != nil || market.VerifyPreparedTransaction(signed, tx, d.EscrowSigner()) != nil ||
				!sameCheckpointTransactions(submit.CheckpointTxs, leg.Payout.CheckpointTxs) {
				return errors.New("the signed take return differs from the committed cancellation")
			}
		}
	}

	if c.Phase == "submit" {
		if !matchesTradeSpend(trade, d, c, &submit) {
			return errors.New("the submission differs from the authorized trade transaction")
		}
		return nil
	}
	if d.Outcome == "pairing" {
		if !matchesTradeSpend(trade, d, c, nil) || market.VerifyFinalCheckpoints(finalCheckpoints, d.Released.CheckpointTxs) != nil {
			return errors.New("pairing finalization requires the approved checkpoints")
		}
		return nil
	}
	if d.Outcome == "early_refund" {
		d, err = market.EarlyReturnPlan(trade, d, c.Scope.Actor)
		if err != nil {
			return err
		}
	}
	if d.Released != nil && d.Outcome != "withdrawal" {
		tx, err := market.ParsePSBT(d.Released.SignedArkTx)
		if err != nil || tx.UnsignedTx.TxHash().String() != c.OperationId || market.Role(trade, c.Scope.Actor) != market.Executor(d) || d.Preparation == nil || !slices.Equal(finalCheckpoints, d.Preparation.Checkpoints) {
			return errors.New("exact payout preparation must be committed before finalization")
		}
	}
	return nil
}

func matchesTradeSpend(trade wire.Trade, d market.TradeDetails, c wire.WriterCommand, submit *writerSubmission) bool {
	if trade.State != "releasing" && d.Outcome != "pairing" {
		return true
	}
	if c.Scope == nil || d.Released == nil {
		return false
	}
	if d.Outcome == "pairing" {
		if trade.State != "matched" || c.Scope.Actor != trade.Maker || submit != nil && submit.SignedArkTx != d.Released.SignedArkTx {
			return false
		}
	} else if market.Role(trade, c.Scope.Actor) != "seller" {
		return false
	}
	tx, err := market.ParsePSBT(d.Released.SignedArkTx)
	// Pairing finalization checks its signed checkpoints separately.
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
