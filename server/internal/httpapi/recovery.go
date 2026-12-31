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

// A storage receipt is evidence for these bytes only, even if the following
// trade transition is refused. Transport wrappers must retain it on errors.
func (a *API) saveRecovery(ctx context.Context, in recoveryInput) (wire.StoredCoordinatorRecovery, *applicationError) {
	receipt, failure := a.prepareRecovery(ctx, in)
	if failure != nil {
		return wire.StoredCoordinatorRecovery{}, failure
	}
	return a.persistRecovery(ctx, receipt)
}

// A writer can validate a whole bundle before admitting its first command.
// Never expose a recovery signature until its record has been committed.
func (a *API) prepareRecovery(ctx context.Context, in recoveryInput) (wire.StoredCoordinatorRecovery, *applicationError) {
	recovery := in.Record
	if recovery == nil || a.TradeAuthority == nil ||
		market.ValidateRecovery(*recovery, a.TradeAuthority.PublicKey) != nil ||
		recovery.Actor != in.Actor || recovery.TradeId != in.Trade || recovery.Generation != in.Generation ||
		recovery.OperationId != in.Operation || recovery.Phase != in.Phase || recovery.RequestDigest != in.Digest {
		return wire.StoredCoordinatorRecovery{}, &applicationError{400, "recovery_invalid", "The exact encrypted recovery record and its trade authorization are required."}
	}
	receipt, err := a.TradeAuthority.RecoveryReceipt(ctx, *recovery)
	if err != nil {
		return wire.StoredCoordinatorRecovery{}, internalError(err)
	}
	return receipt, nil
}

func (a *API) persistRecovery(ctx context.Context, receipt wire.StoredCoordinatorRecovery) (wire.StoredCoordinatorRecovery, *applicationError) {
	receipt, err := a.Store.SaveCoordinatorRecovery(ctx, receipt)
	if err != nil {
		return wire.StoredCoordinatorRecovery{}, &applicationError{409, "recovery_not_saved", "The exact recovery record could not be committed. No new effect was started."}
	}
	return receipt, nil
}
