package market

import (
	"arket/server/internal/deployment"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"sort"
	"strconv"
	"time"

	"arket/server/internal/wire"
	"github.com/arkade-os/arkd/pkg/ark-lib/intent"
	"github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"github.com/btcsuite/btcd/txscript"
	btcwire "github.com/btcsuite/btcd/wire"
)

type DisputeRefresh struct {
	NextSigner string        `json:"nextSigner,omitempty"`
	Queue      *RenewalQueue `json:"queue,omitempty"`
	Proof      string        `json:"proof"`
	Message    string        `json:"message"`
	Forfeits   []string      `json:"forfeits"`
	FeeSats    int64         `json:"feeSats,omitempty"`
}

// SponsorInput identifies the same fee coin for Ark observation and SQL
// reservation. The registration proof precedes the two escrow contributions.
func (r DisputeRefresh) SponsorInput() (btcwire.OutPoint, *btcwire.TxOut, error) {
	const sponsor = 1 + EscrowLockCount
	proof, err := ParsePSBT(r.Proof)
	if err != nil || r.FeeSats <= 0 || len(proof.Inputs) != sponsor+1 || proof.Inputs[sponsor].WitnessUtxo == nil {
		return btcwire.OutPoint{}, nil, errors.New("missing exact renewal sponsor")
	}
	return proof.UnsignedTx.TxIn[sponsor].PreviousOutPoint, proof.Inputs[sponsor].WitnessUtxo, nil
}

type EscrowRenewalRecord struct {
	Consent wire.SignedTradeCommand `json:"consent"`
	Proof   DisputeRefreshProof     `json:"proof"`
}

type DisputeRefreshProof struct {
	CommitmentTxid string `json:"commitmentTxid"`
	Locks          []Lock `json:"locks"`
	RefreshedAt    int64  `json:"refreshedAt"`
	Signature      string `json:"signature"`
}

const defaultForfeitScriptHex = deployment.ForfeitScript

// Rulings are BIP340 signatures by the pinned arbiter, using the SDK's public
// message signer. Persona commands remain Ed25519; the domains cannot alias.
func VerifyArbiter(s wire.SignedTradeCommand, key string) bool {
	if s.Command.Actor != key || !ValidateTradeCommand(s.Command) {
		return false
	}
	pub, e := Key(key)
	if e != nil {
		return false
	}
	raw, e := hex.DecodeString(s.Signature)
	if e != nil {
		return false
	}
	sig, e := schnorr.ParseSignature(raw)
	if e != nil {
		return false
	}
	digest := sha256.Sum256(TradeCommandBytes(s.Command))
	return sig.Verify(digest[:], pub)
}
func EvidenceIDs(d TradeDetails) []string {
	ids := []string{}
	for _, signed := range d.Evidence {
		ids = append(ids, signed.Command.CommandId)
	}
	sort.Strings(ids)
	return ids
}

// StatementsPending applies only to disputes opened with a response window.
// Each participant can close their own side by submitting one statement.
func StatementsPending(d TradeDetails, now int64) bool {
	if d.StatementDeadline <= 0 || now >= d.StatementDeadline {
		return false
	}
	return d.Taker == nil || d.Maker.Actor == d.Taker.Actor ||
		d.Evidence[d.Maker.Actor].Command.CommandId == "" || d.Evidence[d.Taker.Actor].Command.CommandId == ""
}

// Financial checkpoints deliberately omit evidence ciphertext. The signed
// list still binds the review, including an explicit empty list and the exact
// elapsed deadline if neither trader submitted a statement.
func validStatementRecord(d TradeDetails, p TradePayload, now int64) bool {
	if !p.Reviewed || p.EvidenceIDs == nil {
		return false
	}
	if len(p.EvidenceIDs) == 0 {
		return len(d.Evidence) == 0 && d.StatementDeadline > 0 &&
			p.NoStatementsAt == d.StatementDeadline && now >= d.StatementDeadline
	}
	return p.NoStatementsAt == 0 && (len(d.Evidence) == 0 || slices.Equal(p.EvidenceIDs, EvidenceIDs(d))) &&
		(d.StatementDeadline <= now || len(p.EvidenceIDs) == 2 && p.EvidenceIDs[0] != p.EvidenceIDs[1])
}

// RulingStatementsValid checks a new decision against the complete live case.
// The store repeats this check after locking the trade and sampling its clock.
func RulingStatementsValid(d TradeDetails, p TradePayload, now int64) bool {
	return !StatementsPending(d, now) && len(d.Evidence) == len(p.EvidenceIDs) && validStatementRecord(d, p, now)
}

