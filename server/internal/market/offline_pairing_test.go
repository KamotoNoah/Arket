package market

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"testing"

	arklib "github.com/arkade-os/arkd/pkg/ark-lib"
	"github.com/arkade-os/arkd/pkg/ark-lib/intent"
	"github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/arkade-os/arkd/pkg/ark-lib/txutils"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"github.com/btcsuite/btcd/chaincfg/chainhash"
	"github.com/btcsuite/btcd/txscript"
	btcwire "github.com/btcsuite/btcd/wire"
)

func TestOfflinePairing(t *testing.T) {
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	secret := func(n byte) []byte { return bytes.Repeat([]byte{n}, 32) }
	key := func(n byte) *btcec.PublicKey {
		_, k := btcec.PrivKeyFromBytes(secret(n))
		k, err := schnorr.ParsePubKey(schnorr.SerializePubKey(k))
		check(err)
		return k
	}
	keyHex := func(k *btcec.PublicKey) string { return hex.EncodeToString(schnorr.SerializePubKey(k)) }
	authority := func(n byte) *Authority {
		a, err := AuthorityFromKey(secret(n))
		check(err)
		return a
	}
	maker, arbiter, operator, owner, buyer := key(1), key(2), key(3), key(4), key(5)
	delay := arklib.RelativeLocktime{Type: arklib.LocktimeTypeSecond, Value: 86016}
	unroll, err := (&script.CSVMultisigClosure{MultisigClosure: script.MultisigClosure{PubKeys: []*btcec.PublicKey{operator}}, Locktime: delay}).Script()
	check(err)
	program := bytes.Repeat([]byte{txscript.OP_TRUE}, 710)
	witness := [][]byte{{0x11, 0x22}, {0x33}}
	tweaked, err := offlineOperatorKey(keyHex(operator), program)
	check(err)
	fill := &script.MultisigClosure{PubKeys: []*btcec.PublicKey{arbiter, tweaked}}
	bond := offerTree(maker, arbiter, operator, delay, 2100000000)
	bond.Closures = append(bond.Closures, fill)
	change := &script.TapscriptsVtxoScript{Closures: []script.Closure{
		&script.MultisigClosure{PubKeys: []*btcec.PublicKey{owner, operator}},
		&script.CSVMultisigClosure{MultisigClosure: script.MultisigClosure{PubKeys: []*btcec.PublicKey{owner}}, Locktime: delay},
	}}
	sale := &script.TapscriptsVtxoScript{Closures: append(change.Closures, fill)}
	out := func(tree *script.TapscriptsVtxoScript, value int64) *btcwire.TxOut {
		k, _, err := tree.TapTree()
		check(err)
		pk, err := script.P2TRScript(k)
		check(err)
		return btcwire.NewTxOut(value, pk)
	}
	pub := btcwire.NewMsgTx(3)
	prev := chainhash.Hash(secret(0x11))
	pub.AddTxIn(btcwire.NewTxIn(btcwire.NewOutPoint(&prev, 1), nil, nil))
	pub.AddTxOut(out(bond, 5000))
	pub.AddTxOut(out(sale, 110330))
	var publication bytes.Buffer
	check(pub.SerializeNoWitness(&publication))
	points := []Lock{{Role: "maker_bond"}, {Role: "wallet:0"}}
	var inputs []intent.Input
	for i, source := range pub.TxOut {
		p := &points[i]
		p.Txid, p.Vout, p.Value, p.Script = pub.TxID(), uint32(i), source.Value, hex.EncodeToString(source.PkScript)
		inputs = append(inputs, intent.Input{OutPoint: &btcwire.OutPoint{Hash: pub.TxHash(), Index: p.Vout},
			Sequence: btcwire.MaxTxInSequenceNum, WitnessUtxo: source})
	}
	lookup, err := intent.New(offlineLookupMessage, inputs, nil)
	check(err)
	for i, contract := range []*script.TapscriptsVtxoScript{bond, sale} {
		_, tree, err := contract.TapTree()
		check(err)
		leaf, err := contract.Closures[0].Script()
		check(err)
		proof, err := tree.GetTaprootMerkleProof(txscript.NewBaseTapLeaf(leaf).TapHash())
		check(err)
		lookup.Inputs[i+1].TaprootLeafScript = []*psbt.TaprootTapLeafScript{{
			LeafVersion: txscript.BaseLeafVersion, Script: leaf, ControlBlock: proof.ControlBlock,
		}}
		scripts, err := contract.Encode()
		check(err)
		check(txutils.SetArkPsbtField(&lookup.Packet, i+1, txutils.VtxoTaprootTreeField, txutils.TapTree(scripts)))
		lookup.Inputs[i+1].Unknowns = append(lookup.Inputs[i+1].Unknowns, &psbt.Unknown{Key: offlineTweakKey, Value: offlineScriptHash(program)})
	}
	lookup.Inputs[0].TaprootLeafScript = lookup.Inputs[1].TaprootLeafScript
	raw, err := lookup.B64Encode()
	check(err)
	partial, err := authority(1).Identity.SignTransaction(t.Context(), raw, nil)
	check(err)
	proof, err := authority(4).Identity.SignTransaction(t.Context(), partial, nil)
	check(err)
	outs := []*btcwire.TxOut{out(escrowTree(buyer, maker, arbiter, operator, delay), 105000), out(change, 10330)}
	build := func(query string) (Submission, error) {
		return buildOfflinePairing(hex.EncodeToString(unroll), bond, sale, points, outs, program, witness, publication.Bytes(), query)
	}
	approved, err := build(proof)
	check(err)
	tx, err := ParsePSBT(approved.SignedArkTx)
	check(err)
	// Independently constructed by the pinned TypeScript SDK's Proof.create,
	// EmulatorPacket.create and buildOffchainTx with the same synthetic coins.
	if lookup.UnsignedTx.TxID() != "c9b52fbf129c5eb12f063b422c02ec1be8baebe22add950a1d401ee552518456" ||
		tx.UnsignedTx.TxID() != "9fb68aeabad3ced5943346e26734a8ac1e60d2a6cd61adb9e064759c1b914c7b" {
		t.Fatalf("SDK transaction differs: lookup %s, pairing %s", lookup.UnsignedTx.TxID(), tx.UnsignedTx.TxID())
	}
	for encoded, want := range map[string]string{
		approved.SignedArkTx:      "e4a4da850d9905e2ec1c599e85907f212994fd10c63e4d3924abb881d1a0c4ee",
		approved.CheckpointTxs[0]: "a8b9c7159869dd98a3cd487a90509090188a9caffac828a9ce49ea9802b3b083",
		approved.CheckpointTxs[1]: "863ec048b7088bfb46133c70e961c63efc206516ce8f60cbf7fc343604717cdc",
	} {
		// SDK serializes unknown keys in lexical order and marks every
		// construction-order leaf depth 1. ark-lib uses placeholder depths.
		p, err := ParsePSBT(encoded)
		check(err)
		for i, in := range p.Inputs {
			trees, err := txutils.GetArkPsbtFields(p, i, txutils.VtxoTaprootTreeField)
			check(err)
			var tree bytes.Buffer
			for _, script := range trees[0] {
				leaf, err := hex.DecodeString(script)
				check(err)
				tree.Write([]byte{1, byte(txscript.BaseLeafVersion)})
				check(btcwire.WriteVarBytes(&tree, 0, leaf))
			}
			in.Unknowns[0].Value = tree.Bytes()
			slices.SortFunc(in.Unknowns, func(a, b *psbt.Unknown) int { return bytes.Compare(a.Key, b.Key) })
		}
		var b bytes.Buffer
		check(p.Serialize(&b))
		sum := sha256.Sum256(b.Bytes())
		if hex.EncodeToString(sum[:]) != want {
			t.Errorf("SDK PSBT differs: got %x, want %s", sum, want)
		}
	}
	signed, err := authority(2).signPayout(t.Context(), approved)
	check(err)
	verify := func(s Submission) error { return verifyOfflinePairing(approved, s, keyHex(tweaked)) }
	check(verify(signed))
	if verify(approved) == nil || verifyOfflinePairing(approved, signed, keyHex(operator)) == nil {
		t.Fatal("accepted a missing arbiter signature or untweaked operator")
	}
	for _, query := range []string{raw, partial, signed.PendingProof} {
		if _, err := build(query); err == nil {
			t.Fatal("accepted an incomplete or already co-signed lookup")
		}
	}
	tampered := signed
	p, err := ParsePSBT(signed.SignedArkTx)
	check(err)
	p.Inputs[1].Unknowns[1].Value[0] ^= 1
	tampered.SignedArkTx, err = p.B64Encode()
	check(err)
	if verify(tampered) == nil {
		t.Fatal("accepted substituted previous transaction metadata")
	}
	tampered = signed
	tampered.PendingProof = approved.PendingProof
	if verify(tampered) == nil {
		t.Fatal("accepted a missing lookup co-signature")
	}
	for _, mutate := range []func(){
		func() { points[1].Vout ^= 1 }, func() { points[1].Value ^= 1 },
		func() { program[0] ^= 1 }, func() { publication.Bytes()[0] ^= 1 },
		func() { outs[1].Value ^= 1 },
	} {
		mutate()
		if _, err := build(proof); err == nil {
			t.Fatal("accepted a modified sale")
		}
		mutate()
	}
}
