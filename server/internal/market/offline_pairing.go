package market

import (
	"bytes"
	"encoding/hex"
	"errors"
	"slices"

	"arket/server/internal/wire"
	"github.com/arkade-os/arkd/pkg/ark-lib/extension"
	"github.com/arkade-os/arkd/pkg/ark-lib/intent"
	"github.com/arkade-os/arkd/pkg/ark-lib/offchain"
	"github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/arkade-os/arkd/pkg/ark-lib/txutils"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"github.com/btcsuite/btcd/txscript"
	btcwire "github.com/btcsuite/btcd/wire"
	"github.com/btcsuite/btcwallet/waddrmgr"
)

const offlineLookupMessage = `{"type":"get-pending-tx","expire_at":0}`

// A non-fill spend has no emulator packet. Reveal the one alternate
// operator tweak on the Ark input and the corresponding real proof input.
var offlineTweakKey = append([]byte{txutils.ArkPsbtFieldKeyType}, "arkadetweak"...)

func hasOfflineTweak(in psbt.PInput, hash []byte) bool {
	found := false
	for _, field := range in.Unknowns {
		if bytes.Equal(field.Key, offlineTweakKey) {
			if found || !bytes.Equal(field.Value, hash) {
				return false
			}
			found = true
		}
	}
	return found
}

func verifyOfflineTweaks(t wire.Trade, d TradeDetails, tx, proof *psbt.Packet) error {
	policy, err := offlinePolicy(t, d)
	if err != nil {
		return err
	}
	hash := offlineScriptHash(policy.program)
	var saleScript string
	if policy.sale != nil && len(d.Locks) > 1 {
		coin, err := policy.coin(d.Locks[0].Txid, SaleSource{})
		if err != nil {
			return err
		}
		saleScript = coin.Script
	}
	for i, l := range d.Locks {
		if i == 0 || saleScript != "" && l.Script == saleScript {
			if !hasOfflineTweak(tx.Inputs[i], hash) || !hasOfflineTweak(proof.Inputs[i+1], hash) {
				return errors.New("missing automatic pairing operator tweak")
			}
		}
	}
	return nil
}

// A shared sale can belong to another wallet address. The approval on each
// input must use its own program and signature over the same checkpoints.
type fillInput struct {
	program []byte
	witness [][]byte
}

// The owner signs a pending-transaction lookup at approval. Its ordinary
// leaves identify the deposit and, for a seller, the sale coin independently
// of the eventual taker, fill witness and tweaked operator signature.
func verifyOfflineLookup(trees []*script.TapscriptsVtxoScript, points []Lock, pendingProof string, fills []fillInput) error {
	proof, err := ParsePSBT(pendingProof)
	if err != nil || len(points) != len(trees) || len(fills) != len(points) || len(points) < 1 || len(points) > 2 ||
		!matchesIntentProof(proof, len(points), 1) || proof.UnsignedTx.TxOut[0].Value != 0 ||
		!bytes.Equal(proof.UnsignedTx.TxOut[0].PkScript, []byte{txscript.OP_RETURN}) {
		return errors.New("invalid offline pairing lookup")
	}
	var skip []*btcec.PublicKey
	for i, tree := range trees {
		if tree == nil || len(tree.Closures) < 2 || len(fills[i].program) == 0 || len(fills[i].witness) == 0 {
			return errors.New("missing offline pairing paths")
		}
		owner, ok := tree.Closures[0].(*script.MultisigClosure)
		if !ok || len(owner.PubKeys) != 3-i {
			return errors.New("invalid offline pairing owner path")
		}
		if i == 0 {
			skip = owner.PubKeys[1:] // arbiter and operator
		} else if !owner.PubKeys[1].IsEqual(skip[1]) {
			return errors.New("offline pairing operators differ")
		}
		in := proof.Inputs[i+1]
		point := proof.UnsignedTx.TxIn[i+1].PreviousOutPoint
		leaf, err := owner.Script()
		if err != nil || !bytes.Equal(in.TaprootLeafScript[0].Script, leaf) || !hasOfflineTweak(in, offlineScriptHash(fills[i].program)) ||
			point.Hash.String() != points[i].Txid || points[i].Vout != point.Index ||
			!matchesPayoutInput(in.WitnessUtxo, points[i], true) || points[i].Value < dust || points[i].Value > 21e14 {
			return errors.New("offline pairing lookup differs from publication")
		}
	}
	for _, in := range proof.Inputs {
		if len(in.TaprootScriptSpendSig) != 1 {
			return errors.New("missing maker lookup authorization")
		}
	}
	return intent.Verify(pendingProof, offlineLookupMessage, skip)
}