// A renewed escrow keeps the same dispute and statement review. Check the
// original signed decision even when only the financial checkpoint survives.
func priorRulingReview(t wire.Trade, d TradeDetails, now int64) (TradePayload, bool) {
	var p TradePayload
	if d.Dispute == nil || d.PriorRuling == nil || !VerifyArbiter(*d.PriorRuling, d.Arbiter) {
		return p, false
	}
	c := d.PriorRuling.Command
	valid := c.Action == "ruling" && c.TradeId == t.Id && json.Unmarshal([]byte(c.Payload), &p) == nil &&
		p.Generation == d.Generation && p.Dispute == d.Dispute.Command.CommandId && validStatementRecord(d, p, now)
	return p, valid
}

func Executor(d TradeDetails) string {
	if d.Outcome == "dispute" || d.Outcome == "early_refund" {
		return d.Executor
	}
	return "seller"
}
func PayoutPeer(d TradeDetails) string {
	if Executor(d) == "buyer" {
		return "seller"
	}
	return "buyer"
}

func RulingApproved(t wire.Trade, d TradeDetails, s Submission) error {
	if !d.MakerBondPaired || !validEscrows(t, d, d.Locks) || d.Outcome != "dispute" || d.Ruling == nil || d.Dispute == nil || !VerifyArbiter(*d.Ruling, d.Arbiter) {
		return errors.New("missing exact arbiter ruling")
	}
	opening := d.Dispute.Command
	var opened TradePayload
	if opening.Action != "dispute" || opening.TradeId != t.Id || Role(t, opening.Actor) == "" || !ValidateTradeCommand(opening) || !Verify(opening.Actor, d.Dispute.Signature, TradeCommandBytes(opening)) || json.Unmarshal([]byte(opening.Payload), &opened) != nil || opened.Generation != d.Generation || len(opened.Locks) != EscrowLockCount || !slices.Contains([]string{"matched", "funded", "payment_sent", "cancelling"}, opened.PreviousState) {
		return errors.New("invalid exact dispute opening")
	}
	if opened.Refresh != nil {
		if err := ValidateDisputeRefresh(t, d, opened.Locks, opening.Actor, *opened.Refresh); err != nil {
			return err
		}
	}
	if d.RefreshProof != nil {
		if err := VerifyDisputeRefreshProof(t, d, opened.Locks, opened.Refresh); err != nil {
			return err
		}
	} else if len(d.DisputeRotations) > 0 || !slices.Equal(opened.Locks, d.Locks) {
		return errors.New("invalid exact dispute opening")
	}
	c := d.Ruling.Command
	var p TradePayload
	now := time.Now().Unix()
	if c.Action != "ruling" || c.TradeId != t.Id || json.Unmarshal([]byte(c.Payload), &p) != nil || p.Executor != "" || p.Payout != nil || p.Generation != d.Generation || p.Dispute != d.Dispute.Command.CommandId || p.PenaltySats != "0" || !validStatementRecord(d, p, now) {
		return errors.New("ruling changes trade, generation, allocation, fee or evidence")
	}
	if d.PriorRuling != nil {
		prior, ok := priorRulingReview(t, d, now)
		if !ok || prior.NoStatementsAt != p.NoStatementsAt || !slices.Equal(prior.EvidenceIDs, p.EvidenceIDs) {
			return errors.New("renewed ruling changed the original statement review")
		}
	}
	if t.PolicyId != PolicyID || !d.MakerBondPaired || !PermittedApprover(p.Approvers, d.Executor) || p.Approvers != d.Approvers || d.Allocation == nil || p.Allocation == nil || !slices.Equal(*d.Allocation, *p.Allocation) {
		return errors.New("ruling changes its contribution matrix or permitted traders")
	}
	roles := ApproverRoles(p.Approvers)
	if len(p.Bundles) != len(roles) {
		return errors.New("ruling must bind every permitted branch")
	}
	for _, role := range roles {
		if _, ok := p.Bundles[role]; !ok {
			return errors.New("ruling branch missing")
		}
	}
	amounts, e := AllocateContributions(t, *d.Allocation)
	if e != nil || p.FeeSats != strconv.FormatInt(amounts[2], 10) {
		return errors.New("platform dispute fee differs from contribution allocation")
	}
	approved := p.Bundles[d.Executor]
	// Evidence ciphertext itself stays outside financial backups. The arbiter's
	// signed ordered IDs bind what was reviewed; exact PSBTs bind all inputs,
	// recipients, amounts, scripts and fees independently of display history.
	left := append([]string{approved.SignedArkTx, approved.PendingProof}, approved.CheckpointTxs...)
	right := append([]string{s.SignedArkTx, s.PendingProof}, s.CheckpointTxs...)
	if len(left) != len(right) {
		return errors.New("ruling checkpoint set differs")
	}
	for i, raw := range left {
		a, e := ParsePSBT(raw)
		if e != nil {
			return e
		}
		b, e := ParsePSBT(right[i])
		if e != nil {
			return e
		}
		if a.UnsignedTx.TxHash() != b.UnsignedTx.TxHash() {
			return errors.New("ruling transaction differs")
		}
	}
	return nil
}
func RulingConsent(t wire.Trade, d TradeDetails, role string) bool {
	person := Person(t, d, role)
	signed, ok := d.RulingConsents[person.Actor]
	if !ok || d.Ruling == nil || role != d.Executor || VerifyRulingSelection(t, d) != nil || signed.Command.Actor != person.Actor || signed.Command.Action != "accept_ruling" || signed.Command.TradeId != t.Id || !ValidateTradeCommand(signed.Command) || !Verify(person.Actor, signed.Signature, TradeCommandBytes(signed.Command)) {
		return false
	}
	var p TradePayload
	return json.Unmarshal([]byte(signed.Command.Payload), &p) == nil && p.Generation == d.Generation && p.Ruling == d.Ruling.Command.CommandId && p.RulingDigest == RulingDigest(*d.Ruling) && p.Executor == role
}

