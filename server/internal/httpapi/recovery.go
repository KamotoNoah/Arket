package httpapi

import (
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"context"
	"slices"
)

func tradeRecoveryRequired(action wire.TradeCommandAction) bool {
	return slices.Contains(market.RecoveryActions, string(action))
}

// recoveryInput binds the exact account ciphertext to the verified command.
type recoveryInput struct {
	Record                                             *wire.CoordinatorRecovery
	Actor, Trade, Generation, Operation, Phase, Digest string
}

type applicationError struct {
	Status        int
	Code, Message string
}

func (e *applicationError) Error() string { return e.Message }

// A storage receipt is evidence for these bytes only, even if the following
// trade transition is refused. Transport wrappers must retain it on errors.
func (a *API) saveRecovery(ctx context.Context, in recoveryInput) (wire.StoredCoordinatorRecovery, *applicationError) {
	recovery := in.Record
	if recovery == nil || a.TradeAuthority == nil ||
		market.ValidateRecovery(*recovery, a.TradeAuthority.PublicKey) != nil ||
		recovery.Actor != in.Actor || recovery.TradeId != in.Trade || recovery.Generation != in.Generation ||
		recovery.OperationId != in.Operation || recovery.Phase != in.Phase || recovery.RequestDigest != in.Digest {
		return wire.StoredCoordinatorRecovery{}, &applicationError{400, "recovery_invalid", "The exact encrypted recovery record and its trade authorization are required."}
	}
	receipt, err := a.TradeAuthority.RecoveryReceipt(ctx, *recovery)
	if err == nil {
		receipt, err = a.Store.SaveCoordinatorRecovery(ctx, receipt)
	}
	if err != nil {
		return wire.StoredCoordinatorRecovery{}, &applicationError{409, "recovery_not_saved", "The exact recovery record could not be committed. No new effect was started."}
	}
	return receipt, nil
}

func (a *API) writerScopeCall(ctx context.Context, signed wire.SignedWriterCommand) *applicationError {
	c := signed.Command
	if c.Scope == nil {
		return nil
	}
	if signed.ActorSignature == nil || !market.Verify(c.Scope.Actor, *signed.ActorSignature, market.WriterBytes(c)) {
		return &applicationError{403, "trade_authority", "The trade participant must authorize this exact device command."}
	}
	trade, err := a.Store.PublicTrade(ctx, c.Scope.TradeId)
	if err != nil {
		return &applicationError{404, "trade_missing", "The original trade is unavailable."}
	}
	details, err := market.ReadDetails(trade)
	if err != nil || details.Generation != c.Scope.Generation {
		return &applicationError{403, "trade_authority", "This authority does not belong to the current trade generation."}
	}
	if market.Role(trade, c.Scope.Actor) == "" {
		grant, err := a.Store.TakeWriterGrant(ctx, c)
		if err != nil {
			return internalError(err)
		}
		if grant == nil {
			return &applicationError{403, "trade_authority", "This writer requires an exact admitted take."}
		}
	}
	return nil
}