// Arkade SDK EmulatorPacket (type 1). Each entry carries a little-endian
// uint16 input index, the program and the Bitcoin-serialized witness stack.
func offlineExtension(fills []fillInput) (*btcwire.TxOut, error) {
	var stack, entries bytes.Buffer
	entries.WriteByte(byte(len(fills)))
	for i, fill := range fills {
		stack.Reset()
		if err := psbt.WriteTxWitness(&stack, fill.witness); err != nil {
			return nil, err
		}
		entries.Write([]byte{byte(i), 0})
		if err := btcwire.WriteVarBytes(&entries, 0, fill.program); err != nil {
			return nil, err
		}
		if err := btcwire.WriteVarBytes(&entries, 0, stack.Bytes()); err != nil {
			return nil, err
		}
	}
	return extension.Extension{extension.UnknownPacket{PacketType: 1, Data: entries.Bytes()}}.TxOut()
}

// The caller derives the trees, policy, witness and destinations from
// the authorized offer and winning match. Never sign a peer-supplied fill.
func buildOfflinePairing(checkpointScript string, bond, sale *script.TapscriptsVtxoScript, points []Lock, outputs []*btcwire.TxOut, fills []fillInput, grant OfflineGrant, joint *jointContribution) (Submission, error) {
	var empty Submission
	trees := []*script.TapscriptsVtxoScript{bond}
	if sale != nil {
		trees = append(trees, sale)
	}
	if err := verifyOfflineLookup(trees, points, grant.PendingProof, fills); err != nil {
		return empty, err
	}
	// A separate parent can be a sale transfer (output zero) or another
	// publication (output one). Bind both to the owner's exact lookup.
	separate := len(grant.SalePublication) != 0
	if separate && (sale == nil || points[1].Txid == points[0].Txid || points[1].Vout > 1) || len(outputs) != len(points) {
		return empty, errors.New("invalid offline pairing publication or outputs")
	}
	var remaining int64
	for i, output := range outputs {
		if output == nil || !txscript.IsPayToTaproot(output.PkScript) || output.Value < dust || output.Value > 21e14 {
			return empty, errors.New("invalid offline pairing output")
		}
		remaining += points[i].Value - output.Value
	}
	if remaining != 0 || sale != nil && outputs[0].Value <= points[0].Value {
		return empty, errors.New("offline pairing changes the approved value")
	}
	owner := bond.Closures[0].(*script.MultisigClosure)
	provider := hex.EncodeToString(schnorr.SerializePubKey(owner.PubKeys[2]))
	inputs := make([]offchain.VtxoInput, len(points))
	parents := [2][]byte{grant.Publication, grant.Publication}
	if separate {
		parents[1] = grant.SalePublication
	}
	var source btcwire.MsgTx
	var origin btcwire.OutPoint
	for i, contract := range trees {
		if i == 0 || separate {
			raw := bytes.NewReader(parents[i])
			if raw.Len() > 10000 || source.DeserializeNoWitness(raw) != nil || raw.Len() != 0 {
				return empty, errors.New("invalid offline pairing source")
			}
			origin = btcwire.OutPoint{Hash: source.TxHash()}
			if i == 1 {
				origin.Index = points[i].Vout
			}
		} else {
			origin.Index = 1
		}
		if origin.Hash.String() != points[i].Txid || origin.Index != points[i].Vout || len(source.TxOut) <= int(origin.Index) {
			return empty, errors.New("offline pairing source differs from approval")
		}
		output := source.TxOut[origin.Index]
		if !matchesPayoutInput(output, points[i], true) {
			return empty, errors.New("offline pairing input differs from publication")
		}
		operator, err := offlineOperatorKey(provider, fills[i].program)
		if err != nil {
			return empty, err
		}
		fill := &script.MultisigClosure{PubKeys: []*btcec.PublicKey{owner.PubKeys[1], operator}}
		leaf, err := fill.Script()
		if err != nil {
			return empty, err
		}
		inputs[i], err = pairingInput(contract, len(contract.Closures)-1, origin, output)
		if err != nil || !bytes.Equal(inputs[i].Tapscript.RevealedScript, leaf) {
			return empty, errors.New("offline pairing fill path differs")
		}
	}
	if joint != nil {
		inputs = append(inputs, joint.inputs...)
		// Escrows always occupy indexes zero and one. Change follows in
		// the same maker-then-taker order, even if only one side has it.
		outputs = append(slices.Insert(slices.Clip(outputs), 1, joint.outputs[0]), joint.outputs[1:]...)
	}
	packet, err := offlineExtension(fills)
	if err != nil {
		return empty, err
	}
	checkpoint, err := hex.DecodeString(checkpointScript)
	if err != nil {
		return empty, err
	}
	tx, cps, err := offchain.BuildTxs(inputs, append(slices.Clip(outputs), packet), checkpoint)
	if err != nil {
		return empty, err
	}
	s := Submission{CheckpointTxs: make([]string, len(cps)), PendingProof: grant.PendingProof}
	for i, cp := range cps {
		// The SDK's PrevArkTxField is on the Ark input, not its checkpoint.
		// The fill's own tweak is already committed by the extension above.
		if i < len(points) {
			in := &tx.Inputs[i]
			in.Unknowns = append(in.Unknowns, &psbt.Unknown{
				Key: append([]byte{txutils.ArkPsbtFieldKeyType}, "prevarktx"...), Value: parents[i],
			})
		}
		s.CheckpointTxs[i], err = cp.B64Encode()
		if err != nil {
			return empty, err
		}
	}
	s.SignedArkTx, err = tx.B64Encode()
	if err != nil || len(s.SignedArkTx)+352*len(cps) > 128_000 {
		return empty, errors.New("offline pairing exceeds signed transaction size")
	}
	return s, nil
}