func RulingUsesBitcoin(t wire.Trade, d TradeDetails) bool {
	if d.Executor == "" {
		return false
	}
	var p TradePayload
	return json.Unmarshal([]byte(d.RulingConsents[Person(t, d, d.Executor).Actor].Command.Payload), &p) == nil && p.BitcoinSelection && RulingConsent(t, d, d.Executor)
}

func RulingDigest(signed wire.SignedTradeCommand) string {
	raw, err := hex.DecodeString(signed.Signature)
	if err != nil {
		return ""
	}
	digest := sha256.Sum256(append(TradeCommandBytes(signed.Command), raw...))
	return hex.EncodeToString(digest[:])
}

func ApproverRoles(choice string) []string {
	switch choice {
	case "buyer":
		return []string{"buyer"}
	case "seller":
		return []string{"seller"}
	case "either":
		return []string{"buyer", "seller"}
	}
	return nil
}
func PermittedApprover(choice, role string) bool { return slices.Contains(ApproverRoles(choice), role) }
func ValidateRuling(t wire.Trade, d TradeDetails, checkpoint string) error {
	if d.Ruling == nil {
		return errors.New("missing ruling")
	}
	var p TradePayload
	if json.Unmarshal([]byte(d.Ruling.Command.Payload), &p) != nil || len(ApproverRoles(p.Approvers)) == 0 {
		return errors.New("invalid permitted traders")
	}
	for _, role := range ApproverRoles(p.Approvers) {
		branch := d
		branch.Executor = role
		bundle, ok := p.Bundles[role]
		if !ok {
			return errors.New("missing role-specific payout")
		}
		if err := RulingApproved(t, branch, bundle); err != nil {
			return err
		}
		if err := ValidatePayout(t, branch, bundle, checkpoint, d.Arbiter); err != nil {
			return err
		}
	}
	return nil
}

// The coordinator attests which consent won its existing SQL transition.
// A valid but unaccepted participant signature cannot elect another branch.
type RulingSelection struct {
	ConsentDigest string `json:"consentDigest"`
	Signature     string `json:"signature"`
}

func RulingSelectionBytes(t wire.Trade, d TradeDetails, p RulingSelection) []byte {
	return []byte("arket.ruling-selection.v1|" + Coordinator + "|" + Network + "|" + PolicyID + "|" + t.Id + "|" + d.Generation + "|" + RulingDigest(*d.Ruling) + "|" + d.Executor + "|" + p.ConsentDigest)
}
func (a *Authority) SelectRuling(ctx context.Context, t wire.Trade, d TradeDetails, consent wire.SignedTradeCommand) (*RulingSelection, error) {
	p := &RulingSelection{ConsentDigest: RulingDigest(consent)}
	signature, err := a.signMessage(ctx, RulingSelectionBytes(t, d, *p))
	p.Signature = signature
	return p, err
}
func VerifyRulingSelection(t wire.Trade, d TradeDetails) error {
	invalid := errors.New("ruling selection is not authenticated")
	if d.Ruling == nil || d.RulingSelection == nil || !PermittedApprover(d.Approvers, d.Executor) {
		return invalid
	}
	claim, ok := d.RulingConsents[Person(t, d, d.Executor).Actor]
	if !ok || d.RulingSelection.ConsentDigest != RulingDigest(claim) {
		return invalid
	}
	key, err := Key(d.Arbiter)
	if err != nil {
		return invalid
	}
	raw, err := hex.DecodeString(d.RulingSelection.Signature)
	if err != nil {
		return invalid
	}
	signature, err := schnorr.ParseSignature(raw)
	if err != nil {
		return invalid
	}
	digest := sha256.Sum256(RulingSelectionBytes(t, d, *d.RulingSelection))
	if !signature.Verify(digest[:], key) {
		return invalid
	}
	return nil
}

func ValidateDisputeRefresh(t wire.Trade, d TradeDetails, locks []Lock, actor string, refresh DisputeRefresh, required ...string) error {
	if refresh.FeeSats != 0 {
		return errors.New("this escrow authorization requires a free batch")
	}
	return validateDisputeRefresh(t, d, locks, actor, refresh, required...)
}

