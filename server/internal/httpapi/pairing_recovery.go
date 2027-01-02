package httpapi

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"log/slog"
	"time"

	"arket/server/internal/ark"
	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
	"github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"github.com/btcsuite/btcd/chaincfg/chainhash"
)

func (a *API) pendingOffchainTx(ctx context.Context, operation, proof string) (string, []string, error) {
	reader, ok := a.Offchain.(interface {
		PendingOffchainTx(context.Context, string, string) (string, []string, error)
	})
	if !ok {
		return "", nil, errors.New("pending Ark lookup unavailable")
	}
	return reader.PendingOffchainTx(ctx, operation, proof)
}

func pairingInput(cp *psbt.Packet) (ark.FundingOutput, error) {
	if len(cp.Inputs) != 1 || cp.Inputs[0].WitnessUtxo == nil {
		return ark.FundingOutput{}, errors.New("missing pairing input")
	}
	point, out := cp.UnsignedTx.TxIn[0].PreviousOutPoint, cp.Inputs[0].WitnessUtxo
	return ark.FundingOutput{Outpoint: types.Outpoint{Txid: point.Hash.String(), VOut: point.Index}, Script: hex.EncodeToString(out.PkScript), Amount: uint64(out.Value)}, nil
}

var errSweptRecoveryInput = errors.New("original Ark contribution was swept")

// Applies only to a fresh registration. An existing pending transaction
// can still be recovered after the offline funding window closes.
type submitPolicy struct {
	allowed        bool
	before         int64
	offlinePairing bool
	makerInputs    int // Joint funding only. All other fills use the arbiter throughout.
}

type arkRegistration struct {
	tx          string
	checkpoints []string
	oneShot     bool // only a fresh request with signed checkpoints, never a pending lookup
}

// The pending result may disappear before the new output is indexed. Only
// submit after a successful empty lookup and fresh evidence that the exact
// original inputs are still spendable. This is recovery, never wallet dispatch.
func (a *API) recoverOrSubmit(ctx context.Context, operation, tx, proof string, checkpoints []*psbt.Packet, submit submitPolicy) (arkRegistration, error) {
	final, signed, err := a.pendingOffchainTx(ctx, operation, proof)
	if err != nil || final != "" {
		return arkRegistration{tx: final, checkpoints: signed}, err
	}
	if len(signed) != 0 {
		return arkRegistration{}, errors.New("incomplete pending Ark transaction")
	}
	if !submit.allowed {
		return arkRegistration{}, errPairingNotPending
	}
	inputs := make([]ark.FundingOutput, len(checkpoints))
	for i, cp := range checkpoints {
		if inputs[i], err = pairingInput(cp); err != nil {
			return arkRegistration{}, err
		}
	}
	coins, err := a.Ark.ExactUnspent(ctx, inputs)
	if err != nil {
		return arkRegistration{}, err
	}
	for _, v := range coins {
		if v.SpentBy != "" || v.SettledBy != "" || v.ArkTxid != "" {
			return arkRegistration{}, errors.New("Ark funding observation has conflicting spend information")
		}
	}
	// A timestamp alone can make IsRecoverable true. Only an explicit
	// sweep of the exact, unspent input permits a wallet batch review.
	if len(coins) == 1 && coins[0].Swept && coins[0].IsRecoverable() {
		return arkRegistration{}, errSweptRecoveryInput
	}
	if _, err = fundingExpiry(coins, time.Time{}, false); err != nil {
		return arkRegistration{}, err
	}
	final, signed, err = a.submitOffchainTx(ctx, operation, tx, checkpoints, submit)
	return arkRegistration{tx: final, checkpoints: signed, oneShot: submit.offlinePairing}, err
}

