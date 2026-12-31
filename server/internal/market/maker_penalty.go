package market

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"

	"arket/server/internal/wire"
	"github.com/arkade-os/arkd/pkg/ark-lib/intent"
	"github.com/arkade-os/arkd/pkg/ark-lib/offchain"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"github.com/btcsuite/btcd/chaincfg/chainhash"
	"github.com/btcsuite/btcd/txscript"
	btcwire "github.com/btcsuite/btcd/wire"
	"github.com/btcsuite/btcwallet/waddrmgr"
)

// The timeout return and penalty spend distinct outpoints. Freeze the penalty
// transaction when the taker's claim commits, before any operator request.
type MakerPenalty struct {
	At              int64  `json:"at"`
	TimelockRetryAt int64  `json:"timelockRetryAt,omitempty"` // scheduling only, never changes the signed At
	Operation       string `json:"operation"`
	ArkTx           string `json:"arkTx"`
	Checkpoint      string `json:"checkpoint"`
	Proof           string `json:"proof"`
	FinalCheckpoint string `json:"finalCheckpoint,omitempty"`
	Observed        bool   `json:"observed,omitempty"`
}

// A match stamp authenticates timing. The traders' signatures authorize the
// deposit, selected amount, recipients and penalty split. Recheck the original
// commands before signing without consulting today's listing policy.
func signedBondTerms(t wire.Trade, d TradeDetails, signed wire.SignedTradeCommand, action wire.TradeCommandAction, person Participant, principal, fiat string) bool {
	c := signed.Command
	var p TradePayload
	return c.Action == action && c.TradeId == t.Id && c.Actor == person.Actor && ValidateTradeCommand(c) &&
		Verify(c.Actor, signed.Signature, TradeCommandBytes(c)) && json.Unmarshal([]byte(c.Payload), &p) == nil &&
		p.Generation == d.Generation && p.Policy == t.PolicyId && sameEconomics(p.Economics, t.Economics) &&
		p.Person != nil && *p.Person == person && p.Principal == principal && p.Currency == t.FiatCurrency && p.Fiat == fiat &&
		p.LatestMatchAt == d.LatestMatchAt && p.DirectFunding != nil && *p.DirectFunding == d.DirectFunding &&
		(action != "draft" || p.MakerRole == string(t.MakerRole) && p.MinimumFiat == d.MinimumFiat)
}

func authorizedMakerBond(t wire.Trade, d TradeDetails) bool {
	return t.PolicyId == PolicyID && d.Maker.Actor == t.Maker && t.MaximumSats != nil && t.MaximumFiatMinor != nil &&
		d.ValidFundingTerms() && ValidID(d.Generation) &&
		signedBondTerms(t, d, d.MakerConsent, "draft", d.Maker, *t.MaximumSats, *t.MaximumFiatMinor)
}

func authorizedPenalty(t wire.Trade, d TradeDetails) bool {
	if t.Taker == nil || *t.Taker == t.Maker || d.Taker == nil || d.Taker.Actor != *t.Taker || d.TakerConsent == nil ||
		!authorizedMakerBond(t, d) || !signedBondTerms(t, d, *d.TakerConsent, "match", *d.Taker, t.PrincipalSats, t.FiatMinor) {
		return false
	}
	minimum, minErr := Decimal(d.MinimumFiat)
	selected, err := Decimal(t.FiatMinor)
	return minErr == nil && err == nil && minimum > 0 && selected >= minimum &&
		d.MatchedAt <= d.LatestMatchAt && d.FundingDeadline == d.MatchedAt+d.DirectFunding.FundingWindow &&
		VerifyMatch(t.Id, d, d.Arbiter) == nil
}

// The ordinary timeout spend competes with the saved pairing for the same
// maker bond. Only observing that spend can exclude the pairing and safely
// allow the taker's independently signed return at the next revision.
func (a *Authority) PrepareOfflineTimeout(ctx context.Context, t wire.Trade, d TradeDetails, now int64) (*MakerPenalty, error) {
	if !d.OfflinePaired() || now < d.LatestMatchAt+d.DirectFunding.FundingWindow || d.EarlyCancellation != nil ||
		d.PaymentReadyAt != 0 || d.Deadline != 0 || d.TimingProof != nil || d.Payout != nil {
		return nil, errors.New("automatic pairing is not awaiting a mature bond timeout")
	}
	claim, ok := offlineTimeout(t, d)
	if !ok || claim.Command.ExpectedRevision != t.Revision {
		return nil, errors.New("missing signed automatic pairing timeout")
	}
	lock, err := PairingLock(t, d)
	if err != nil {
		return nil, err
	}
	if err := a.VerifySavedPairing(t, d, lock); err != nil {
		return nil, err
	}
	t.State, d.Outcome = "refunding", "early_refund"
	d.EarlyCancellation = &EarlyCancellation{Consent: claim, MakerTimeout: true}
	return a.PrepareMakerPenalty(ctx, t, d)
}