func ValidateSponsoredDisputeRefresh(t wire.Trade, d TradeDetails, locks []Lock, actor string, refresh DisputeRefresh, required ...string) error {
	if refresh.FeeSats <= 0 {
		return errors.New("sponsored renewal requires an exact positive fee")
	}
	return validateDisputeRefresh(t, d, locks, actor, refresh, required...)
}

func validateDisputeRefresh(t wire.Trade, d TradeDetails, locks []Lock, actor string, refresh DisputeRefresh, required ...string) error {
	role := Role(t, actor)
	count := len(locks)
	withdrawal := d.Outcome == "withdrawal"
	var outputs []*btcwire.TxOut
	if withdrawal {
		var err error
		outputs, err = PayoutOutputs(t, d)
		if err != nil || actor != t.Maker || count != 1 || d.MakerBondPaired || !slices.Equal(locks, d.Locks) {
			return errors.New("batch withdrawal requires the exact unmatched maker bond")
		}
	} else if d.Outcome == "take_return" {
		if d.Taker == nil || actor != d.Taker.Actor || !slices.Equal(locks, d.Locks) {
			return errors.New("batch requires the original taker")
		}
		var err error
		outputs, err = takeReturnOutputs(t, d)
		if err != nil {
			return err
		}
	} else if d.Outcome == "early_refund" {
		early := d.EarlyCancellation
		if early == nil || role != d.Executor || !slices.Equal(locks, d.Locks) {
			return errors.New("batch return requires the independent contributor")
		}
		if early.MakerTimeout {
			if d.MakerBondPaired || t.State != "refunding" || t.Taker == nil || actor != *t.Taker || actor != early.Consent.Command.Actor || !authorizedPenalty(t, d) {
				return errors.New("timeout batch requires the original unpaired taker")
			}
		} else if actor == early.Consent.Command.Actor {
			return errors.New("a cancellation penalty cannot be bypassed in a batch")
		}
		var err error
		outputs, err = earlyReturnOutputs(t, d)
		if err != nil || len(outputs) != 1 {
			return errors.New("batch return requires one exact wallet output")
		}
	} else if !d.MakerBondPaired || (role != "buyer" && role != "seller") {
		return errors.New("dispute refresh requires a paired participant and two locks")
	}
	d.Locks = locks
	var replacements []Lock
	if outputs == nil {
		var err error
		replacements, err = RenewalLocks(t, d, refresh.NextSigner)
		if err != nil {
			return err
		}
	} else if refresh.NextSigner != "" {
		return errors.New("returns cannot change the escrow signer")
	}
	sponsored := refresh.FeeSats > 0
	batchSize := count
	if sponsored {
		batchSize++
	}
	if t.PolicyId != PolicyID || refresh.FeeSats < 0 || sponsored && outputs != nil || len(refresh.Forfeits) != batchSize {
		return errors.New("invalid escrow batch authorization")
	}
	wantMessage := `{"type":"register","onchain_output_indexes":[],"valid_at":0,"expire_at":0,"cosigners_public_keys":["02` + d.Arbiter + `"]}`
	if refresh.Message != wantMessage {
		return errors.New("dispute refresh register message differs")
	}
	outputCount := batchSize
	if outputs != nil {
		outputCount = len(outputs)
	}
	proof, err := ParsePSBT(refresh.Proof)
	if err != nil || !matchesIntentProof(proof, batchSize, outputCount) {
		return errors.New("dispute refresh proof differs")
	}
	requiredKeys := append([]string{Person(t, d, role).Key}, required...)
	skip := []string{d.EscrowSigner()}
	if sponsored && refresh.NextSigner != "" {
		skip = append(skip, refresh.NextSigner)
	}
	if !slices.Contains(requiredKeys, d.Arbiter) {
		skip = append(skip, d.Arbiter)
	}
	for _, person := range []Participant{d.Maker, Person(t, d, "buyer"), Person(t, d, "seller")} {
		if person.Key != "" && !slices.Contains(requiredKeys, person.Key) {
			skip = append(skip, person.Key)
		}
	}
	var skipKeys []*btcec.PublicKey
	for _, s := range skip {
		k, e := Key(s)
		if e != nil {
			return e
		}
		skipKeys = append(skipKeys, k)
	}
	for i, locked := range locks {
		contract, e := Contract(t, d, locked.Role)
		if e != nil {
			return e
		}
		wantLeaf, e := contract.Closures[paymentPath(d, locked.Role, role)].Script()
		if e != nil {
			return e
		}
		in := proof.Inputs[i+1]
		point := proof.UnsignedTx.TxIn[i+1].PreviousOutPoint
		if point.Hash.String() != locked.Txid || point.Index != locked.Vout || in.WitnessUtxo.Value != locked.Value ||
			hex.EncodeToString(in.WitnessUtxo.PkScript) != locked.Script || !bytes.Equal(in.TaprootLeafScript[0].Script, wantLeaf) {
			return errors.New("dispute refresh proof input differs")
		}
		if outputs == nil {
			out := proof.UnsignedTx.TxOut[i]
			if out.Value != locked.Value || hex.EncodeToString(out.PkScript) != replacements[i].Script {
				return errors.New("escrow batch proof output differs")
			}
		}
		forfeit, e := ParsePSBT(refresh.Forfeits[i])
		if e != nil || forfeit.UnsignedTx.Version != 3 || forfeit.UnsignedTx.LockTime != 0 || len(forfeit.Inputs) != 1 || len(forfeit.UnsignedTx.TxOut) != 2 {
			return errors.New("dispute refresh forfeit transaction differs")
		}
		fPoint := forfeit.UnsignedTx.TxIn[0].PreviousOutPoint
		fIn := forfeit.Inputs[0]
		wantSighash := txscript.SigHashAll | txscript.SigHashAnyOneCanPay
		if fPoint.Hash.String() != locked.Txid || fPoint.Index != locked.Vout || forfeit.UnsignedTx.TxIn[0].Sequence != btcwire.MaxTxInSequenceNum ||
			fIn.WitnessUtxo == nil || fIn.WitnessUtxo.Value != locked.Value || hex.EncodeToString(fIn.WitnessUtxo.PkScript) != locked.Script ||
			fIn.SighashType != wantSighash || len(fIn.TaprootLeafScript) != 1 || fIn.TaprootLeafScript[0].LeafVersion != txscript.BaseLeafVersion ||
			!bytes.Equal(fIn.TaprootLeafScript[0].Script, wantLeaf) || len(fIn.TaprootScriptSpendSig) == 0 {
			return errors.New("dispute refresh forfeit input differs")
		}
		for _, sig := range fIn.TaprootScriptSpendSig {
			if sig.SigHash != wantSighash {
				return errors.New("dispute refresh forfeit sighash differs")
			}
		}
		if forfeit.UnsignedTx.TxOut[0].Value != locked.Value+330 || hex.EncodeToString(forfeit.UnsignedTx.TxOut[0].PkScript) != defaultForfeitScriptHex || forfeit.UnsignedTx.TxOut[1].Value != 0 || !bytes.Equal(forfeit.UnsignedTx.TxOut[1].PkScript, []byte{0x51, 0x02, 0x4e, 0x73}) {
			return errors.New("dispute refresh forfeit output differs")
		}
		if _, e := script.VerifyTapscriptSigs(forfeit, txscript.NewMultiPrevOutFetcher(map[btcwire.OutPoint]*btcwire.TxOut{fPoint: fIn.WitnessUtxo}), script.WithSkipPublicKeys(skipKeys...)); e != nil {
			return e
		}
	}
	for i, expected := range outputs {
		out := proof.UnsignedTx.TxOut[i]
		if out.Value != expected.Value || !bytes.Equal(out.PkScript, expected.PkScript) {
			return errors.New("escrow batch payout differs")
		}
	}
	if sponsored {
		if err := validateSponsoredRenewalInput(d, locks, refresh, proof, count); err != nil {
			return err
		}
	}
	if err := intent.Verify(refresh.Proof, refresh.Message, skipKeys); err != nil {
		return err
	}
	if outputs != nil {
		if refresh.Queue != nil {
			return errors.New("return cannot authorize renewal cleanup")
		}
		return nil
	}
	proofs, err := refresh.Queue.queueProofs(proof, requiredKeys[0])
	if err != nil {
		return err
	}
	arbiter, err := Key(d.Arbiter)
	if err != nil {
		return err
	}
	return proofs.verify(skipKeys[0], arbiter)
}

