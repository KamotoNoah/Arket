package httpapi

import (
	"context"
	"errors"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"slices"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
)

func (a *API) directTakeCall(ctx context.Context, session authSession, request wire.TakeRequest) (any, *applicationError) {
	if a.TradeAuthority == nil || request.Phase != "status" && a.Ark == nil {
		return nil, &applicationError{409, "direct_funding_unavailable", "Direct escrow funding is unavailable."}
	}
	signed := request.Signed
	c := signed.Command
	if _, ok := a.tradeAuthorization(session, signed); !ok {
		return nil, &applicationError{403, "trade_signature", "Financial trade command is invalid for this persona."}
	}
	if request.Phase == "status" {
		r := signed.Recovery
		p, err := market.DecodeTradePayload(c.Payload)
		if c.Action != "match" || err != nil || p.Take == nil || r == nil ||
			market.ValidateRecovery(*r, a.TradeAuthority.PublicKey) != nil || r.Actor != c.Actor || r.TradeId != c.TradeId ||
			r.Generation != p.Generation || r.OperationId != c.CommandId || r.Phase != "match" || r.RequestDigest != market.TradeDigest(c) ||
			p.Take.AccountBinding != market.TakeAccountBinding(r.Account, c.TradeId, r.Generation) {
			return nil, &applicationError{400, "recovery_invalid", "The exact signed Take and its recovery binding are required."}
		}
		status, err := a.Store.ReadTakeStatus(ctx, c, *r, p.Operation, a.TradeAuthority.PublicKey)
		if err != nil {
			return nil, internalError(err)
		}
		return status, nil
	}
	if c.Action != "match" {
		return nil, &applicationError{403, "trade_signature", "This phase requires the taker's exact command."}
	}
	current, err := a.Store.PublicTrade(ctx, c.TradeId)
	if err != nil {
		return nil, &applicationError{404, "trade_missing", "The original trade is unavailable."}
	}
	if request.Phase == "return" && signed.Recovery != nil {
		current, err = a.Store.TakeReturnOffer(ctx, current, signed.Recovery.Generation)
		if err != nil {
			return nil, &applicationError{409, "take_invalid", "The original offer generation is unavailable."}
		}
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

	operator, _ := a.financialConfig()
	switch request.Phase {
	case "prepare":
		review := market.TakeReview{Candidate: candidate, Terms: d, ActiveSigner: operator}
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
		receipt, err = a.Store.PrepareTake(ctx, c, review, receipt, window,
			store.TakeWriterGrant{Signature: signed.Signature, Actor: c.Actor, Funding: payload.Operation, Return: returnTx.UnsignedTx.TxID()})
		if errors.Is(err, store.ErrTakeAdmission) {
			if _, settlementErr := market.SettlementAmounts(candidate); settlementErr != nil {
				return nil, &applicationError{409, "take_admission", settlementErr.Error()}
			}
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
		if saved == nil || saved.Refresh == nil && saved.Receipt == nil {
			coins, err := a.observedFunding(ctx, candidate, d, payload.Locks)
			if err != nil {
				if saved != nil && request.Refresh == nil {
					return saved.Submission, nil
				}
				return nil, &applicationError{409, "take_unobserved", "The original contribution is unavailable."}
			}
			var expiry time.Time
			var refresh *market.DisputeRefresh
			if slices.ContainsFunc(coins, func(v types.Vtxo) bool { return v.IsRecoverable() }) {
				if request.Refresh == nil {
					return nil, &applicationError{409, "take_batch_required", "The original contribution requires batch recovery."}
				}
				refresh = &market.DisputeRefresh{Proof: request.Refresh.Proof, Message: request.Refresh.Message, Forfeits: request.Refresh.Forfeits}
			} else if saved == nil {
				expiry, err = fundingExpiry(coins, time.Now().Add(30*time.Second), false)
				if err != nil {
					return nil, &applicationError{409, "take_unobserved", "The contribution lacks escrow coverage."}
				}
			}
			if saved == nil || refresh != nil {
				approved, err := a.Store.AuthorizeTakeReturn(ctx, signed, payload.Operation, operator, expiry, a.TradeAuthority, refresh)
				if err != nil {
					return nil, &applicationError{409, "take_return", "Only a losing take may use this return authorization."}
				}
				saved = &approved
			}
		}
		if saved.Receipt != nil {
			return saved.Receipt, nil
		}
		if saved.Refresh == nil {
			return saved.Submission, nil
		}
		d.Outcome, d.ReleaseConsent = "take_return", &signed
		_, status, err := a.reviewEscrowBatch(ctx, candidate, d, saved.Refresh)
		if err != nil {
			return nil, internalError(err)
		}
		if status != "" {
			return nil, &applicationError{409, "take_batch_pending", status}
		}
		receipt, err := a.Store.FinishTakeBatch(ctx, candidate, d, payload.Operation, *saved)
		if err != nil {
			return nil, internalError(err)
		}
		return receipt, nil
	default:
		return nil, &applicationError{400, "take_phase", "Invalid direct take phase."}
	}
}
