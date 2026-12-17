package httpapi

import (
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"context"
	"encoding/json"
)

// Validate the domain before checking every required signature over the same bytes.
func authenticateWriter(signed wire.SignedWriterCommand) *applicationError {
	c := signed.Command
	if err := market.ValidateWriter(c); err != nil {
		return &applicationError{400, "invalid_writer", err.Error()}
	}
	message := market.WriterBytes(c)
	if !market.Verify(c.Key, signed.CoordinationSignature, message) || !market.Verify(c.Device, signed.DeviceSignature, message) {
		return &applicationError{403, "invalid_writer_signature", "The coordination key and claimed device must sign these exact writer bytes."}
	}
	if c.Scope != nil && (signed.ActorSignature == nil || !market.Verify(c.Scope.Actor, *signed.ActorSignature, message)) {
		return &applicationError{403, "trade_authority", "The trade participant must authorize this exact device command."}
	}
	return nil
}

func (a *API) writerCall(ctx context.Context, signed wire.SignedWriterCommand) (result applicationResult, failure *applicationError) {
	c := signed.Command
	if c.Action == "dispatch" {
		failure = &applicationError{400, "invalid_writer", "Dispatch requires execute with the signed payload and recovery record."}
		return
	}
	if failure = authenticateWriter(signed); failure != nil {
		return
	}
	if failure = a.writerScopeCall(ctx, c, nil); failure != nil {
		return
	}
	if c.Action == "archive" {
		archive, err := a.Store.CoordinatorArchive(ctx, c.Key, c.OperationId)
		if err != nil {
			failure = internalError(err)
			return
		}
		if a.TradeAuthority == nil {
			failure = &applicationError{503, "recovery_unavailable", "Original recovery authority is unavailable."}
			return
		}
		archive.Authority = a.TradeAuthority.PublicKey
		result.Status = 200
		result.Body, _ = json.Marshal(archive)
		return
	}
	if c.Action == "reconcile" {
		if a.Ark == nil {
			failure = &applicationError{409, "writer_unobserved", "Exact Ark completion evidence is required."}
			return
		}
		if saved, found, err := a.Store.WriterResult(ctx, c); err != nil {
			failure = internalError(err)
			return
		} else if found {
			result.Status, result.Body = saved.Status, saved.Body
			return
		}
		complete, err := a.Ark.Completed(ctx, c.OperationId)
		if err != nil || !complete {
			failure = &applicationError{409, "writer_unobserved", "Ark completion is not independently observed. The operation remains fenced."}
			return
		}
	}
	out, err := a.Store.Writer(ctx, c)
	if err != nil {
		failure = internalError(err)
		return
	}
	result.Status, result.Body = out.Status, out.Body
	return
}

func (a *API) writerScopeCall(ctx context.Context, c wire.WriterCommand, submit *writerSubmission) *applicationError {
	if c.Scope == nil {
		return nil
	}
	trade, err := a.Store.PublicTrade(ctx, c.Scope.TradeId)
	if err != nil {
		return &applicationError{404, "trade_missing", "The original trade is unavailable."}
	}
	details, err := market.ReadDetails(trade)
	if err != nil {
		return &applicationError{403, "trade_authority", "This authority does not belong to the current trade generation."}
	}
	previous := details.Generation != c.Scope.Generation
	if previous || market.Role(trade, c.Scope.Actor) == "" {
		grant, err := a.Store.TakeWriterGrant(ctx, c)
		if err != nil {
			return internalError(err)
		}
		if grant == nil {
			return &applicationError{403, "trade_authority", "This writer requires an exact admitted take."}
		}
		// The original generation's grant still owns reconciliation and
		// the authorized return. It cannot start funding a renewed offer.
		if previous && c.OperationId == grant.Funding && c.Phase == "submit" && c.Action == "dispatch" {
			return &applicationError{403, "trade_authority", "The original offer can no longer accept funding."}
		}
	} else if c.Action == "dispatch" && c.Phase == "submit" && !matchesTradeSpend(trade, details, c, submit) {
		// Reject an unrelated new submit before it can reserve this writer.
		// An earlier phase may still need its saved reply after release.
		saved, err := a.Store.HasWriterSubmission(ctx, c)
		if err != nil {
			return internalError(err)
		}
		if !saved {
			return &applicationError{409, "trade_state", "Submit the approved transaction from its signing wallet."}
		}
	}
	return nil
}
