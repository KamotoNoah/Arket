package httpapi

import (
	"arket/server/internal/ark"
	"arket/server/internal/market"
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
	if market.ValidateWriter(c) != nil || c.Action != "dispatch" && c.Action != "receipt" {
		failure = &applicationError{400, "invalid_writer", "Execution requires an exact dispatch command."}
		return
	}
	bytesToSign := market.WriterBytes(c)
	if !market.Verify(c.Key, request.Authorization.CoordinationSignature, bytesToSign) || !market.Verify(c.Device, request.Authorization.DeviceSignature, bytesToSign) {
		failure = &applicationError{403, "invalid_writer_signature", "Both wallet coordination and current device signatures are required."}
		return
	}
	hash := sha256.Sum256([]byte(request.Payload))
	var points []string
	// Retained results are read-only, independent of any retired transport.
	if c.Action == "receipt" && c.Scope == nil {
		if hex.EncodeToString(hash[:]) != c.Digest {
			failure = &applicationError{400, "invalid_financial_payload", "The saved request digest differs."}
			return
		}
		ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		out, err := a.Store.ExecuteWriter(ctx, c, nil, nil, nil, nil)
		if err != nil {
			failure = internalError(err)
			return
		}
		if out.Timing != nil {
			result.Timing = out.Timing
			result.TimingReceipt = c.OperationId + ":" + string(c.Phase)
			result.Replayed = true
		}
		result.Status, result.Body = out.Status, out.Body
		return
	}
	if strings.HasPrefix(request.Payload, `{"kind":"boarding-`) {
		failure = &applicationError{400, "unsupported_saved_operation", "Saved boarding work is read-only. SDK maintenance owns new operations; retained inputs stay reserved."}
		return
	}
	if c.Phase != "submit" && c.Phase != "finalize" {
		failure = &applicationError{400, "invalid_financial_payload", "Unknown financial phase."}
		return
	}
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
	if failure = a.writerScopeCall(ctx, request.Authorization, &submit); failure != nil {
		return
	}
	if c.Scope == nil || a.TradeAuthority == nil || request.Recovery == nil || request.Recovery.Account != c.Key ||
		market.ValidateRecovery(*request.Recovery, a.TradeAuthority.PublicKey) != nil ||
		request.Recovery.Actor != c.Scope.Actor || request.Recovery.TradeId != c.Scope.TradeId || request.Recovery.Generation != c.Scope.Generation ||
		request.Recovery.OperationId != c.OperationId || request.Recovery.Phase != string(c.Phase) || request.Recovery.RequestDigest != c.Digest {
		failure = &applicationError{400, "recovery_invalid", "Current trade execution requires its exact encrypted recovery and scoped authority."}
		return
	}
	recovery, err := a.TradeAuthority.RecoveryReceipt(ctx, *request.Recovery)
	if err != nil {
		failure = internalError(err)
		return
	}
	if c.Action != "receipt" && a.Offchain == nil {
		failure = &applicationError{409, "spending_disabled", "Financial transport is disabled."}
		return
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
		grant, err := a.Store.TakeWriterGrant(ctx, c)
		if err != nil {
			return err
		}
		matchedTakeReturn := false
		if grant != nil {
			if c.OperationId == grant.Return {
				var authorized bool
				if err := a.Store.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=$1 AND command_id=$2 AND status=200)`,
					a.TradeAuthority.PublicKey, "take-return:"+grant.Funding).Scan(&authorized); err != nil {
					return err
				}
				// The winner's full cancellation return can have the same transaction
				// ID as its original losing-take return. Only the locked market
				// early return authorizes that operation after a winning match.
				matchedTakeReturn = !authorized
			}
			if !matchedTakeReturn {
				return a.Offchain.Ready(ctx)
			}
		}
		if c.Phase == "finalize" || c.Phase == "submit" {
			trade, err := a.Store.Trade(ctx, []string{c.Scope.Actor}, c.Scope.TradeId, false)
			if err != nil {
				return err
			}
			d, err := market.ReadDetails(trade)
			if err != nil || d.Generation != c.Scope.Generation {
				return errors.New("payout generation changed")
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
				// Recheck the latest trade while holding the dispatch locks.
				if !matchesTradeSpend(trade, d, c, &submit) {
					return errors.New("the submission differs from the authorized trade transaction")
				}
				return a.Offchain.Ready(ctx)
			}
			if d.Outcome == "pairing" {
				if !matchesTradeSpend(trade, d, c, nil) || market.VerifyFinalCheckpoints(final.FinalCheckpointTxs, d.Released.CheckpointTxs) != nil {
					return errors.New("pairing finalization requires the approved checkpoints")
				}
				return a.Offchain.Ready(ctx)
			}
			if d.Outcome == "early_refund" {
				d, err = market.EarlyReturnPlan(trade, d, c.Scope.Actor)
				if err != nil {
					return err
				}
			}
			if d.Released != nil && d.Outcome != "withdrawal" {
				tx, err := market.ParsePSBT(d.Released.SignedArkTx)
				if err != nil || tx.UnsignedTx.TxHash().String() != c.OperationId || market.Role(trade, c.Scope.Actor) != market.Executor(d) || d.Preparation == nil || !slices.Equal(final.FinalCheckpointTxs, d.Preparation.Checkpoints) {
					return errors.New("exact payout preparation must be committed before finalization")
				}
			}
		}
		return a.Offchain.Ready(ctx)
	}
	out, err := a.Store.ExecuteWriter(ctx, c, &recovery, []byte(request.Payload), ready, func(admission context.Context) (body []byte, err error) {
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
		if c.Scope != nil && c.Action == "dispatch" && c.Phase == "finalize" && a.Service != nil {
			// The durable retry survives a lost finalize reply or a missed wake.
			tag, e := a.Store.Pool.Exec(ctx, `UPDATE arket_v1.pending_takes SET due=now() WHERE operation=$1`, c.OperationId)
			if e == nil && tag.RowsAffected() > 0 {
				select {
				case a.Service.takeWake <- struct{}{}:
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
	// Only the execution endpoint carries checkpoints. A writer command
	// without a payload can bind the signer and operation but starts no effect.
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
