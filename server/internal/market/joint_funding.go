package market

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"slices"
	"strconv"

	"arket/server/internal/wire"
	arklib "github.com/arkade-os/arkd/pkg/ark-lib"
	"github.com/arkade-os/arkd/pkg/ark-lib/offchain"
	"github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/arkade-os/arkd/pkg/ark-lib/txutils"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"github.com/btcsuite/btcd/txscript"
	btcwire "github.com/btcsuite/btcd/wire"
)

type jointContribution struct {
	inputs  []offchain.VtxoInput
	outputs []*btcwire.TxOut
}

// JointFundingInputs returns all sources after the published maker bond.
// For a seller offer the first is its same-parent sale, checked separately.
func JointFundingInputs(s Submission) ([]Lock, error) {
	checkpoints, err := jointCheckpoints(s)
	if err != nil {
		return nil, err
	}
	locks := make([]Lock, len(checkpoints)-1)
	for i, cp := range checkpoints[1:] {
		point := cp.UnsignedTx.TxIn[0].PreviousOutPoint
		out := cp.Inputs[0].WitnessUtxo
		locks[i] = Lock{Role: "wallet:" + strconv.Itoa(i), Txid: point.Hash.String(), Vout: point.Index, Value: out.Value, Script: hex.EncodeToString(out.PkScript)}
	}
	return locks, nil
}

func jointCheckpoints(s Submission) ([]*psbt.Packet, error) {
	if len(s.CheckpointTxs) < 2 || len(s.CheckpointTxs) > 100 {
		return nil, errors.New("invalid joint funding input count")
	}
	checkpoints := make([]*psbt.Packet, len(s.CheckpointTxs))
	seen := make(map[btcwire.OutPoint]bool)
	for i, encoded := range s.CheckpointTxs {
		cp, err := ParsePSBT(encoded)
		if err != nil || len(cp.Inputs) != 1 || cp.Inputs[0].WitnessUtxo == nil {
			return nil, errors.New("invalid joint funding checkpoint")
		}
		point := cp.UnsignedTx.TxIn[0].PreviousOutPoint
		out := cp.Inputs[0].WitnessUtxo
		if seen[point] || out.Value < dust || out.Value > 21e14 || !txscript.IsPayToTaproot(out.PkScript) {
			return nil, errors.New("duplicate or invalid joint funding input")
		}
		seen[point] = true
		checkpoints[i] = cp
	}
	return checkpoints, nil
}

// A taker can supply multiple HD wallet keys, but no custom scripts or
// additional outputs. Each signature covers both escrow outputs and change.
func jointTaker(t wire.Trade, d TradeDetails, p TradePayload, funds []*psbt.Packet, fillOperator string) (*jointContribution, error) {
	if t.State != "listed" || !d.OfflinePairing.Joint || d.OfflinePaired() || d.Outcome != "" ||
		d.TakerConsent.Command.ExpectedRevision != t.Revision || p.Take == nil || p.Take.Joint == nil || string(p.Take.Role) != Role(t, d.Taker.Actor) ||
		p.Take.Rail != "ark" || p.Take.ReturnAddress != d.Taker.Address || !ValidKey(p.Take.AccountBinding) ||
		d.Locks[1].Vout != 1 || p.Operation != d.Locks[1].Txid || !ValidKey(p.Operation) || d.Locks[1].Signer != "" {
		return nil, errors.New("joint funding differs from the signed take")
	}
	terms := p.Take.Joint
	if len(funds) != len(terms.Checkpoints) {
		return nil, errors.New("joint funding sources differ from the signed take")
	}
	signer, err := Key(d.Operator)
	if err != nil {
		return nil, err
	}
	contribution := &jointContribution{inputs: make([]offchain.VtxoInput, len(funds))}
	delay := arklib.RelativeLocktime{Type: arklib.LocktimeTypeSecond, Value: uint32(d.Delay)}
	var total int64
	for i, cp := range funds {
		coin := cp.Inputs[0].WitnessUtxo
		if cp.UnsignedTx.TxID() != terms.Checkpoints[i] || len(cp.Inputs[0].TaprootScriptSpendSig) != 1 {
			return nil, errors.New("joint funding requires the exact signed taker checkpoints")
		}
		raw := cp.Inputs[0].TaprootScriptSpendSig[0].XOnlyPubKey
		owner, err := schnorr.ParsePubKey(raw)
		key := hex.EncodeToString(raw)
		if err != nil || key == d.Operator || key == d.Arbiter || key == fillOperator {
			return nil, errors.New("invalid joint wallet owner")
		}
		tree := script.NewDefaultVtxoScript(owner, signer, delay)
		// The browser SDK serializes the cooperative leaf first.
		slices.Reverse(tree.Closures)
		contribution.inputs[i], err = pairingInput(tree, 0, cp.UnsignedTx.TxIn[0].PreviousOutPoint, coin)
		if err != nil {
			return nil, err
		}
		total += coin.Value
	}
	lock := d.Locks[1]
	if total > 21e14 || total-lock.Value != terms.Change || terms.Change != 0 && terms.Change < dust {
		return nil, errors.New("joint funding must cover the exact escrow and change")
	}
	contribution.outputs = []*btcwire.TxOut{btcwire.NewTxOut(lock.Value, mustKeyBytes(lock.Script))}
	if terms.Change != 0 {
		change, err := AddressScript(d.Taker.Address, d.Operator)
		if err != nil {
			return nil, err
		}
		contribution.outputs = append(contribution.outputs, btcwire.NewTxOut(terms.Change, change))
	}
	return contribution, nil
}