func (a *API) submitOffchainTx(ctx context.Context, operation, tx string, checkpoints []*psbt.Packet, submit submitPolicy) (string, []string, error) {
	request := make([]string, len(checkpoints))
	for i, cp := range checkpoints {
		var err error
		if submit.offlinePairing {
			// Joint taker shares have already been verified against every
			// signed input and output. All other fills use the arbiter alone.
			if submit.before == 0 || a.TradeAuthority == nil || len(cp.Inputs) != 1 || len(cp.Inputs[0].TaprootScriptSpendSig) != 1 ||
				(submit.makerInputs == 0 || i < submit.makerInputs) && hex.EncodeToString(cp.Inputs[0].TaprootScriptSpendSig[0].XOnlyPubKey) != a.TradeAuthority.PublicKey {
				return "", nil, errors.New("missing offline checkpoint approval")
			}
			request[i], err = cp.B64Encode()
		} else {
			request[i], err = market.UnsignedCheckpoint(cp)
		}
		if err != nil {
			return "", nil, err
		}
	}
	if err := ctx.Err(); err != nil {
		return "", nil, err
	}
	// The pending lookup and input checks may have crossed the cutoff.
	if !submit.allowed || submit.before != 0 && time.Now().Unix() >= submit.before {
		return "", nil, errPairingNotPending
	}
	id, final, signed, err := a.Offchain.SubmitTx(ctx, tx, request)
	if err == nil && id != operation {
		return "", nil, errors.New("unexpected Ark transaction id")
	}
	return final, signed, err
}

// The trade is the durable queue. If both workers are busy and their
// buffer is full, the periodic sweep will offer the approval again.
func (a *API) wakeApprovedSpend(id string) {
	select {
	case a.Service.approvedSpends <- id:
	default:
	}
}

func (a *API) runApprovedSpends(ctx context.Context, approvals <-chan string) {
	for {
		select {
		case <-ctx.Done():
			return
		case id, ok := <-approvals:
			if !ok {
				return
			}
			run, cancel := context.WithTimeout(ctx, 10*time.Second)
			t, err := a.Store.PublicTrade(run, id)
			if err == nil && (t.State == "matched" || t.State == "refunding") {
				var d market.TradeDetails
				d, err = market.ReadDetails(t)
				if err == nil && t.State == "matched" && d.Outcome == "pairing" {
					err = a.advanceSavedPairing(ctx, t, d)
				} else if err == nil && pendingAutomaticReturn(t, d) {
					err = a.advanceAutomaticReturn(run, t, d)
				}
			}
			cancel()
			if err != nil && ctx.Err() == nil {
				slog.Warn("Approved escrow spend pending recovery", "error", err)
			}
		}
	}
}

// A successful finalization can precede indexing. Give it one short head
// start, outside the submission workers and all locks. The regular monitor
// remains the fallback for a slow indexer, a full queue or a restart.
type pairingCheck struct {
	id, revision string
	lock         market.Lock
	at           time.Time
	observed     bool // read and written only by the single check worker
}

func (a *API) runPairingChecks(ctx context.Context, checks <-chan *pairingCheck) {
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return
		case check, ok := <-checks:
			if !ok {
				return
			}
			if check.observed {
				continue
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(time.Until(check.at)):
			}
			run, cancel := context.WithTimeout(ctx, 2*time.Second)
			seen, err := a.observePairing(run, check.lock)
			if err == nil && seen {
				err = a.Store.RecordFinalizedPairing(run, check.id, check.revision, check.lock)
				check.observed = err == nil
			}
			cancel()
			if err != nil && ctx.Err() == nil {
				slog.Warn("Approved pairing awaiting observation", "error", err)
			}
		}
	}
}

// Share one bounded attempt across submission, any required finalization
// and the indexer checks.
const pairingAttemptTimeout = 45 * time.Second

// Recover only a committed pairing approved for the exact match or
// authorized in advance by the maker's offline grant.
func (a *API) advanceSavedPairing(ctx context.Context, t wire.Trade, d market.TradeDetails) error {
	ctx, cancel := context.WithTimeout(ctx, pairingAttemptTimeout)
	defer cancel()
	lock, err := market.PairingLock(t, d)
	if err != nil {
		return err
	}
	_, _, err = a.resumePairing(ctx, t, d, lock, true)
	return err
}

// A wrong output is never evidence of absence. A previously indexed output
// can since have been swept, so observation here is distinct from the buyer's
// later check of spendability before opening the payment window.
func (a *API) observePairing(ctx context.Context, lock market.Lock) (bool, error) {
	point := types.Outpoint{Txid: lock.Txid, VOut: lock.Vout}
	snapshot, err := a.Ark.FundingSnapshot(ctx, []ark.FundingOutput{{Outpoint: point, Script: lock.Script, Amount: uint64(lock.Value)}})
	if err != nil {
		return false, err
	}
	coin, found := snapshot[point]
	if found && (coin.Script != lock.Script || coin.Amount != uint64(lock.Value) || len(coin.Assets) != 0) {
		return false, errors.New("observed paired deposit differs")
	}
	return found, nil
}