func validateSponsoredRenewalInput(d TradeDetails, locks []Lock, refresh DisputeRefresh, proof *psbt.Packet, index int) error {
	in := proof.Inputs[index+1]
	point := proof.UnsignedTx.TxIn[index+1].PreviousOutPoint
	change := proof.UnsignedTx.TxOut[index]
	if in.WitnessUtxo.Value <= refresh.FeeSats ||
		change.Value != in.WitnessUtxo.Value-refresh.FeeSats || change.Value < 330 ||
		txscript.GetScriptClass(in.WitnessUtxo.PkScript) != txscript.WitnessV1TaprootTy ||
		!bytes.Equal(change.PkScript, in.WitnessUtxo.PkScript) || len(in.TaprootScriptSpendSig) != 1 {
		return errors.New("sponsored renewal changes the approved fee input or wallet change")
	}
	for _, lock := range locks {
		if point.Hash.String() == lock.Txid && point.Index == lock.Vout {
			return errors.New("an escrow contribution cannot fund its own renewal fee")
		}
	}
	var closure script.MultisigClosure
	ok, err := closure.Decode(in.TaprootLeafScript[0].Script)
	sponsorSigner := d.EscrowSigner()
	if refresh.NextSigner != "" {
		sponsorSigner = refresh.NextSigner
	}
	operator, operatorErr := Key(sponsorSigner)
	if err != nil || !ok || len(closure.PubKeys) != 2 || operatorErr != nil {
		return errors.New("sponsor must use a wallet cooperative leaf")
	}
	owner := in.TaprootScriptSpendSig[0].XOnlyPubKey
	operatorKey := schnorr.SerializePubKey(operator)
	if bytes.Equal(owner, operatorKey) || !slices.ContainsFunc(closure.PubKeys, func(key *btcec.PublicKey) bool {
		return bytes.Equal(schnorr.SerializePubKey(key), owner)
	}) || !slices.ContainsFunc(closure.PubKeys, func(key *btcec.PublicKey) bool {
		return bytes.Equal(schnorr.SerializePubKey(key), operatorKey)
	}) {
		return errors.New("sponsor proof needs the wallet owner's signature")
	}
	// Verify the sponsor signature independently of the escrow's skipped
	// peer and arbiter keys. The provider later supplies only its signature.
	forfeit, err := ParsePSBT(refresh.Forfeits[index])
	if err != nil || forfeit.UnsignedTx.Version != 3 || forfeit.UnsignedTx.LockTime != 0 ||
		len(forfeit.Inputs) != 1 || len(forfeit.UnsignedTx.TxOut) != 2 ||
		forfeit.UnsignedTx.TxIn[0].PreviousOutPoint != point || forfeit.UnsignedTx.TxIn[0].Sequence != btcwire.MaxTxInSequenceNum {
		return errors.New("sponsor forfeit transaction differs")
	}
	fin := forfeit.Inputs[0]
	const sighash = txscript.SigHashAll | txscript.SigHashAnyOneCanPay
	if fin.WitnessUtxo == nil || fin.WitnessUtxo.Value != in.WitnessUtxo.Value ||
		!bytes.Equal(fin.WitnessUtxo.PkScript, in.WitnessUtxo.PkScript) || fin.SighashType != sighash ||
		len(fin.TaprootLeafScript) != 1 || fin.TaprootLeafScript[0].LeafVersion != txscript.BaseLeafVersion ||
		!bytes.Equal(fin.TaprootLeafScript[0].Script, in.TaprootLeafScript[0].Script) ||
		len(fin.TaprootScriptSpendSig) != 1 || fin.TaprootScriptSpendSig[0].SigHash != sighash ||
		!bytes.Equal(fin.TaprootScriptSpendSig[0].XOnlyPubKey, owner) ||
		forfeit.UnsignedTx.TxOut[0].Value != in.WitnessUtxo.Value+330 ||
		hex.EncodeToString(forfeit.UnsignedTx.TxOut[0].PkScript) != defaultForfeitScriptHex ||
		forfeit.UnsignedTx.TxOut[1].Value != 0 || !bytes.Equal(forfeit.UnsignedTx.TxOut[1].PkScript, []byte{0x51, 0x02, 0x4e, 0x73}) {
		return errors.New("sponsor forfeit does not bind its exact input and outputs")
	}
	_, err = script.VerifyTapscriptSigs(forfeit, txscript.NewMultiPrevOutFetcher(map[btcwire.OutPoint]*btcwire.TxOut{point: fin.WitnessUtxo}), script.WithSkipPublicKeys(operator))
	return err
}