func pairingInput(contract *script.TapscriptsVtxoScript, index int, origin btcwire.OutPoint, output *btcwire.TxOut) (offchain.VtxoInput, error) {
	var empty offchain.VtxoInput
	tapKey, tree, err := contract.TapTree()
	if err != nil {
		return empty, err
	}
	pk, err := script.P2TRScript(tapKey)
	if err != nil || !bytes.Equal(output.PkScript, pk) {
		return empty, errors.New("pairing input differs from contract")
	}
	scripts, err := contract.Encode()
	if err != nil {
		return empty, err
	}
	leaf := mustKeyBytes(scripts[index])
	proof, err := tree.GetTaprootMerkleProof(txscript.NewBaseTapLeaf(leaf).TapHash())
	if err != nil {
		return empty, err
	}
	ctrl, err := txscript.ParseControlBlock(proof.ControlBlock)
	if err != nil {
		return empty, err
	}
	return offchain.VtxoInput{Outpoint: &origin, Amount: output.Value,
		Tapscript: &waddrmgr.Tapscript{ControlBlock: ctrl, RevealedScript: leaf}, RevealedTapscripts: scripts}, nil
}

// Reconstruct the unsigned request before resuming. Signatures do not
// commit to PSBT metadata such as the previous Ark transaction.
func verifyOfflinePairing(approved, signed Submission, tweakedOperators ...string) error {
	count := len(approved.CheckpointTxs)
	if count < 1 || count > 2 || len(signed.CheckpointTxs) != count || len(tweakedOperators) != 1 && len(tweakedOperators) != count {
		return errors.New("missing offline pairing checkpoints")
	}
	if err := verifySignedLookup(approved.PendingProof, signed.PendingProof, count); err != nil {
		return err
	}
	expectedPackets := append([]string{approved.SignedArkTx}, approved.CheckpointTxs...)
	actualPackets := append([]string{signed.SignedArkTx}, signed.CheckpointTxs...)
	for i, expected := range expectedPackets {
		p, err := ParsePSBT(actualPackets[i])
		if err != nil {
			return err
		}
		q, err := ParsePSBT(expected)
		if err != nil {
			return err
		}
		// A checkpoint has only one owner. Never skip the other input's
		// operator signature on that packet.
		skip := tweakedOperators
		if i > 0 && len(skip) == count {
			skip = skip[i-1 : i]
		}
		if err := VerifyPreparedTransaction(p, q, skip...); err != nil {
			return err
		}
		if err := samePairingMaterial(p, q); err != nil {
			return err
		}
	}
	return nil
}

func verifySignedLookup(expected, actual string, count int) error {
	p, err := ParsePSBT(actual)
	if err != nil || !matchesIntentProof(p, count, 1) {
		return errors.New("invalid signed pairing lookup")
	}
	q, err := ParsePSBT(expected)
	if err != nil || len(p.Inputs) != len(q.Inputs) {
		return errors.New("offline pairing inputs differ")
	}
	var owner script.MultisigClosure
	ok, err := owner.Decode(p.Inputs[1].TaprootLeafScript[0].Script)
	if err != nil || !ok || len(owner.PubKeys) != 3 {
		return errors.New("invalid signed pairing lookup path")
	}
	if err := intent.Verify(actual, offlineLookupMessage, owner.PubKeys[2:]); err != nil {
		return err
	}
	return samePairingMaterial(p, q)
}

func samePairingMaterial(p, q *psbt.Packet) error {
	for j := range p.Inputs {
		p.Inputs[j].TaprootScriptSpendSig = nil
		q.Inputs[j].TaprootScriptSpendSig = nil
	}
	a, err := p.B64Encode()
	if err != nil {
		return err
	}
	b, err := q.B64Encode()
	if err != nil || a != b {
		return errors.New("offline pairing signing material differs")
	}
	return nil
}