func (a *Authority) PrepareMakerPenalty(ctx context.Context, t wire.Trade, d TradeDetails) (*MakerPenalty, error) {
	if d.Arbiter != a.PublicKey || t.State != "refunding" || d.Outcome != "early_refund" || d.EarlyCancellation == nil ||
		!d.EarlyCancellation.MakerTimeout || !authorizedPenalty(t, d) {
		return nil, errors.New("no authorized maker timeout")
	}
	signed := d.EarlyCancellation.Consent
	c := signed.Command
	var claim TradePayload
	if c.Action != "cancel_early" || c.TradeId != t.Id || c.Actor != *t.Taker || !ValidateTradeCommand(c) ||
		!Verify(c.Actor, signed.Signature, TradeCommandBytes(c)) || json.Unmarshal([]byte(c.Payload), &claim) != nil ||
		claim.Generation != d.Generation || !claim.MakerTimeout || claim.PreviousState != "matched" ||
		!slices.Equal(claim.Locks, d.Locks) {
		return nil, errors.New("maker timeout differs from the taker's signed claim")
	}
	if d.MakerBondPaired {
		if len(d.Locks) != 2 {
			return nil, errors.New("missing paired maker deposit")
		}
		spend, err := a.pairedPenalty(t, d, d.Locks[0])
		if err != nil {
			return nil, err
		}
		return a.signBondSpend(ctx, *spend, d.FundingDeadline)
	}
	outs, err := penaltyOutputs(t, d)
	if err != nil {
		return nil, err
	}
	return a.prepareTimedBond(ctx, t, d, outs)
}

var errPairedApproval = errors.New("missing or invalid seller authorization for paired timeout")

// A paired deposit has no offer timeout leaf. Before moving a buyer's
// deposit, require the seller's signatures for BOTH the unchanged taker
// return and the exact penalty on the replacement deposit.
func (a *Authority) ValidatePairedTimeout(t wire.Trade, d TradeDetails, lock Lock) error {
	_, err := a.pairedPenalty(t, d, lock)
	return err
}

func (a *Authority) pairedPenalty(t wire.Trade, d TradeDetails, lock Lock) (*Submission, error) {
	if d.Arbiter != a.PublicKey || len(d.Locks) != EscrowLockCount || !authorizedPenalty(t, d) {
		return nil, errors.New("invalid paired timeout terms")
	}
	RecordPairing(&d, lock)
	if !d.pairedBuyer(t) || lock.Txid != d.OfflinePairing.Operation || lock.Vout != 0 || !validEscrows(t, d, d.Locks) {
		return nil, errors.New("paired timeout deposit differs")
	}
	return a.checkPairedPenalty(t, d)
}

// A joint take must supply the same timeout protection before its funding
// is signed. Execution still requires the independent match stamp above.
func (a *Authority) checkPairedPenalty(t wire.Trade, d TradeDetails) (*Submission, error) {
	consent, _ := timeoutConsents(t, d, d.Locks)
	if !signedTimeout(consent) {
		return nil, errPairedApproval
	}
	p, err := DecodeTradePayload(d.TakerConsent.Command.Payload)
	if err != nil {
		return nil, err
	}
	if p.PairedPenalty == nil {
		return nil, errPairedApproval
	}
	outs, err := penaltyOutputs(t, d)
	if err != nil {
		return nil, err
	}
	d.Outcome, d.Locks = "early_refund", d.Locks[:1]
	if err := validatePayout(t, d, *p.PairedPenalty, a.CheckpointScript, outs, "seller", d.Taker.Key); err != nil {
		return nil, errors.Join(errPairedApproval, err)
	}
	return p.PairedPenalty, nil
}

func penaltyOutputs(t wire.Trade, d TradeDetails) ([]*btcwire.TxOut, error) {
	compensation, platform, change, err := makerPenaltyAmounts(t)
	if err != nil {
		return nil, err
	}
	var outs []*btcwire.TxOut
	for _, part := range []struct {
		address string
		amount  int64
	}{{d.Taker.Address, compensation}, {d.FeeAddress, platform}, {d.Maker.Address, change}} {
		if part.amount == 0 {
			continue
		}
		script, err := AddressScript(part.address, d.Operator)
		if err != nil {
			return nil, err
		}
		outs = append(outs, btcwire.NewTxOut(part.amount, script))
	}
	return outs, nil
}