// Renewing an accepted ruling keeps its executor reserved for fresh consent.
func PriorRulingExecutor(t wire.Trade, d TradeDetails) (string, error) {
	if d.PriorRulingConsent == nil && d.PriorRulingSelection == nil {
		return "", nil
	}
	if d.PriorRuling == nil || d.PriorRulingConsent == nil || d.PriorRulingSelection == nil {
		return "", errors.New("accepted prior ruling proof is incomplete")
	}
	consent := *d.PriorRulingConsent
	role := Role(t, consent.Command.Actor)
	prior, ok := priorRulingReview(t, d, time.Now().Unix())
	if role == "" || !ok {
		return "", errors.New("accepted prior ruling differs")
	}
	d.Ruling, d.Executor, d.Approvers = d.PriorRuling, role, prior.Approvers
	d.RulingConsents = map[string]wire.SignedTradeCommand{consent.Command.Actor: consent}
	d.RulingSelection = d.PriorRulingSelection
	if !RulingConsent(t, d, role) || RulingUsesBitcoin(t, d) {
		return "", errors.New("accepted prior ruling differs")
	}
	return role, nil
}

// AcceptedRulingRenewal admits only the selected trader's Ark payout branch.
func AcceptedRulingRenewal(t wire.Trade, d TradeDetails, actor string) bool {
	return t.State == "adjudicating" && d.Outcome == "dispute" && d.Released != nil &&
		d.Bitcoin == nil && d.Preparation == nil && Role(t, actor) == d.Executor &&
		RulingConsent(t, d, d.Executor) && !RulingUsesBitcoin(t, d) && RulingApproved(t, d, *d.Released) == nil
}