func (a *API) resumePairing(ctx context.Context, t wire.Trade, d market.TradeDetails, lock market.Lock, monitor bool) (observed, conflict bool, err error) {
	operator, _ := a.financialConfig()
	if d.Operator != operator {
		return false, false, errors.New("saved pairing belongs to another Ark operator")
	}
	if err = a.TradeAuthority.VerifySavedPairing(t, d, lock); err != nil {
		return false, false, err
	}
	var recheck bool
	observed, err = a.Store.ResumePairing(ctx, t, d, lock, monitor, func(finalized bool, retain func([]byte) error) (bool, bool, error) {
		if seen, err := a.observePairing(ctx, lock); err != nil || seen || finalized {
			return seen, false, err
		}
		// Before cutoff only a worker can submit. After cutoff the offline
		// path can recover a pending operation but cannot initiate one.
		expired := time.Now().Unix() >= d.FundingDeadline
		submit := submitPolicy{allowed: monitor && !expired || expired && !d.OfflinePaired()}
		if d.OfflinePaired() {
			submit.before = d.FundingDeadline
			submit.offlinePairing = true
		}
		recoveryErr := a.recoverPairing(ctx, lock.Txid, *d.Released, submit, retain)
		absent := errors.Is(recoveryErr, errPairingNotPending)
		busy := errors.Is(recoveryErr, ark.ErrPendingInput)
		if !absent && !busy {
			// Finalization may have succeeded despite a lost reply.
			seen, err := a.observePairing(ctx, lock)
			recheck = recoveryErr == nil && !seen
			if seen || err != nil || recoveryErr == nil {
				return seen, recoveryErr == nil, err
			}
		}
		// A wallet spend can win the race after the match snapshot.
		// Return to manual funding without waiting for the deadline.
		if monitor && d.OfflinePaired() {
			if !busy && t.MakerRole == "seller" && a.sellerPairingConflicted(ctx, lock.Txid, d) {
				return false, false, store.OfflinePairingClosed{}
			}
			// An outage may have covered the whole funding window. At
			// maturity the same approved timeout can consume the original
			// bond. Absence from the pending list alone never retires a fill.
			now := time.Now().Unix()
			// A different pending operation could be our own timeout
			// after a lost reply. Recover only its exact registration.
			if (absent || busy) && expired && now >= d.LatestMatchAt+d.DirectFunding.FundingWindow {
				p, err := a.TradeAuthority.PrepareOfflineTimeout(ctx, t, d, now)
				if err != nil {
					return false, false, err
				}
				return false, false, a.resolveOfflineTimeout(ctx, d.Released.PendingProof, p)
			}
		}
		if absent || busy {
			return false, false, nil
		}
		if !monitor && expired && t.MakerRole == "seller" && !d.OfflinePaired() {
			conflict = a.sellerPairingConflicted(ctx, lock.Txid, d)
		}
		return false, false, recoveryErr
	})
	if recheck && a.Service != nil {
		// The acknowledgement is durable. The timed read covers a missed
		// event and a later hint can wake exactly this read again.
		check := &pairingCheck{id: t.Id, revision: t.Revision, lock: lock, at: time.Now().Add(250 * time.Millisecond)}
		a.watchScript(scriptWatch{operation: lock.Txid, script: lock.Script, pairing: check})
		select {
		case a.Service.pairingChecks <- check:
		default:
		}
	}
	return
}

