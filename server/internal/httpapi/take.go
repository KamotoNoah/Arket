package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
)

func validTakeRecovery(signed wire.SignedTradeCommand, d market.TradeDetails, payload market.TradePayload) bool {
	c, r := signed.Command, signed.Recovery
	return r != nil && market.ValidateRecovery(*r, d.Arbiter) == nil &&
		r.Actor == c.Actor && r.TradeId == c.TradeId && r.Generation == d.Generation &&
		r.OperationId == c.CommandId && r.Phase == string(c.Action) && r.RequestDigest == market.TradeDigest(c) &&
		payload.Take != nil && payload.Take.AccountBinding == market.TakeAccountBinding(r.Account, c.TradeId, d.Generation)
}

func (a *API) directTakeCall(ctx context.Context, session authSession, request wire.TakeRequest) (any, *applicationError) {
	if a.TradeAuthority == nil || request.Phase != "status" && a.Ark == nil {
		return nil, &applicationError{409, "direct_funding_unavailable", "Direct escrow funding is unavailable."}
	}
	signed := request.Signed
	c := signed.Command
	signer := session
	if grant := request.Grant; grant != nil {
		if request.Phase != "prepare" || c.Action != "match" || grant.PublicKey != c.Actor {
			return nil, &applicationError{400, "invalid_grant", "Only the taker can grant session access during preparation."}
		}
		// Check the proposed signer and writer before consuming a challenge.
		// The observer still needs a valid grant before any lookup or effect.
		signer.Actors = []string{grant.PublicKey}
	}
	if _, ok := a.tradeAuthorization(signer, signed); !ok {
		return nil, &applicationError{403, "trade_signature", "Financial trade command is invalid for this persona."}
	}
	if claim := request.Claim; claim != nil {
		w, r := claim.Command, signed.Recovery
		if request.Phase != "prepare" || w.Action != "claim" || w.ExpectedFence != "0" || r == nil || w.Key != r.Account ||
			w.Scope == nil || w.Scope.TradeId != c.TradeId || w.Scope.Generation != r.Generation || w.Scope.Actor != c.Actor {
			return nil, &applicationError{400, "invalid_writer", "The initial writer claim must match this exact Take preparation."}
		}
		if failure := authenticateWriter(*claim); failure != nil {
			return nil, failure
		}
	}
	if request.Grant != nil {
		if failure := a.authorizeActorCall(ctx, session, *request.Grant); failure != nil {
			return nil, failure
		}
	}
	if request.Phase == "status" {
		r := signed.Recovery
		p, err := market.DecodeTradePayload(c.Payload)
		if c.Action != "match" || err != nil || p.Take == nil || r == nil ||
			market.ValidateRecoveryReference(*r, a.TradeAuthority.PublicKey) != nil || r.Actor != c.Actor || r.TradeId != c.TradeId ||
			r.Generation != p.Generation || r.OperationId != c.CommandId || r.Phase != "match" || r.RequestDigest != market.TradeDigest(c) ||
			p.Take.AccountBinding != market.TakeAccountBinding(r.Account, c.TradeId, r.Generation) {
			return nil, &applicationError{400, "recovery_invalid", "The exact signed Take and its recovery binding are required."}
		}
		status, err := a.Store.ReadTakeStatus(ctx, c, *r, p.Operation, a.TradeAuthority.PublicKey)
		if err != nil {
			return nil, internalError(err)
		}
		if status.State == "prepared" && p.Take.Joint != nil && status.AwaitingMatch == nil {
			closed, e := a.Store.CloseUnsentJoint(ctx, c, *r, p.Operation)
			if e != nil {
				return nil, internalError(e)
			}
			if closed {
				status.State = "refused"
			}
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
	if !validTakeRecovery(signed, d, payload) {
		return nil, &applicationError{400, "recovery_invalid", "The exact encrypted take recovery is missing."}
	}

	operator, _ := a.financialConfig()
	switch request.Phase {
	case "prepare":
		review := market.TakeReview{Candidate: candidate, Terms: d, ActiveSigner: operator}
		window, refusal := a.privateStanding(c, payload.Standing)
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
		receipt, err = a.Store.PrepareTake(ctx, signed, review, receipt, *window, payload.Operation, returnTx.UnsignedTx.TxID())
		if errors.Is(err, store.ErrTakeAdmission) {
			if _, settlementErr := market.SettlementAmounts(candidate); settlementErr != nil {
				return nil, &applicationError{409, "take_admission", settlementErr.Error()}
			}
			return nil, &applicationError{409, "take_admission", "The listing or standing pass is no longer available."}
		}
		if err != nil {
			return nil, internalError(err)
		}
		// Admission has committed the exact recovery and writer grant. Even
		// if another device owns the lease the wallet still needs this receipt.
		prepared := wire.TakePreparation{Signature: receipt.Signature}
		if request.Claim != nil {
			if failure := a.claimPreparedTake(ctx, request.Claim.Command, &prepared); failure != nil {
				prepared.WriterError = &wire.Failure{Code: failure.Code, Message: failure.Message}
			}
		}
		return prepared, nil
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
		if saved == nil || !saved.Automatic && saved.Refresh == nil && saved.Receipt == nil {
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
				approved, err := a.Store.AuthorizeTakeReturn(ctx, signed, payload.Operation, operator, expiry, a.TradeAuthority, refresh, false)
				if err != nil {
					return nil, &applicationError{409, "take_return", "Only a losing take may use this return authorization."}
				}
				saved = &approved
			}
		}
		if saved.Automatic {
			return nil, &applicationError{409, "take_return_pending", "Arket is checking the exact automatic return."}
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

func (a *API) claimPreparedTake(ctx context.Context, claim wire.WriterCommand, prepared *wire.TakePreparation) *applicationError {
	if failure := a.writerScopeCall(ctx, claim, nil); failure != nil {
		return failure
	}
	out, err := a.Store.Writer(ctx, claim)
	if err != nil {
		return internalError(err)
	}
	if out.Status == 200 {
		err = json.Unmarshal(out.Body, &prepared.Writer)
	} else {
		err = json.Unmarshal(out.Body, &prepared.WriterError)
	}
	if err != nil {
		prepared.Writer = nil
		return internalError(err)
	}
	return nil
}