func QuietEscrow(t wire.Trade, d TradeDetails) bool {
	return d.PaymentReadyAt > 0 && d.Dispute == nil && d.ReadinessRenewal != nil && d.Outcome == "" &&
		(t.State == "funded" || t.State == "payment_sent" || t.State == "cancelling" && (d.CancellationState == "funded" || d.CancellationState == "payment_sent"))
}

// EscrowBatchConsent identifies the signed command that owns the batch receipt.
// Keep its identity after settlement, even when it no longer covers live locks.
func (d TradeDetails) EscrowBatchConsent() *wire.SignedTradeCommand {
	switch {
	case d.Outcome == "withdrawal" || d.Outcome == "early_refund" || d.Outcome == "take_return":
		return d.ReleaseConsent
	case d.Renewal != nil:
		return d.Renewal
	case d.Dispute != nil:
		return d.Dispute
	default:
		return d.ReadinessRenewal
	}
}

type EscrowRenewal struct {
	Consent *wire.SignedTradeCommand
	TradePayload
}

// CurrentEscrowRenewal pairs the signer with the payload it actually signed.
// A replacement proof consumes the original implicit approval.
func CurrentEscrowRenewal(d TradeDetails) (EscrowRenewal, bool) {
	signed := d.EscrowBatchConsent()
	if signed == nil || signed == d.ReleaseConsent || d.Renewal == nil &&
		(d.RefreshProof != nil || d.Ruling != nil || d.Dispute == nil && d.ReadinessProof != nil) {
		return EscrowRenewal{}, false
	}
	approval := EscrowRenewal{Consent: signed}
	if json.Unmarshal([]byte(signed.Command.Payload), &approval.TradePayload) != nil || approval.Refresh == nil {
		return EscrowRenewal{}, false
	}
	return approval, slices.Equal(d.Locks, approval.Locks)
}

// A retained renewal is history only when the replacement proof authenticates
// the same contributions at their new outpoints. The store checks the receipt.
func (a EscrowRenewal) ReplacedBy(t wire.Trade, d TradeDetails) bool {
	if a.Consent == nil || d.Renewal == nil || a.Consent.Command != d.Renewal.Command ||
		a.Consent.Signature != d.Renewal.Signature || d.Dispute == nil || len(a.Locks) != EscrowLockCount ||
		a.Generation != d.Generation || a.Dispute != d.Dispute.Command.CommandId {
		return false
	}
	c := a.Consent.Command
	return c.Action == "renew_escrow" && c.TradeId == t.Id && Role(t, c.Actor) != "" && ValidateTradeCommand(c) &&
		Verify(c.Actor, a.Consent.Signature, TradeCommandBytes(c)) &&
		a.Refresh != nil && verifyRefreshContinuation(t, d, a.Locks, d.RefreshProof, a.Refresh.NextSigner) == nil
}

func DisputeRefreshProofBytes(t wire.Trade, d TradeDetails, p DisputeRefreshProof) []byte {
	authority, domain := d.Dispute, "arket.dispute-refresh.v1"
	if authority == nil {
		authority, domain = d.ReadinessRenewal, "arket.readiness-refresh.v1"
		if d.Renewal != nil {
			authority = d.Renewal
		}
	}
	if authority == nil {
		return nil
	}
	b, _ := json.Marshal([]any{
		domain, Coordinator, Network, PolicyID, t.Id, d.Generation,
		authority.Command.CommandId, RulingDigest(*authority), p.CommitmentTxid, p.RefreshedAt, p.Locks,
	})
	return b
}

func VerifyDisputeRefreshProof(t wire.Trade, d TradeDetails, openedLocks []Lock, refresh *DisputeRefresh) error {
	if refresh == nil || d.Dispute == nil || len(openedLocks) != EscrowLockCount {
		return errors.New("dispute refresh proof is incomplete")
	}
	// A dispute can span multiple renewals. Only a participant-signed,
	// script-checked transition may replace the provider in the opening.
	next := refresh.NextSigner
	for i, signed := range d.DisputeRotations {
		c := signed.Command
		var p TradePayload
		if c.Action != "renew_escrow" || c.TradeId != t.Id || Role(t, c.Actor) == "" || !ValidateTradeCommand(c) ||
			!Verify(c.Actor, signed.Signature, TradeCommandBytes(c)) || json.Unmarshal([]byte(c.Payload), &p) != nil ||
			p.Generation != d.Generation || p.Dispute != d.Dispute.Command.CommandId || p.Refresh == nil ||
			p.Refresh.NextSigner == "" || len(p.Locks) != EscrowLockCount ||
			validateDisputeRefresh(t, d, p.Locks, c.Actor, *p.Refresh) != nil {
			return errors.New("invalid dispute signer change")
		}
		previous := next
		if previous == "" {
			previous = openedLocks[0].Signer
		}
		// An unexecuted opening approval can be superseded on its exact inputs.
		if previous != p.Locks[0].Signer && !(i == 0 && slices.Equal(openedLocks, p.Locks)) {
			return errors.New("dispute signer history is discontinuous")
		}
		next = p.Refresh.NextSigner
	}
	return verifyRefreshContinuation(t, d, openedLocks, d.RefreshProof, next)
}