// Caller holds the bond and fill locks. Rebuild the same signed timeout
// after a crash. Recover a pending timeout even if it is itself the reason
// the shared input is busy, but never start a competing pending spend.
func (a *API) resolveOfflineTimeout(ctx context.Context, proof string, p *market.MakerPenalty) error {
	if done, _ := a.Ark.Completed(ctx, p.Operation); done {
		return store.OfflinePairingClosed{TimeoutSpend: p.Operation}
	}
	cp, err := market.ParsePSBT(p.Checkpoint)
	if err != nil {
		return err
	}
	pending, err := a.hasPending(ctx, proof)
	if err != nil {
		return err
	}
	result, err := a.recoverOrSubmit(ctx, p.Operation, p.ArkTx, p.Proof, []*psbt.Packet{cp}, submitPolicy{allowed: !pending})
	if errors.Is(err, errPairingNotPending) || errors.Is(err, ark.ErrPendingInput) {
		return nil
	}
	if err != nil {
		return err
	}
	signed, err := a.TradeAuthority.FinishMakerPenalty(ctx, *p, result.tx, result.checkpoints)
	if err != nil {
		return err
	}
	// The next independent observation, not this reply, allows retirement.
	return a.Offchain.FinalizeTx(ctx, p.Operation, []string{signed})
}

var errPairingNotPending = errors.New("pairing not pending at Ark")

