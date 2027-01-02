package httpapi

import (
	"context"
	"errors"
	"time"

	"arket/server/internal/ark"
	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
)

// Reconstruct from the two original consents. Never treat the taker's
// proposed checkpoint inputs as evidence that those coins exist at Ark.
func (a *API) jointReview(t wire.Trade, signed wire.SignedTradeCommand, operation string) (market.TakeReview, market.TradeDetails, error) {
	candidate, terms, p, err := a.TradeAuthority.ValidateTakeReturn(t, signed)
	listed, e := market.ReadDetails(t)
	if err != nil || e != nil || len(listed.Locks) != 1 || p.Take == nil || p.Take.Joint == nil || p.Operation != operation || signed.Command.ExpectedRevision != t.Revision {
		return market.TakeReview{}, listed, errors.New("invalid joint funding approval")
	}
	terms.Locks = []market.Lock{listed.Locks[0], p.Locks[0]}
	signed.Recovery = nil
	terms.TakerConsent = &signed
	operator, _ := a.financialConfig()
	return market.TakeReview{Candidate: candidate, Terms: terms, ActiveSigner: operator}, listed, nil
}

func (a *API) prepareJoint(ctx context.Context, c wire.WriterCommand, t wire.Trade, signed wire.SignedTradeCommand, grant market.OfflineGrant, request writerSubmission) (market.Submission, error) {
	var none market.Submission
	review, listed, err := a.jointReview(t, signed, c.OperationId)
	if err != nil || review.Terms.Generation != c.Scope.Generation || a.Ark == nil {
		return none, errors.New("joint funding terms unavailable")
	}
	if review.Eligibility(t, listed, t.Revision, time.Now()) != market.TakeEligible {
		return none, store.ErrTakeAdmission
	}
	submission := market.Submission{SignedArkTx: request.SignedArkTx, CheckpointTxs: request.CheckpointTxs}
	inputs, err := market.JointFundingInputs(submission)
	if err != nil {
		return none, err
	}
	sources, err := fundingOutputs(t, listed, listed.Locks)
	if err != nil {
		return none, err
	}
	for _, coin := range inputs {
		sources = append(sources, ark.FundingOutput{Outpoint: types.Outpoint{Txid: coin.Txid, VOut: coin.Vout}, Script: coin.Script, Amount: uint64(coin.Value)})
	}
	if t.MakerRole == "seller" {
		sale, err := a.TradeAuthority.ApprovedSaleCoin(t, listed, market.SaleSource{})
		if err != nil || len(inputs) < 2 || inputs[0] != sale || len(grant.SalePublication) != 0 {
			return none, store.ErrJointSaleUnavailable
		}
	}
	snapshot, err := a.Ark.FundingSnapshot(ctx, sources)
	if err != nil {
		return none, err
	}
	now := time.Now()
	until := time.Unix(review.Terms.TakeCoverageUntil(now.Unix()), 0)
	if t.MakerRole == "seller" {
		// Only a successful snapshot may establish the sale is unusable.
		// There is still no submitted transaction on this path.
		sale, err := ark.ExactFundingGroup(snapshot, sources[1:2])
		if err != nil {
			return none, store.ErrJointSaleUnavailable
		}
		if _, err = fundingExpiry(sale, until, false); err != nil {
			return none, store.ErrJointSaleUnavailable
		}
	}
	coins, err := ark.ExactFundingGroup(snapshot, sources)
	if err != nil {
		return none, err
	}
	expiry, err := fundingExpiry(coins, until, false)
	if err != nil || !review.CanCommit(t, listed, expiry, false, now) {
		return none, store.ErrTakeAdmission
	}
	return a.TradeAuthority.PrepareJointFunding(ctx, review.Candidate, review.Terms, grant, submission)
}

