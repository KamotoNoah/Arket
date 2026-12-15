package ark

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"slices"
	"strings"
	"time"

	arklib "github.com/arkade-os/arkd/pkg/ark-lib"
	"github.com/arkade-os/arkd/pkg/ark-lib/arkfee"
	"github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/arkade-os/arkd/pkg/ark-lib/tree"
	"github.com/arkade-os/arkd/pkg/ark-lib/txutils"
	"github.com/arkade-os/arkd/pkg/client-lib/client"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"github.com/btcsuite/btcd/txscript"
	"github.com/btcsuite/btcd/wire"
)

type BatchIntent struct {
	Proof   string          `json:"proof"`
	Message json.RawMessage `json:"message"`
}

type BatchRequest struct {
	Kind               string            `json:"kind"`
	Intent             *BatchIntent      `json:"intent,omitempty"`
	IntentID           string            `json:"intentId,omitempty"`
	BatchID            string            `json:"batchId,omitempty"`
	Pubkey             string            `json:"pubkey,omitempty"`
	Values             map[string]string `json:"values,omitempty"`
	CommitmentTx       string            `json:"commitmentTx,omitempty"`
	SignedCommitmentTx string            `json:"signedCommitmentTx,omitempty"`
	Forfeits           []string          `json:"forfeits,omitempty"`
	Renewal            bool              `json:"renewal,omitempty"`
	Withdrawal         bool              `json:"withdrawal,omitempty"`
	SweptRecovery      bool              `json:"sweptRecovery,omitempty"`
}

type BatchClient interface {
	GetInfo(ctx context.Context) (*client.Info, error)
	RegisterIntent(ctx context.Context, proof, message string) (string, error)
	ConfirmRegistration(ctx context.Context, intentID string) error
	SubmitTreeNonces(ctx context.Context, batchId, cosignerPubkey string, nonces tree.TreeNonces) error
	SubmitTreeSignatures(ctx context.Context, batchId, cosignerPubkey string, signatures tree.TreePartialSigs) error
	SubmitSignedForfeitTxs(ctx context.Context, signedForfeitTxs []string, signedCommitmentTx string) error
	GetEventStream(ctx context.Context, topics []string) (<-chan client.BatchEventChannel, func(), error)
}

const (
	DisputeRefreshWindow = 48 * time.Hour
	escrowOutputCount    = 2 // Buyer deposit and seller deposit plus principal.
)

// The durable owner must claim the original authorization before registration and
// retain the exact candidate before releasing any signing material.
type RefreshCheckpoints struct {
	Rotation           *SignerRotation
	IntentID           string // Resume a saved registration before any signing checkpoint.
	FeeSats            int64  // Exact approved fee, funded by a third input.
	BeforeRegistration func(context.Context) error
	Registered         func(context.Context, string) error
	BeforeSigning      func(context.Context, string, string) error
	BeforeSignatures   func(context.Context) error
}

// RefreshFeeRequired reports the operator's estimated minimum before registration.
type RefreshFeeRequired struct {
	Sats int64
}

func (*RefreshFeeRequired) Error() string {
	return "the provider requires a fee to renew these escrow outputs"
}

func checkRefreshFee(config arkfee.Config, coins []types.Vtxo, recipients []*wire.TxOut, approved int64) error {
	estimator, err := arkfee.New(config)
	if err != nil {
		return err
	}
	var inputs []arkfee.OffchainInput
	var outputs []arkfee.Output
	for _, coin := range coins {
		inputs = append(inputs, (types.VtxoWithTapTree{Vtxo: coin}).ToArkFeeInput())
	}
	for _, out := range recipients {
		outputs = append(outputs, arkfee.Output{Amount: uint64(out.Value), Script: hex.EncodeToString(out.PkScript)})
	}
	fee, err := estimator.Eval(inputs, nil, outputs, nil)
	if err != nil {
		return err
	}
	sats := fee.ToSatoshis()
	if sats < 0 || fee < 0 {
		return errors.New("invalid escrow renewal fee estimate")
	}
	if sats == approved {
		return nil
	}
	return &RefreshFeeRequired{Sats: sats}
}

func (t *Transport) CheckSponsoredRenewalFee(ctx context.Context, proof *psbt.Packet, coins []types.Vtxo, approved int64, rotation *SignerRotation) error {
	return CheckSponsoredRenewalFee(ctx, t.client, proof, coins, approved, rotation)
}