// Resume the exact co-signed pairing admitted under the trade lock. The
// provider may return checkpoints in any order, including on a lost reply.
func (a *API) recoverPairing(ctx context.Context, operation string, saved market.Submission, submit submitPolicy, retain func([]byte) error) error {
	arkTx, err := market.ParsePSBT(saved.SignedArkTx)
	if err != nil || arkTx.UnsignedTx.TxID() != operation || len(saved.CheckpointTxs) == 0 || len(saved.CheckpointTxs) != len(arkTx.Inputs) {
		return errors.New("pairing operation differs")
	}
	retained := make(map[string]*psbt.Packet, len(saved.CheckpointTxs))
	packets := make([]*psbt.Packet, len(saved.CheckpointTxs))
	for i, encoded := range saved.CheckpointTxs {
		cp, err := market.ParsePSBT(encoded)
		if err != nil || len(cp.Inputs) != 1 || retained[cp.UnsignedTx.TxID()] != nil ||
			arkTx.UnsignedTx.TxIn[i].PreviousOutPoint.Hash != cp.UnsignedTx.TxHash() {
			return errors.New("invalid pairing checkpoint")
		}
		retained[cp.UnsignedTx.TxID()] = cp
		packets[i] = cp
	}
	if err := a.Offchain.Ready(ctx); err != nil {
		return err
	}
	result, err := a.recoverOrSubmit(ctx, operation, saved.SignedArkTx, saved.PendingProof, packets, submit)
	if err != nil {
		return err
	}
	actual, err := market.ParsePSBT(result.tx)
	if err != nil || market.VerifyPreparedTransaction(actual, arkTx) != nil {
		return errors.New("invalid pairing submit response")
	}
	merged, complete, err := mergeOperatorCheckpoints(retained, result.checkpoints, submit.offlinePairing)
	if err != nil {
		return err
	}
	if err := market.VerifyFinalCheckpoints(merged, saved.CheckpointTxs); err != nil {
		return err
	}
	if retain != nil {
		proof, err := pairingSignatures(actual, packets)
		if err != nil {
			return err
		}
		if err := retain(proof); err != nil {
			return err
		}
	}
	// A pending registration still needs finalization, as does a legacy
	// operator-only reply. A one-shot receipt only authorizes observation.
	if result.oneShot && complete {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return a.Offchain.FinalizeTx(ctx, operation, merged)
}

// Each verified leaf ends in its own operator key. The deposit and shared
// sale can have different tweaks. Preserve approved input order even when
// the operator reorders the checkpoints in its reply.
func pairingSignatures(actual *psbt.Packet, packets []*psbt.Packet) ([]byte, error) {
	proof := make([]byte, 0, len(packets)*128)
	for i, cp := range packets {
		var leaf script.MultisigClosure
		if ok, err := leaf.Decode(actual.Inputs[i].TaprootLeafScript[0].Script); err != nil || !ok || len(leaf.PubKeys) < 2 {
			return nil, errors.New("invalid operator pairing leaf")
		}
		signer := schnorr.SerializePubKey(leaf.PubKeys[len(leaf.PubKeys)-1])
		for _, in := range []*psbt.PInput{&actual.Inputs[i], &cp.Inputs[0]} {
			start := len(proof)
			for _, sig := range in.TaprootScriptSpendSig {
				if bytes.Equal(sig.XOnlyPubKey, signer) {
					proof = append(proof, sig.Signature...)
				}
			}
			if len(proof)-start != 64 {
				return nil, errors.New("missing or ambiguous pairing signature")
			}
		}
	}
	return proof, nil
}

// Match by txid in case of reordering. Only offline fills can arrive fully
// signed. Callers verify the complete set before using a single signature.
func mergeOperatorCheckpoints(retained map[string]*psbt.Packet, checkpoints []string, offlinePairing bool) ([]string, bool, error) {
	if len(checkpoints) != len(retained) {
		return nil, false, errors.New("operator checkpoint count differs")
	}
	var complete bool
	merged := make([]string, len(checkpoints))
	for i, encoded := range checkpoints {
		operator, err := market.ParsePSBT(encoded)
		if err != nil || len(operator.Inputs) != 1 {
			return nil, false, errors.New("invalid operator checkpoint")
		}
		id := operator.UnsignedTx.TxID()
		cp := retained[id]
		if cp == nil {
			return nil, false, errors.New("unexpected operator checkpoint")
		}
		delete(retained, id)
		sigs := operator.Inputs[0].TaprootScriptSpendSig
		if offlinePairing {
			if len(sigs) != 1 && len(sigs) != 2 || i > 0 && complete != (len(sigs) == 2) {
				return nil, false, errors.New("inconsistent offline checkpoint signatures")
			}
			complete = len(sigs) == 2
			if complete {
				// Verify the returned packets themselves, including their
				// prevouts and signing leaves, against the saved approval.
				cp.Inputs[0].TaprootScriptSpendSig = sigs
				merged[i] = encoded
				continue
			}
		}
		cp.Inputs[0].TaprootScriptSpendSig = append(cp.Inputs[0].TaprootScriptSpendSig, sigs...)
		merged[i], err = cp.B64Encode()
		if err != nil {
			return nil, false, err
		}
	}
	return merged, complete, nil
}

// A seller can spend a wallet input outside Arket after signing. Only retire
// that pairing when a conflicting spend is recorded and the original bond
// remains intact. Missing inputs, expiry and lost replies prove neither.
func (a *API) sellerPairingConflicted(ctx context.Context, operation string, d market.TradeDetails) bool {
	saved := d.Released
	if saved == nil || len(saved.CheckpointTxs) < 2 {
		return false
	}
	inputs := make([]ark.FundingOutput, len(saved.CheckpointTxs))
	for i, encoded := range saved.CheckpointTxs {
		cp, err := market.ParsePSBT(encoded)
		if err != nil {
			return false
		}
		if inputs[i], err = pairingInput(cp); err != nil {
			return false
		}
	}
	coins, err := a.Ark.FundingSnapshot(ctx, inputs)
	if err != nil || len(coins) != len(inputs) {
		return false
	}
	bond, err := ark.ExactFundingGroup(coins, inputs[:1])
	if err != nil || bond[0].Swept || bond[0].SpentBy != "" || bond[0].ArkTxid != "" || bond[0].SettledBy != "" {
		return false
	}
	for _, input := range inputs[1:] {
		v := coins[input.Outpoint]
		if v.Amount != input.Amount || v.Script != input.Script || len(v.Assets) != 0 || v.ArkTxid == operation || v.SettledBy == operation {
			return false
		}
	}
	for _, input := range inputs[1:] {
		v := coins[input.Outpoint]
		if !v.Spent {
			continue
		}
		// SpentBy names a forfeit or checkpoint, never the Ark payment.
		if v.SettledBy != "" {
			if v.ArkTxid != "" || !market.ValidKey(v.SettledBy) || v.SettledBy == (chainhash.Hash{}).String() {
				return false
			}
		} else {
			if !market.ValidKey(v.ArkTxid) {
				continue
			}
			if complete, err := a.Ark.CompletedSpend(ctx, v); err != nil || !complete {
				return false
			}
		}
		if d.OfflinePaired() {
			// Releasing the original bond for manual funding requires a
			// fresh empty lookup across BOTH inputs, even for another txid.
			pending, err := a.hasPending(ctx, saved.PendingProof)
			return err == nil && !pending
		}
		final, pending, err := a.pendingOffchainTx(ctx, operation, saved.PendingProof)
		return err == nil && final == "" && len(pending) == 0
	}
	return false
}