// PrepareJointFunding signs only the maker's fill and lookup. The caller
// reserves the exact listing and wallet inputs before releasing the packet.
func (a *Authority) PrepareJointFunding(ctx context.Context, t wire.Trade, d TradeDetails, grant OfflineGrant, request Submission) (Submission, error) {
	approved, err := a.checkJointFunding(t, d, grant, request, false)
	if err != nil {
		return Submission{}, err
	}
	return a.signPayout(ctx, approved)
}

// VerifyJointFunding authenticates the saved, co-signed request against the
// same pre-match offer and grant. A resume never signs a replacement.
func (a *Authority) VerifyJointFunding(t wire.Trade, d TradeDetails, grant OfflineGrant, signed Submission) error {
	_, err := a.checkJointFunding(t, d, grant, signed, true)
	return err
}

func (a *Authority) checkJointFunding(t wire.Trade, d TradeDetails, g OfflineGrant, s Submission, signed bool) (Submission, error) {
	var empty Submission
	if signed != (s.PendingProof != "") {
		return empty, errors.New("unexpected joint funding lookup")
	}
	checkpoints, err := jointCheckpoints(s)
	if err != nil {
		return empty, err
	}
	tx, err := ParsePSBT(s.SignedArkTx)
	if err != nil || len(tx.Inputs) != len(checkpoints) || len(d.Locks) != 2 || tx.UnsignedTx.TxID() != d.Locks[1].Txid {
		return empty, errors.New("joint transaction differs from the authorized operation")
	}
	approved, operators, err := a.pairingBundle(t, d, g, checkpoints)
	if err != nil {
		return empty, err
	}
	makerInputs := JointMakerInputs(t)
	if signed {
		if err := verifySignedLookup(approved.PendingProof, s.PendingProof, makerInputs); err != nil {
			return empty, err
		}
	}
	skip := append(operators, d.Operator)
	if !signed {
		skip = append(skip, d.Arbiter)
	}
	approved.SignedArkTx, err = verifyJointPacket(tx, approved.SignedArkTx, makerInputs, signed, skip)
	if err != nil {
		return empty, err
	}
	for i, cp := range checkpoints {
		n := 0
		if i < makerInputs {
			n = 1
		}
		approved.CheckpointTxs[i], err = verifyJointPacket(cp, approved.CheckpointTxs[i], n, signed, skip)
		if err != nil {
			return empty, err
		}
	}
	return approved, nil
}

func JointMakerInputs(t wire.Trade) int {
	if t.MakerRole == "seller" {
		return 2
	}
	return 1
}

// Return the rebuilt packet with only verified signatures copied over.
func verifyJointPacket(got *psbt.Packet, expected string, makerInputs int, signed bool, skip []string) (string, error) {
	want, err := ParsePSBT(expected)
	if err != nil {
		return "", err
	}
	if err := VerifyPreparedTransaction(got, want, skip...); err != nil {
		return "", err
	}
	for i := range got.Inputs {
		in := &got.Inputs[i]
		maker := i < makerInputs
		if maker && !signed {
			if len(in.TaprootScriptSpendSig) != 0 {
				return "", errors.New("unexpected maker fill signature")
			}
		} else if len(in.TaprootScriptSpendSig) != 1 {
			return "", errors.New("missing joint funding signature")
		}
		if maker && len(got.Inputs) == 1 && !signed {
			// JS records a constant depth for every leaf. ark-lib derives
			// depths from the ordered scripts. Only those depths may differ.
			fields := want.Inputs[i].Unknowns
			if len(fields) != 1 || len(in.Unknowns) != 1 || !bytes.Equal(in.Unknowns[0].Key, fields[0].Key) {
				return "", errors.New("invalid joint funding deposit metadata")
			}
			if !sameDepositTree(in.Unknowns[0].Value, fields[0].Value) {
				return "", errors.New("invalid joint funding deposit tree")
			}
			in.Unknowns = fields
		}
		want.Inputs[i].TaprootScriptSpendSig = in.TaprootScriptSpendSig
	}
	if len(got.Inputs) > 1 && !signed {
		// Only the coordinator supplies the authorized publication.
		for i := range makerInputs {
			got.Inputs[i].Unknowns = append(got.Inputs[i].Unknowns, want.Inputs[i].Unknowns[1])
		}
	}
	gotBytes, err := got.B64Encode()
	if err != nil {
		return "", err
	}
	wantBytes, err := want.B64Encode()
	if err != nil || gotBytes != wantBytes {
		return "", errors.New("joint funding metadata differs")
	}
	return wantBytes, nil
}

// Decode the rebuilt tree only. Decoding the supplied tree would discard
// the leaf versions as well as the SDK's placeholder depths.
func sameDepositTree(got, want []byte) bool {
	if bytes.Equal(got, want) {
		return true
	}
	scripts, err := txutils.DecodeTapTree(want)
	if err != nil {
		return false
	}
	sdk := bytes.Clone(want)
	offset := 0
	for _, script := range scripts {
		sdk[offset] = 1
		size := len(script) / 2
		offset += 2 + btcwire.VarIntSerializeSize(uint64(size)) + size
	}
	return bytes.Equal(got, sdk)
}
