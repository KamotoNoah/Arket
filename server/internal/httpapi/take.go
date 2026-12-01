package httpapi

import (
	"context"
	"errors"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
)

func (a *API) directTakeCall(ctx context.Context, session authSession, request wire.TakeRequest) (any, *applicationError) {
	if a.TradeAuthority == nil || a.Ark == nil {
		return nil, &applicationError{409, "direct_funding_unavailable", "Direct escrow funding is unavailable."}
	}
	signed := request.Signed
	c := signed.Command
	if _, ok := a.tradeAuthorization(session, signed); !ok {
		return nil, &applicationError{403, "trade_signature", "Financial trade command is invalid for this persona."}
	}
	if market.RetiredTradeCommand(c) {
		return nil, &applicationError{409, "trade_rail_retired", "Marketplace trades use spendable Ark from Wallet."}
	}
	current, err := a.Store.PublicTrade(ctx, c.TradeId)
	if err != nil {
		return nil, &applicationError{404, "trade_missing", "The original trade is unavailable."}
	}
	if market.RetiredTradeHeld(current) {
		return nil, &applicationError{409, "trade_rail_retired", "This saved trade is read-only. Its exact records are retained."}
	}
	if c.Action != "match" {
		return nil, &applicationError{403, "trade_signature", "This phase requires the taker's exact command."}
	}
	candidate, d, payload, err := a.TradeAuthority.ValidateTakeReturn(current, signed)
	if err != nil {
		return nil, &applicationError{409, "take_invalid", "The signed contribution or payer return differs."}
	}
	recovery := signed.Recovery
	if recovery == nil || market.ValidateRecovery(*recovery, d.Arbiter) != nil ||
		recovery.Actor != c.Actor || recovery.TradeId != c.TradeId || recovery.Generation != d.Generation ||
		recovery.OperationId != c.CommandId || recovery.Phase != string(c.Action) || recovery.RequestDigest != market.TradeDigest(c) ||
		payload.Take.AccountBinding != market.TakeAccountBinding(recovery.Account, c.TradeId, d.Generation) {
		return nil, &applicationError{400, "recovery_invalid", "The exact encrypted take recovery is missing."}
	}
	switch request.Phase {
	case "prepare":
		window, refusal := a.privateStanding(c, payload.Standing)
		if window != nil {
			window.WriterKey = market.TradeWriterKey(recovery.Account, c.TradeId, d.Generation)
		}
		if refusal != "" {
			return nil, &applicationError{409, "take_admission", refusal}
		}
		receipt, err := a.TradeAuthority.RecoveryReceipt(ctx, *recovery)
		if err != nil {
			return nil, internalError(err)
		}
		returnTx, err := market.ParsePSBT(payload.Payout.SignedArkTx)
		if err != nil {
			return nil, internalError(err)
		}
		receipt, err = a.Store.PrepareTake(ctx, c, *payload.Rate, payload.Standing, receipt, window,
			store.TakeWriterGrant{Actor: c.Actor, Funding: payload.Operation, Return: returnTx.UnsignedTx.TxID()})
		if errors.Is(err, store.ErrTakeAdmission) {
			return nil, &applicationError{409, "take_admission", "The listing or standing pass is no longer available."}
		}
		if err != nil {
			return nil, internalError(err)
		}
		return receipt, nil
	case "return":
		retained, err := a.Store.HasCoordinatorRecovery(ctx, *recovery)
		if err != nil {
			return nil, internalError(err)
		}
		if !retained {
			return nil, &applicationError{409, "recovery_not_saved", "The exact encrypted take recovery was not retained."}
		}
		saved, err := a.Store.SavedTakeReturn(ctx, c, payload.Operation, d.Arbiter)
		if err != nil {
			return nil, internalError(err)
		}
		if saved != nil {
			return saved, nil
		}
		expiry, err := a.checkLocks(ctx, candidate, d, payload.Locks, time.Now().Add(30*time.Second), false)
		if err != nil {
			return nil, &applicationError{409, "take_unobserved", "Take funding is not independently observed, is spent or differs, or lacks escrow coverage."}
		}
		payout, err := a.Store.AuthorizeTakeReturn(ctx, signed, payload.Operation, expiry, a.TradeAuthority)
		if err != nil {
			return nil, &applicationError{409, "take_return", "Only a losing take may use this return authorization."}
		}
		return payout, nil
	default:
		return nil, &applicationError{400, "take_phase", "Invalid direct take phase."}
	}
}