func (a *Authority) CheckExpiredReturn(t wire.Trade, d TradeDetails, now int64) error {
	if d.Arbiter != a.PublicKey || t.State != "listed" && t.State != "paused" || !OfferExpired(d, now) || now < d.LatestMatchAt+d.DirectFunding.FundingWindow || t.Taker != nil || d.Taker != nil || d.MakerBondPaired || d.Outcome != "" || len(d.Locks) != 1 || len(d.Funding) != 0 ||
		!authorizedMakerBond(t, d) {
		return errors.New("expired offer return differs from authorized deposit")
	}
	return nil
}

func (a *Authority) PrepareExpiredReturn(ctx context.Context, t wire.Trade, d TradeDetails, now int64) (*MakerPenalty, error) {
	if err := a.CheckExpiredReturn(t, d, now); err != nil {
		return nil, err
	}
	pk, err := AddressScript(d.Maker.Address, d.Operator)
	if err != nil {
		return nil, err
	}
	return a.prepareTimedBond(ctx, t, d, []*btcwire.TxOut{btcwire.NewTxOut(Bond(t, "maker_bond"), pk)})
}

func (a *Authority) prepareTimedBond(ctx context.Context, t wire.Trade, d TradeDetails, outs []*btcwire.TxOut) (*MakerPenalty, error) {
	var bond *Lock
	for i := range d.Locks {
		if d.Locks[i].Role == "maker_bond" {
			if bond != nil {
				return nil, errors.New("duplicate maker bond")
			}
			bond = &d.Locks[i]
		}
	}
	contract, err := Contract(t, d, "maker_bond")
	if err != nil {
		return nil, err
	}
	pk, err := ContractScript(t, d, "maker_bond")
	if err != nil || bond == nil || bond.Value != Bond(t, "maker_bond") || hex.EncodeToString(pk) != bond.Script {
		return nil, errors.New("maker bond differs from the signed offer")
	}
	scripts, err := contract.Encode()
	if err != nil {
		return nil, err
	}
	_, tree, err := contract.TapTree()
	if err != nil {
		return nil, err
	}
	if len(contract.Closures) <= offerTimeoutPath {
		return nil, errors.New("missing publication timeout")
	}
	leaf, err := contract.Closures[offerTimeoutPath].Script()
	if err != nil {
		return nil, err
	}
	proof, err := tree.GetTaprootMerkleProof(txscript.NewBaseTapLeaf(leaf).TapHash())
	if err != nil {
		return nil, err
	}
	ctrl, err := txscript.ParseControlBlock(proof.ControlBlock)
	if err != nil {
		return nil, err
	}
	hash, err := chainhash.NewHashFromStr(bond.Txid)
	if err != nil {
		return nil, err
	}
	point := btcwire.NewOutPoint(hash, bond.Vout)
	checkpointScript, err := hex.DecodeString(a.CheckpointScript)
	if err != nil {
		return nil, err
	}
	tx, cps, err := offchain.BuildTxs([]offchain.VtxoInput{{Outpoint: point, Amount: bond.Value, Tapscript: &waddrmgr.Tapscript{ControlBlock: ctrl, RevealedScript: leaf}, RevealedTapscripts: scripts}}, outs, checkpointScript)
	if err != nil {
		return nil, err
	}
	cp, err := cps[0].B64Encode()
	if err != nil {
		return nil, err
	}
	query, err := intent.New(`{"type":"get-pending-tx","expire_at":0}`, []intent.Input{{OutPoint: point, WitnessUtxo: cps[0].Inputs[0].WitnessUtxo, Sequence: btcwire.MaxTxInSequenceNum - 1}}, nil)
	if err != nil {
		return nil, err
	}
	for i := range query.Inputs {
		query.Inputs[i].TaprootLeafScript = cps[0].Inputs[0].TaprootLeafScript
	}
	query.Inputs[1].Unknowns = cps[0].Inputs[0].Unknowns
	if d.OfflinePairing != nil {
		policy, err := offlinePolicy(t, d)
		if err != nil {
			return nil, err
		}
		field := &psbt.Unknown{Key: offlineTweakKey, Value: offlineScriptHash(policy.program)}
		tx.Inputs[0].Unknowns = append(tx.Inputs[0].Unknowns, field)
		query.Inputs[1].Unknowns = append(query.Inputs[1].Unknowns, field)
	}
	arkTx, err := tx.B64Encode()
	if err != nil {
		return nil, err
	}
	encoded, err := query.B64Encode()
	if err != nil {
		return nil, err
	}
	querySig, err := a.Identity.SignTransaction(ctx, encoded, nil)
	if err != nil {
		return nil, err
	}
	signed, err := a.Identity.SignTransaction(ctx, arkTx, nil)
	if err != nil {
		return nil, err
	}
	return &MakerPenalty{At: d.LatestMatchAt + d.DirectFunding.FundingWindow, Operation: tx.UnsignedTx.TxID(), ArkTx: signed, Checkpoint: cp, Proof: querySig}, nil
}