func CheckSponsoredRenewalFee(ctx context.Context, provider interface {
	GetInfo(context.Context) (*client.Info, error)
}, proof *psbt.Packet, coins []types.Vtxo, approved int64, rotation *SignerRotation) error {
	if approved <= 0 || len(coins) != escrowOutputCount+1 {
		return errors.New("invalid sponsored renewal fee scope")
	}
	if err := checkEscrowBatch(proof, coins, approved, rotation); err != nil {
		return err
	}
	info, err := provider.GetInfo(ctx)
	if err != nil {
		return err
	}
	if err := rotation.check(info, time.Now()); err != nil {
		return err
	}
	return checkRegistrationFee(info.Fees.IntentFees, coins, proof.UnsignedTx.TxOut, approved)
}

// A change in the fee policy can make the escrow alone free even when the
// sponsor and its change still produce the exact previously approved fee.
func checkRegistrationFee(config arkfee.Config, coins []types.Vtxo, outputs []*wire.TxOut, approved int64) error {
	if approved > 0 {
		var required *RefreshFeeRequired
		err := checkRefreshFee(config, coins[:escrowOutputCount], outputs[:escrowOutputCount], 0)
		if err == nil {
			return &RefreshFeeRequired{Sats: 0}
		}
		if !errors.As(err, &required) {
			return err
		}
	}
	return checkRefreshFee(config, coins, outputs, approved)
}

// Each contribution is preserved in full. For a single withdrawal or
// independent return the caller verifies the wallet destination. Renewals
// keep both scripts or move them together to the compiled successor script.
// Only sponsor change can pay an approved fee.
func checkEscrowBatch(proof *psbt.Packet, coins []types.Vtxo, fee int64, rotation *SignerRotation) error {
	count := escrowOutputCount
	if fee > 0 {
		count++
	} else if len(coins) == 1 {
		count = 1
	}
	if fee < 0 || len(coins) != count || proof == nil || proof.UnsignedTx == nil ||
		len(proof.Inputs) != count+1 || len(proof.UnsignedTx.TxIn) != count+1 || len(proof.UnsignedTx.TxOut) != count {
		return errors.New("invalid escrow batch shape")
	}
	if rotation != nil && (count < escrowOutputCount || rotation.Script == "" || coins[0].Script != coins[1].Script || coins[0].Script == rotation.Script) {
		return errors.New("invalid rotation of the paired escrow")
	}
	seen := make(map[wire.OutPoint]bool, len(coins))
	for i, coin := range coins {
		point := proof.UnsignedTx.TxIn[i+1].PreviousOutPoint
		in := proof.Inputs[i+1].WitnessUtxo
		out := proof.UnsignedTx.TxOut[i]
		want := coin.Script
		if rotation != nil && i < escrowOutputCount {
			want = rotation.Script
		}
		if seen[point] || coin.Spent || coin.Unrolled || in == nil || in.Value <= 0 || uint64(in.Value) != coin.Amount ||
			point.Hash.String() != coin.Txid || point.Index != coin.VOut ||
			hex.EncodeToString(in.PkScript) != coin.Script || len(coin.Assets) != 0 ||
			count > 1 && hex.EncodeToString(out.PkScript) != want {
			return errors.New("escrow batch differs from the observed inputs")
		}
		seen[point] = true
		if i < escrowOutputCount && out.Value != in.Value {
			return errors.New("batch changes an escrow amount")
		}
		if i == escrowOutputCount && (coin.IsRecoverable() || in.Value <= fee || out.Value != in.Value-fee || out.Value < 330) {
			return errors.New("sponsored renewal changes the approved fee or wallet change")
		}
	}
	return nil
}