// Only the pinned take can finish this funding. A missed quote can never
// turn a late payment into a match, or release just one side of the escrow.
func (a *API) observeJoint(ctx context.Context, job store.PendingObservation) error {
	c := job.Signed.Command
	t, packet, grant, ok, err := a.Store.JointDispatch(ctx, c)
	if err != nil || !ok || a.Ark == nil || a.Offchain == nil {
		return err
	}
	review, _, err := a.jointReview(t, job.Signed, job.Operation)
	if err != nil {
		return err
	}
	candidate, plan := review.Candidate, review.Terms
	if err = a.TradeAuthority.VerifyJointFunding(candidate, plan, grant, packet); err != nil {
		return err
	}
	saved, err := a.Store.SavedTakeReturn(ctx, c, job.Operation, plan.Arbiter)
	if err != nil {
		return err
	}
	bond, err := market.JointBond(candidate, plan.Locks[1])
	if err != nil {
		return err
	}
	market.RecordPairing(&plan, bond)
	paired := *plan.OfflinePairing
	paired.Operation = job.Operation
	plan.OfflinePairing = &paired
	if saved == nil {
		coins, err := a.observedFunding(ctx, candidate, plan, plan.Locks)
		if err != nil {
			return a.resumeJoint(ctx, t, review, job.Operation, packet)
		}
		expiry, err := fundingExpiry(coins, time.Time{}, false)
		if err != nil {
			return err
		}
		review.Terms = plan
		returned, err := a.Store.AuthorizeJointReturn(ctx, review, expiry, a.TradeAuthority)
		if err != nil {
			return err
		}
		saved = &returned
	}
	if err = a.TradeAuthority.CheckJointRefund(candidate, plan, saved.Submission); err != nil {
		return err
	}
	if !saved.Observed {
		tx, err := market.ParsePSBT(saved.SignedArkTx)
		if err != nil {
			return err
		}
		payout := tx.UnsignedTx
		plan.Released, plan.Preparation = &saved.Submission, saved.Preparation
		done, err := a.Store.ResumeJointReturn(ctx, t, c, plan, payout.TxID(), *saved, func(finalized bool, retain func(*market.PayoutPreparation) error) (bool, bool, error) {
			return a.executeAutomaticReturn(ctx, payout.TxID(), payout, plan, finalized, retain)
		})
		if err != nil || !done {
			return err
		}
	}
	return a.Store.FinishJointReturn(ctx, c, job.Operation)
}

func (a *API) resumeJoint(ctx context.Context, t wire.Trade, review market.TakeReview, operation string, packet market.Submission) error {
	d := review.Terms
	stamp, err := time.Parse(time.RFC3339Nano, d.AcceptedRate.AsOf)
	if err != nil {
		return err
	}
	deadline := min(stamp.Add(market.RateQuoteLifetime).Unix(), d.LatestMatchAt+1, d.PublicUntil)
	return a.Store.ResumeJointFunding(ctx, t, d.TakerConsent.Command, d.Locks[0], operation, func() (bool, error) {
		policy := submitPolicy{before: deadline, offlinePairing: true, makerInputs: market.JointMakerInputs(t), allowed: review.Eligibility(t, d, t.Revision, time.Now()) == market.TakeEligible}
		err := a.recoverPairing(ctx, operation, packet, policy, nil)
		if err == nil {
			return true, nil
		}
		// Only a verified conflicting spend with an intact maker bond
		// can reopen the offer. Missing outputs alone prove nothing.
		approved := *d.OfflinePairing
		approved.Operation = operation
		d.OfflinePairing, d.Released = &approved, &packet
		busy := errors.Is(err, ark.ErrPendingInput)
		if !busy && a.sellerPairingConflicted(ctx, operation, d) {
			return false, &store.JointExcluded{}
		}
		// The busy input may be our own expiry payout after a lost reply.
		// At maturity resolveOfflineTimeout can resume that exact registration.
		if !busy && !errors.Is(err, errPairingNotPending) {
			return false, err
		}
		listed, e := market.ReadDetails(t)
		if e != nil {
			return false, e
		}
		now := a.now()
		if a.TradeAuthority.CheckExpiredReturn(t, listed, now) != nil {
			return false, nil
		}
		// After maturity, the original refund can exclude a registration
		// that never arrived. Only its confirmed spend releases the writer.
		claim, e := a.TradeAuthority.PrepareExpiredReturn(ctx, t, listed, now)
		if e != nil {
			return false, e
		}
		e = a.resolveOfflineTimeout(ctx, packet.PendingProof, claim)
		var closed store.OfflinePairingClosed
		if errors.As(e, &closed) && closed.TimeoutSpend == claim.Operation {
			claim.Observed = true
			return false, &store.JointExcluded{Expiry: claim}
		}
		return false, e
	})
}