// Only release the checkpoint signature after binding the operator reply to
// the frozen input, destinations and signing leaves.
func (a *Authority) FinishMakerPenalty(ctx context.Context, p MakerPenalty, final string, checkpoints []string) (string, error) {
	expected, err := ParsePSBT(p.ArkTx)
	if err != nil {
		return "", err
	}
	actual, err := ParsePSBT(final)
	if err != nil {
		return "", err
	}
	if err = VerifyPreparedTransaction(actual, expected); err != nil {
		return "", err
	}
	if len(checkpoints) != 1 {
		return "", errors.New("expected one maker checkpoint")
	}
	cp, err := ParsePSBT(checkpoints[0])
	if err != nil {
		return "", err
	}
	original, err := ParsePSBT(p.Checkpoint)
	if err != nil {
		return "", err
	}
	if len(cp.Inputs) != 1 || len(original.Inputs) != 1 {
		return "", errors.New("expected one maker checkpoint input")
	}
	// Pending replies may contain only the operator share. Restore the maker's
	// retained signature before verifying the entire packet.
	for _, retained := range original.Inputs[0].TaprootScriptSpendSig {
		found := false
		for _, returned := range cp.Inputs[0].TaprootScriptSpendSig {
			if bytes.Equal(returned.XOnlyPubKey, retained.XOnlyPubKey) && bytes.Equal(returned.LeafHash, retained.LeafHash) {
				found = true
				break
			}
		}
		if !found {
			cp.Inputs[0].TaprootScriptSpendSig = append(cp.Inputs[0].TaprootScriptSpendSig, retained)
		}
	}
	if err = VerifyPreparedTransaction(cp, original, a.PublicKey); err != nil {
		return "", err
	}
	// Sign our original packet with only the verified operator signatures added.
	original.Inputs[0].TaprootScriptSpendSig = cp.Inputs[0].TaprootScriptSpendSig

	encoded, err := original.B64Encode()
	if err != nil {
		return "", err
	}
	signed, err := a.Identity.SignTransaction(ctx, encoded, nil)
	if err != nil {
		return "", err
	}
	return signed, VerifyFinalCheckpoints([]string{signed}, []string{p.Checkpoint})
}

// PrepareRollover authorizes the old bond exclusively to the next maker contract.
func (a *Authority) PrepareRollover(ctx context.Context, old wire.Trade, d TradeDetails, next wire.Trade, fresh TradeDetails, p Submission) (*MakerPenalty, error) {
	if old.Maker != next.Maker || !sameEconomics(old.Economics, next.Economics) || old.Taker != nil || d.Taker != nil || d.MakerBondPaired || d.Arbiter != a.PublicKey || fresh.Arbiter != d.Arbiter || fresh.Operator != d.Operator || len(d.Locks) != 1 || d.Locks[0].Role != "maker_bond" || d.Locks[0].Value != Bond(old, "maker_bond") || Bond(old, "maker_bond") != Bond(next, "maker_bond") {
		return nil, errors.New("renewal changes the locked deposit")
	}
	script, err := ContractScript(next, fresh, "maker_bond")
	if err != nil {
		return nil, err
	}
	if err = validatePayout(old, d, p, a.CheckpointScript, []*btcwire.TxOut{btcwire.NewTxOut(d.Locks[0].Value, script)}, "", d.Maker.Key); err != nil {
		return nil, err
	}
	return a.signBondSpend(ctx, p, 0)
}

// Keep the checkpoint share back until the operator's response is verified.
func (a *Authority) signBondSpend(ctx context.Context, p Submission, at int64) (*MakerPenalty, error) {
	tx, err := ParsePSBT(p.SignedArkTx)
	if err != nil {
		return nil, err
	}
	signed, err := a.Identity.SignTransaction(ctx, p.SignedArkTx, nil)
	if err != nil {
		return nil, err
	}
	proof, err := a.Identity.SignTransaction(ctx, p.PendingProof, nil)
	if err != nil {
		return nil, err
	}
	return &MakerPenalty{At: at, Operation: tx.UnsignedTx.TxHash().String(), ArkTx: signed, Checkpoint: p.CheckpointTxs[0], Proof: proof}, nil
}