func verifyRefreshContinuation(t wire.Trade, d TradeDetails, openedLocks []Lock, p *DisputeRefreshProof, nextSigner string) error {
	source := d
	source.Locks = openedLocks
	replacements, err := RenewalLocks(t, source, nextSigner)
	if err != nil || p == nil || !ValidKey(p.CommitmentTxid) || p.RefreshedAt <= 0 || len(p.Locks) != EscrowLockCount || !slices.Equal(p.Locks, d.Locks) {
		return errors.New("dispute refresh proof is incomplete")
	}
	leafTxid := d.Locks[0].Txid
	if !ValidKey(leafTxid) || slices.ContainsFunc(openedLocks, func(l Lock) bool { return l.Txid == leafTxid }) {
		return errors.New("dispute refresh output transaction is invalid")
	}
	for i := range openedLocks {
		want := replacements[i]
		want.Txid, want.Vout = leafTxid, uint32(i)
		if d.Locks[i] != want {
			return errors.New("dispute refresh changes an escrow contribution")
		}
	}
	key, err := Key(d.Arbiter)
	if err != nil {
		return err
	}
	raw, err := hex.DecodeString(p.Signature)
	if err != nil {
		return err
	}
	sig, err := schnorr.ParseSignature(raw)
	if err != nil {
		return err
	}
	digest := sha256.Sum256(DisputeRefreshProofBytes(t, d, *p))
	if !sig.Verify(digest[:], key) {
		return errors.New("dispute refresh proof signature is invalid")
	}
	return nil
}

func (a *Authority) SignDisputeRefresh(ctx context.Context, t wire.Trade, d TradeDetails, locks []Lock, actor string, refresh DisputeRefresh) (DisputeRefresh, *btcec.PrivateKey, error) {
	if d.Arbiter != a.PublicKey {
		return refresh, nil, errors.New("dispute refresh authority differs")
	}
	if err := validateDisputeRefresh(t, d, locks, actor, refresh); err != nil {
		return refresh, nil, err
	}
	proof, err := a.Identity.SignTransaction(ctx, refresh.Proof, nil)
	if err != nil {
		return refresh, nil, err
	}
	forfeits := make([]string, len(refresh.Forfeits))
	for i, f := range refresh.Forfeits {
		if i == len(locks) {
			forfeits[i] = f
			continue
		}
		forfeits[i], err = a.Identity.SignTransaction(ctx, f, nil)
		if err != nil {
			return refresh, nil, err
		}
	}
	signed := refresh
	signed.Proof, signed.Forfeits = proof, forfeits
	key, err := a.DisputeBatchSigner(ctx, t, d, locks, actor, signed)
	if err != nil {
		return refresh, nil, err
	}
	return signed, key, nil
}

// DisputeBatchSigner verifies the stored co-signed authorization before joining the batch.
func (a *Authority) DisputeBatchSigner(ctx context.Context, t wire.Trade, d TradeDetails, locks []Lock, actor string, signed DisputeRefresh) (*btcec.PrivateKey, error) {
	if d.Arbiter != a.PublicKey {
		return nil, errors.New("dispute refresh authority differs")
	}
	if err := validateDisputeRefresh(t, d, locks, actor, signed, d.Arbiter); err != nil {
		return nil, err
	}
	seedHex, err := a.Identity.Dump(ctx)
	if err != nil {
		return nil, err
	}
	raw, err := hex.DecodeString(seedHex)
	if err != nil || len(raw) != 32 {
		return nil, errors.New("arbiter key unavailable")
	}
	priv, pub := btcec.PrivKeyFromBytes(raw)
	clear(raw)
	if pub.SerializeCompressed()[0] == 0x03 {
		var neg btcec.ModNScalar
		neg.Set(&priv.Key).Negate()
		priv = btcec.PrivKeyFromScalar(&neg)
	}
	return priv, nil
}

func (a *Authority) SignDisputeRefreshProof(ctx context.Context, t wire.Trade, d TradeDetails, commitmentTxid string, locks []Lock, refreshedAt int64) (*DisputeRefreshProof, error) {
	p := &DisputeRefreshProof{CommitmentTxid: commitmentTxid, Locks: locks, RefreshedAt: refreshedAt}
	sig, err := a.signMessage(ctx, DisputeRefreshProofBytes(t, d, *p))
	if err != nil {
		return nil, err
	}
	p.Signature = sig
	return p, nil
}