func RefreshEscrowBatch(
	ctx context.Context,
	c BatchClient,
	cosigner *btcec.PrivateKey,
	proof, message string,
	forfeits []string,
	coins []types.Vtxo,
	checkpoints RefreshCheckpoints,
) (string, string, error) {
	count := len(coins)
	proofPacket, err := psbt.NewFromRawBytes(strings.NewReader(proof), true)
	if err != nil {
		return "", "", err
	}
	if len(forfeits) != count ||
		checkpoints.IntentID == "" && (checkpoints.BeforeRegistration == nil || checkpoints.Registered == nil) || checkpoints.BeforeSigning == nil || checkpoints.BeforeSignatures == nil {
		return "", "", errors.New("invalid escrow batch inputs or outputs")
	}
	// A withdrawal or independent return spends one contribution. Only
	// renewals have two escrow inputs and optional sponsored change.
	renewal := count != 1
	if err := checkEscrowBatch(proofPacket, coins, checkpoints.FeeSats, checkpoints.Rotation); err != nil {
		return "", "", err
	}
	outputs := proofPacket.UnsignedTx.TxOut
	info, err := c.GetInfo(ctx)
	if err != nil {
		return "", "", err
	}
	if err := checkpoints.Rotation.check(info, time.Now()); err != nil {
		return "", "", err
	}
	forfeitKeyBytes, err := hex.DecodeString(info.ForfeitPubKey)
	if err != nil {
		return "", "", err
	}
	forfeitPubKey, err := btcec.ParsePubKey(forfeitKeyBytes)
	if err != nil {
		return "", "", err
	}
	// A saved registration already passed the operator's fee admission. A
	// newer fee schedule applies to new registrations, so resume the exact one.
	if checkpoints.IntentID == "" {
		if err := checkRegistrationFee(info.Fees.IntentFees, coins, outputs, checkpoints.FeeSats); err != nil {
			return "", "", err
		}
	}
	signer := tree.NewTreeSignerSession(cosigner)
	pubkey := signer.GetPublicKey()
	topics := make([]string, 0, count+1)
	forfeitCount := 0
	// An expired escrow VTXO can enter a recovery batch, but Ark still
	// requires its connector and forfeit until the operator sweeps it.
	for i, coin := range coins {
		if !coin.Swept {
			topics = append(topics, proofPacket.UnsignedTx.TxIn[i+1].PreviousOutPoint.String())
			forfeitCount++
		}
	}
	topics = append(topics, pubkey)
	eventsCh, closeStream, err := c.GetEventStream(ctx, topics)
	if err != nil {
		return "", "", err
	}
	defer closeStream()

	intentID := checkpoints.IntentID
	if intentID == "" {
		if err := checkpoints.BeforeRegistration(ctx); err != nil {
			return "", "", err
		}
		// A stale request can take several retries to clear. Recheck
		// the remaining window before consuming this registration.
		if err := checkpoints.Rotation.check(info, time.Now()); err != nil {
			return "", "", err
		}
		intentID, err = c.RegisterIntent(ctx, proof, message)
		if err != nil {
			return "", "", err
		}
		if intentID == "" {
			return "", "", errors.New("missing escrow registration receipt")
		}
		if err := checkpoints.Registered(ctx, intentID); err != nil {
			return "", "", err
		}
	}
	hash := sha256.Sum256([]byte(intentID))
	intentHashHex := hex.EncodeToString(hash[:])

	var batchID string
	var batchExpiry arklib.RelativeLocktime
	var flatVtxoTree, flatConnectorTree []tree.TxTreeNode
	var vtxoTree *tree.TxTree
	var commitmentPtx *psbt.Packet
	var leafTxid string
	var treeRoot []byte
	var sharesSent, finalizing bool

	for {
		select {
		case <-ctx.Done():
			return "", "", ctx.Err()
		case notify, ok := <-eventsCh:
			if !ok {
				return "", "", errors.New("batch event stream closed")
			}
			if notify.Err != nil {
				return "", "", notify.Err
			}
			switch e := notify.Event.(type) {
			case client.BatchStartedEvent:
				if batchID != "" || !slices.Contains(e.HashedIntentIds, intentHashHex) {
					continue
				}
				if e.BatchExpiry <= 0 || e.BatchExpiry > math.MaxUint32 {
					return "", "", errors.New("invalid escrow batch lifetime")
				}
				var rounded bool
				batchExpiry, rounded = arklib.ParseRelativeLocktime(uint32(e.BatchExpiry))
				if rounded || batchExpiry.Type != arklib.LocktimeTypeSecond || renewal && time.Duration(batchExpiry.Seconds())*time.Second <= DisputeRefreshWindow {
					return "", "", errors.New("batch lifetime does not cover the escrow renewal window")
				}
				if err := c.ConfirmRegistration(ctx, intentID); err != nil {
					return "", "", err
				}
				batchID = e.Id

			case client.TreeTxEvent:
				if batchID == "" || e.Id != batchID {
					continue
				}
				if e.BatchIndex == 0 {
					flatVtxoTree = append(flatVtxoTree, e.Node)
				} else {
					flatConnectorTree = append(flatConnectorTree, e.Node)
				}
			case client.TreeSigningStartedEvent:
				if batchID == "" || e.Id != batchID {
					continue
				}
				if vtxoTree != nil {
					continue
				}
				if !slices.Contains(e.CosignersPubkeys, pubkey) {
					return "", "", errors.New("dispute refresh cosigner missing from batch")
				}
				vtxoTree, err = tree.NewTxTree(flatVtxoTree)
				if err != nil {
					return "", "", err
				}
				commitmentPtx, err = psbt.NewFromRawBytes(strings.NewReader(e.UnsignedCommitmentTx), true)
				if err != nil || len(commitmentPtx.UnsignedTx.TxOut) == 0 {
					return "", "", errors.New("invalid batch commitment transaction")
				}
				sweepClosure := script.CSVMultisigClosure{
					MultisigClosure: script.MultisigClosure{PubKeys: []*btcec.PublicKey{forfeitPubKey}},
					Locktime:        batchExpiry,
				}
				sweepScript, err := sweepClosure.Script()
				if err != nil {
					return "", "", err
				}
				sweepTree := txscript.AssembleTaprootScriptTree(txscript.NewBaseTapLeaf(sweepScript))
				root := sweepTree.RootNode.TapHash()
				if vtxoTree.Root == nil || len(vtxoTree.Root.Inputs) != 1 {
					return "", "", errors.New("invalid escrow tree root")
				}
				rootKeys, err := txutils.ParseCosignerKeysFromArkPsbt(vtxoTree.Root, 0)
				if err != nil {
					return "", "", err
				}
				rootKey, err := tree.AggregateKeys(rootKeys, root[:])
				if err != nil {
					return "", "", err
				}
				rootScript, err := txscript.PayToTaprootScript(rootKey.FinalKey)
				if err != nil || !bytes.Equal(commitmentPtx.UnsignedTx.TxOut[0].PkScript, rootScript) {
					return "", "", errors.New("commitment does not fund the escrow tree")
				}
				if err := tree.ValidateVtxoTree(vtxoTree, commitmentPtx, forfeitPubKey, batchExpiry); err != nil {
					return "", "", err
				}
				for _, leaf := range vtxoTree.Leaves() {
					if len(leaf.UnsignedTx.TxOut) != len(outputs)+1 || leaf.UnsignedTx.TxOut[len(outputs)].Value != 0 || !bytes.Equal(leaf.UnsignedTx.TxOut[len(outputs)].PkScript, txutils.ANCHOR_PKSCRIPT) {
						continue
					}
					matched := true
					for i, want := range outputs {
						got := leaf.UnsignedTx.TxOut[i]
						if got.Value != want.Value || !bytes.Equal(got.PkScript, want.PkScript) {
							matched = false
							break
						}
					}
					if matched {
						if leafTxid != "" {
							return "", "", errors.New("ambiguous escrow outputs")
						}
						leafTxid = leaf.UnsignedTx.TxHash().String()
					}
				}
				if leafTxid == "" {
					return "", "", errors.New("refreshed escrow outputs missing from batch tree")
				}
				if err := checkpoints.BeforeSigning(ctx, commitmentPtx.UnsignedTx.TxID(), leafTxid); err != nil {
					return "", "", err
				}
				treeRoot = root.CloneBytes()
				if err := signer.Init(treeRoot, commitmentPtx.UnsignedTx.TxOut[0].Value, vtxoTree); err != nil {
					return "", "", err
				}
				nonces, err := signer.GetNonces()
				if err != nil {
					return "", "", err
				}
				if err := c.SubmitTreeNonces(ctx, e.Id, pubkey, nonces); err != nil {
					return "", "", err
				}
			case client.TreeNoncesEvent:
				if sharesSent || vtxoTree == nil || batchID == "" || e.Id != batchID {
					continue
				}
				ready, err := signer.AggregateNonces(e.Txid, e.Nonces)
				if err != nil {
					return "", "", err
				}
				if ready {
					sharesSent = true
					sigs, err := signer.Sign()
					if err != nil {
						return "", "", err
					}
					if err := checkpoints.BeforeSignatures(ctx); err != nil {
						return "", "", err
					}
					if err := c.SubmitTreeSignatures(ctx, e.Id, pubkey, sigs); err != nil {
						return "", "", err
					}
				}
			case client.TreeSignatureEvent:
				if batchID == "" || e.Id != batchID || e.BatchIndex != 0 || vtxoTree == nil {
					continue
				}
				rawSig, err := hex.DecodeString(e.Signature)
				if err != nil {
					return "", "", err
				}
				sig, err := schnorr.ParseSignature(rawSig)
				if err != nil {
					return "", "", err
				}
				if err := vtxoTree.Apply(func(g *tree.TxTree) (bool, error) {
					if g.Root.UnsignedTx.TxID() != e.Txid {
						return true, nil
					}
					g.Root.Inputs[0].TaprootKeySpendSig = sig.Serialize()
					return false, nil
				}); err != nil {
					return "", "", err
				}
			case client.BatchFinalizationEvent:
				if !sharesSent || finalizing || batchID == "" || e.Id != batchID || vtxoTree == nil {
					continue
				}
				finalCommitment, err := psbt.NewFromRawBytes(strings.NewReader(e.Tx), true)
				if err != nil {
					return "", "", err
				}
				if finalCommitment.UnsignedTx.TxHash() != commitmentPtx.UnsignedTx.TxHash() {
					return "", "", errors.New("final escrow commitment differs from signed tree")
				}
				if err := tree.ValidateTreeSigs(treeRoot, commitmentPtx.UnsignedTx.TxOut[0].Value, vtxoTree); err != nil {
					return "", "", err
				}
				finalizing = true
				if forfeitCount > 0 {
					connectorTree, err := tree.NewTxTree(flatConnectorTree)
					if err != nil {
						return "", "", err
					}
					if len(finalCommitment.UnsignedTx.TxOut) < 2 || len(connectorTree.Root.UnsignedTx.TxIn) != 1 || connectorTree.Root.UnsignedTx.TxIn[0].PreviousOutPoint != (wire.OutPoint{Hash: finalCommitment.UnsignedTx.TxHash(), Index: 1}) {
						return "", "", errors.New("connector tree differs from the escrow commitment")
					}
					if err := connectorTree.Validate(); err != nil {
						return "", "", err
					}
					connectorLeaves := connectorTree.Leaves()
					if len(connectorLeaves) != forfeitCount {
						return "", "", errors.New("connector count differs from escrow inputs requiring forfeits")
					}
					completed := make([]string, 0, forfeitCount)
					connIdx := 0
					for i := 0; i < count; i++ {
						if coins[i].Swept {
							continue
						}
						connectorTx := connectorLeaves[connIdx]
						connIdx++
						var connectorOut *wire.TxOut
						var connectorPoint *wire.OutPoint
						for outIdx, output := range connectorTx.UnsignedTx.TxOut {
							if bytes.Equal(txutils.ANCHOR_PKSCRIPT, output.PkScript) {
								continue
							}
							connectorOut = output
							connectorPoint = &wire.OutPoint{
								Hash:  connectorTx.UnsignedTx.TxHash(),
								Index: uint32(outIdx),
							}
							break
						}
						if connectorOut == nil || connectorPoint == nil {
							return "", "", errors.New("missing connector output for escrow forfeit")
						}
						forfeitPtx, err := psbt.NewFromRawBytes(strings.NewReader(forfeits[i]), true)
						if err != nil {
							return "", "", err
						}
						txIn := wire.NewTxIn(connectorPoint, nil, nil)
						txIn.Sequence = wire.MaxTxInSequenceNum
						forfeitPtx.UnsignedTx.AddTxIn(txIn)
						forfeitPtx.Inputs = append(forfeitPtx.Inputs, psbt.PInput{WitnessUtxo: connectorOut})
						encoded, err := forfeitPtx.B64Encode()
						if err != nil {
							return "", "", err
						}
						completed = append(completed, encoded)
					}
					if err := c.SubmitSignedForfeitTxs(ctx, completed, ""); err != nil {
						return "", "", err
					}
				}
			case client.BatchFinalizedEvent:
				if batchID == "" || e.Id != batchID || !finalizing {
					continue
				}
				if e.Txid != commitmentPtx.UnsignedTx.TxID() {
					return "", "", errors.New("finalized escrow commitment differs")
				}
				return e.Txid, leafTxid, nil
			case client.BatchFailedEvent:
				if batchID != "" && e.Id == batchID {
					return "", "", errors.New("dispute refresh batch failed: " + e.Reason)
				}
			}
		}
	}
}
