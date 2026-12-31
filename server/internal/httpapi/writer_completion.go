package httpapi

import (
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"
)

func completionPayload(generation, operation string) string {
	return `{"generation":"` + generation + `","operation":"` + operation + `"}`
}

// A maker authorizes only one output of this writer's exact transaction.
// The trade transition checks the contract, amount and standing window.
func depositCommand(c wire.WriterCommand, signed *wire.SignedTradeCommand) (market.TradePayload, bool) {
	cmd := signed.Command
	p, err := market.DecodeTradePayload(cmd.Payload)
	return p, err == nil && c.Scope != nil && cmd.Actor == c.Scope.Actor && cmd.TradeId == c.Scope.TradeId &&
		signed.TakeObservation == nil && signed.Recovery != nil && signed.Recovery.Account == c.Key &&
		p.Generation == c.Scope.Generation && p.Operation == c.OperationId && p.Standing != nil &&
		len(p.Locks) == 1 && p.Locks[0].Role == "maker_bond" && p.Locks[0].Txid == c.OperationId
}

// The authenticated writer binds the device to this actor and operation.
// A separate trade signature is required to record the observed result.
func (a *API) authorizeWriterCompletion(c wire.WriterCommand, signed *wire.SignedTradeCommand) *applicationError {
	if signed == nil {
		return nil
	}
	cmd := signed.Command
	valid := c.Action == "dispatch" && c.Scope != nil &&
		(c.Phase == "finalize" || c.Phase == "submit" && cmd.Action == "publish") &&
		signed.TakeObservation == nil && cmd.Actor == c.Scope.Actor && cmd.TradeId == c.Scope.TradeId
	if valid && cmd.Action == "publish" {
		p, ok := depositCommand(c, signed)
		valid = ok
		// A bundled reservation authenticates the identical standing proof.
		if ok && c.Phase == "finalize" {
			_, refusal := a.privateStanding(cmd, p.Standing)
			valid = refusal == ""
		}
	} else if valid {
		valid = cmd.Action == "complete" && signed.Recovery == nil &&
			cmd.Payload == completionPayload(c.Scope.Generation, c.OperationId)
	}
	if !valid {
		return &applicationError{400, "invalid_completion", "Completion must authorize this exact trade finalization."}
	}
	if _, ok := a.tradeAuthorization(authSession{Actors: []string{c.Scope.Actor}}, *signed); !ok {
		return &applicationError{403, "trade_signature", "Invalid trade completion signature."}
	}
	return nil
}

// Recheck the executor and current intent at dispatch and again at observation.
// The payout path checks the actual transaction and its signed checkpoints.
func canCompleteFinalization(trade wire.Trade, d market.TradeDetails, cmd wire.TradeCommand) bool {
	if cmd.TradeId != trade.Id || cmd.ExpectedRevision != trade.Revision || d.Bitcoin != nil {
		return false
	}
	if d.Outcome == "early_refund" {
		if trade.State != "refunding" || d.EarlyCancellation == nil {
			return false
		}
		leg, ok := d.EarlyCancellation.Returns[cmd.Actor]
		return ok && !leg.Automatic && !leg.Batch && leg.Observed == "" && leg.Preparation != nil
	}
	if d.Released == nil {
		return false
	}
	switch d.Outcome {
	case "pairing":
		// An already armed observation can still acknowledge the exact
		// output. It never grants permission for a new Ark effect.
		return trade.State == "matched" && !d.MakerBondPaired && d.PairingConsent != nil && cmd.Actor == trade.Maker
	case "withdrawal":
		return trade.State == "withdrawing" && d.ReleaseConsent != nil && cmd.Actor == trade.Maker
	}
	if d.Preparation == nil || market.Role(trade, cmd.Actor) != market.Executor(d) {
		return false
	}
	return trade.State == "releasing" && d.Outcome == "" && d.ReleaseConsent != nil ||
		trade.State == "refunding" && d.Outcome == "refund" && d.RefundConsent != nil ||
		trade.State == "adjudicating" && d.Outcome == "dispute" && market.RulingConsent(trade, d, d.Executor) && !market.RulingUsesBitcoin(trade, d)
}

func checkWriterCompletion(trade wire.Trade, d market.TradeDetails, c wire.WriterCommand, signed *wire.SignedTradeCommand, finalCheckpoints []string) error {
	// Recheck under the dispatch locks, including a finalize without a
	// completion command. Only the coordinator can execute a pairing.
	if d.Outcome == "pairing" {
		return errors.New("the coordinator executes the approved deposit pairing")
	}
	if signed != nil && signed.Command.Action == "publish" {
		p, ok := depositCommand(c, signed)
		reserved := d.Funding[trade.Maker]
		if !ok || trade.State != "draft" || trade.Maker != c.Scope.Actor || trade.Id != c.Scope.TradeId ||
			d.Generation != p.Generation || trade.Revision != signed.Command.ExpectedRevision ||
			reserved.Operation != c.OperationId || !slices.Equal(reserved.Locks, p.Locks) {
			return errors.New("publication differs from the reserved deposit")
		}
		return nil
	}
	if signed != nil && !canCompleteFinalization(trade, d, signed.Command) {
		return errors.New("trade is not ready for this completion")
	}
	// Withdrawals do not use a prepared command. Bind the exact checkpoint
	// set even when the wallet will submit completion separately.
	if c.Phase == "finalize" && d.Outcome == "withdrawal" {
		if _, _, err := market.ArkPayoutCompletion(trade, d, wire.TradeCommand{Actor: c.Scope.Actor}, c.OperationId); err != nil ||
			market.VerifyFinalCheckpoints(finalCheckpoints, d.Released.CheckpointTxs) != nil {
			return errors.New("withdrawal finalization requires the approved checkpoints")
		}
	}
	return nil
}

// Give connected wallets an immediate receipt. A missed observation leaves
// the same signed command pending for the worker and ordinary wallet retries.
func (a *API) applyWriterCompletion(ctx context.Context, c wire.WriterCommand, signed *wire.SignedTradeCommand) *wire.Receipt {
	if signed == nil {
		return nil
	}
	attempt, cancel := context.WithTimeout(context.WithoutCancel(ctx), 6*time.Second)
	defer cancel()
	out, failure := a.applyAuthenticatedTrade(attempt, *signed, tradeAdmission{observeOperation: c.OperationId})
	if failure != nil || out.Status != 200 {
		return nil
	}
	var receipt wire.Receipt
	if json.Unmarshal(out.Body, &receipt) != nil || receipt.CommandId != signed.Command.CommandId {
		return nil
	}
	return &receipt
}
