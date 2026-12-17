package bitcoin

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"sync"
	"testing"

	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcutil"
	"github.com/btcsuite/btcd/chaincfg"
	"github.com/btcsuite/btcd/txscript"
	"github.com/btcsuite/btcd/wire"
)

func TestScriptSignatureCacheKeepsFullExecutionAndConcurrentEviction(t *testing.T) {
	key, err := btcec.NewPrivateKey()
	if err != nil {
		t.Fatal(err)
	}
	script, _ := txscript.PayToTaprootScript(txscript.ComputeTaprootKeyNoScript(key.PubKey()))
	root := wire.NewMsgTx(2)
	root.AddTxIn(wire.NewTxIn(&wire.OutPoint{}, nil, nil))
	root.AddTxOut(wire.NewTxOut(100000, script))
	fetch := txscript.NewMultiPrevOutFetcher(nil)
	point := wire.OutPoint{Hash: root.TxHash()}
	fetch.AddPrevOut(point, root.TxOut[0])
	// More distinct successful signatures than the 1,024-entry library bound.
	// Concurrent callers share only the library's mutex-protected SigCache.
	transactions := make([]*wire.MsgTx, 1030)
	for i := range transactions {
		tx := wire.NewMsgTx(2)
		tx.LockTime = uint32(i)
		tx.AddTxIn(wire.NewTxIn(&point, nil, nil))
		tx.AddTxOut(wire.NewTxOut(99000, script))
		tx.TxIn[0].Witness, err = txscript.TaprootWitnessSignature(tx, txscript.NewTxSigHashes(tx, fetch), 0, 100000, script, txscript.SigHashDefault, key)
		if err != nil {
			t.Fatal(err)
		}
		transactions[i] = tx
	}
	var group sync.WaitGroup
	for worker := 0; worker < 8; worker++ {
		group.Go(func() {
			for _, tx := range transactions {
				if err := verifyScripts(tx, fetch); err != nil {
					t.Error(err)
					return
				}
			}
		})
	}
	group.Wait()
	original := transactions[0]
	if err := verifyScripts(original, fetch); err != nil {
		t.Fatal("valid signature after eviction", err)
	}
	for _, mutation := range []string{"signature", "witness", "transaction", "amount", "script"} {
		t.Run(mutation, func(t *testing.T) {
			tx := original.Copy()
			previous := txscript.NewMultiPrevOutFetcher(nil)
			output := *root.TxOut[0]
			switch mutation {
			case "signature":
				tx.TxIn[0].Witness[0][0] ^= 1
			case "witness":
				tx.TxIn[0].Witness = wire.TxWitness{tx.TxIn[0].Witness[0], []byte{1}}
			case "transaction":
				tx.TxOut[0].Value--
			case "amount":
				output.Value++
			case "script":
				output.PkScript = []byte{txscript.OP_RETURN}
			}
			previous.AddPrevOut(point, &output)
			if verifyScripts(tx, previous) == nil {
				t.Fatal("warm cache accepted changed", mutation)
			}
		})
	}
}

func TestExitGraphVerifiesEveryAncestorAndSignedSweep(t *testing.T) {
	key, err := btcec.NewPrivateKey()
	if err != nil {
		t.Fatal(err)
	}
	outputKey := txscript.ComputeTaprootKeyNoScript(key.PubKey())
	keyScript, _ := txscript.PayToTaprootScript(outputKey)
	leafScript, _ := txscript.NewScriptBuilder().AddInt64(1).AddOp(txscript.OP_CHECKSEQUENCEVERIFY).AddOp(txscript.OP_DROP).
		AddData(key.PubKey().SerializeCompressed()[1:]).AddOp(txscript.OP_CHECKSIG).Script()
	leaf := txscript.NewBaseTapLeaf(leafScript)
	tree := txscript.AssembleTaprootScriptTree(leaf)
	rootHash := tree.RootNode.TapHash()
	leafKey := txscript.ComputeTaprootOutputKey(key.PubKey(), rootHash[:])
	leafOutput, _ := txscript.PayToTaprootScript(leafKey)
	root := wire.NewMsgTx(2)
	root.AddTxIn(wire.NewTxIn(&wire.OutPoint{}, nil, nil))
	root.AddTxOut(wire.NewTxOut(100000, keyScript))
	parent := wire.NewMsgTx(2)
	parent.AddTxIn(wire.NewTxIn(&wire.OutPoint{Hash: root.TxHash()}, nil, nil))
	parent.AddTxOut(wire.NewTxOut(99000, leafOutput))
	fetch := txscript.NewCannedPrevOutputFetcher(keyScript, 100000)
	parent.TxIn[0].Witness, err = txscript.TaprootWitnessSignature(parent, txscript.NewTxSigHashes(parent, fetch), 0, 100000, keyScript, txscript.SigHashDefault, key)
	if err != nil {
		t.Fatal(err)
	}
	sweep := wire.NewMsgTx(2)
	sweep.AddTxIn(wire.NewTxIn(&wire.OutPoint{Hash: parent.TxHash()}, nil, nil))
	sweep.TxIn[0].Sequence = 1
	sweep.AddTxOut(wire.NewTxOut(98000, keyScript))
	fetch = txscript.NewCannedPrevOutputFetcher(leafOutput, 99000)
	sig, err := txscript.RawTxInTapscriptSignature(sweep, txscript.NewTxSigHashes(sweep, fetch), 0, 99000, leafOutput, leaf, txscript.SigHashDefault, key)
	if err != nil {
		t.Fatal(err)
	}
	control := tree.LeafMerkleProofs[0].ToControlBlock(key.PubKey())
	controlBytes, _ := control.ToBytes()
	sweep.TxIn[0].Witness = wire.TxWitness{sig, leafScript, controlBytes}
	address, _ := btcutil.NewAddressTaproot(outputKey.SerializeCompressed()[1:], &chaincfg.SigNetParams)
	raw := func(tx *wire.MsgTx) string {
		var buffer bytes.Buffer
		if err := tx.Serialize(&buffer); err != nil {
			t.Fatal(err)
		}
		return hex.EncodeToString(buffer.Bytes())
	}
	point := parent.TxHash().String() + ":0"
	steps := []map[string]any{
		{"kind": "bump", "parentTxid": parent.TxHash().String(), "parentHex": raw(parent), "forVtxos": []string{point}},
		{"kind": "sweep", "txid": sweep.TxHash().String(), "hex": raw(sweep), "vtxo": point, "dependsOnTxid": parent.TxHash().String(), "delay": map[string]any{"type": "blocks", "value": 1}},
	}
	pkg := map[string]any{"version": 1, "mode": "graph", "network": "mutinynet", "feeRate": 1, "sweepAddress": address.String(), "vtxos": []map[string]any{{"outpoint": point, "value": 99000}}, "steps": steps}
	roots := map[string]string{root.TxHash().String(): raw(root)}
	encoded := func() string { data, _ := json.Marshal(pkg); return string(data) }
	if err := VerifyGraphForNetwork(encoded(), roots, false, "mutinynet"); err != nil {
		t.Fatal("valid graph refused", err)
	}
	if err := VerifyGraphForNetwork(encoded(), roots, false, "mainnet"); err == nil {
		t.Fatal("Mutinynet package accepted in mainnet")
	}
	pkg["network"] = "bitcoin"
	if err := VerifyGraphForNetwork(encoded(), roots, false, "mainnet"); err == nil {
		t.Fatal("mainnet label accepted a Mutinynet destination")
	}
	mainnetAddress, err := btcutil.NewAddressTaproot(outputKey.SerializeCompressed()[1:], &chaincfg.MainNetParams)
	if err != nil {
		t.Fatal(err)
	}
	pkg["sweepAddress"] = mainnetAddress.String()
	if err := VerifyGraphForNetwork(encoded(), roots, false, "mainnet"); err != nil {
		t.Fatal("valid mainnet graph refused", err)
	}
	if err := VerifyGraphForNetwork(encoded(), roots, false, "mutinynet"); err == nil {
		t.Fatal("mainnet package accepted in Mutinynet")
	}
	pkg["network"], pkg["sweepAddress"] = "mutinynet", address.String()
	pkg["steps"] = steps[:1]
	if err := VerifyGraphForNetwork(encoded(), roots, true, "mutinynet"); err != nil {
		t.Fatal("preserving the exact terminal output failed", err)
	}
	if err := VerifyGraphForNetwork(encoded(), roots, false, "mutinynet"); err == nil {
		t.Fatal("preserved escrow misclassified as a completed wallet sweep")
	}
	pkg["steps"] = []map[string]any{}
	pkg["vtxos"] = []map[string]any{{"outpoint": root.TxHash().String() + ":0", "value": 100000}}
	if err := VerifyGraphForNetwork(encoded(), roots, true, "mutinynet"); err != nil {
		t.Fatal("already on-chain output cannot be preserved", err)
	}
	pkg["vtxos"] = []map[string]any{{"outpoint": point, "value": 99000}}
	// A valid signed principal spend disguised as an ancestor is still refused.
	pkg["steps"] = append(steps[:1:1], map[string]any{"kind": "bump", "parentTxid": sweep.TxHash().String(), "parentHex": raw(sweep), "forVtxos": []string{point}})
	if err := VerifyGraphForNetwork(encoded(), roots, true, "mutinynet"); err == nil {
		t.Fatal("a preserved output was spent by a disguised ancestor")
	}
	pkg["steps"] = steps
	if err := VerifyGraphForNetwork(encoded(), roots, true, "mutinynet"); err == nil {
		t.Fatal("escrow preservation accepted a terminal sweep")
	}
	if err := VerifyGraphForNetwork(encoded(), nil, false, "mutinynet"); err == nil {
		t.Fatal("missing root accepted")
	}
	parent.TxIn[0].Witness[0][0] ^= 1
	steps[0]["parentHex"] = raw(parent)
	pkg["steps"] = steps[:1]
	if err := VerifyGraphForNetwork(encoded(), roots, true, "mutinynet"); err == nil {
		t.Fatal("escrow preservation accepted a bad ancestor signature")
	}
	pkg["steps"] = steps
	if err := VerifyGraphForNetwork(encoded(), roots, false, "mutinynet"); err == nil {
		t.Fatal("bad ancestor signature accepted")
	}
	parent.TxIn[0].Witness[0][0] ^= 1
	steps[0]["parentHex"] = raw(parent)
	sweep.TxIn[0].Witness[0][0] ^= 1
	steps[1]["hex"] = raw(sweep)
	if err := VerifyGraphForNetwork(encoded(), roots, false, "mutinynet"); err == nil {
		t.Fatal("bad sweep signature accepted")
	}
	sweep.TxIn[0].Witness[0][0] ^= 1
	steps[1]["hex"] = raw(sweep)
	steps[1]["delay"] = map[string]any{"type": "blocks", "value": 0}
	if err := VerifyGraphForNetwork(encoded(), roots, false, "mutinynet"); err == nil {
		t.Fatal("wrong maturity accepted")
	}
	steps[1]["delay"] = map[string]any{"type": "blocks", "value": 1}
	pkg["steps"] = steps[1:]
	if err := VerifyGraphForNetwork(encoded(), roots, false, "mutinynet"); err == nil {
		t.Fatal("missing ancestor accepted")
	}
	// A combined claim is ONE transaction over the complete bound set. Verify
	// the second input with btcd too; two independently signed sweeps would expose
	// a shared secret before the entire amount was secured.
	second := wire.NewMsgTx(2)
	second.AddTxIn(wire.NewTxIn(&wire.OutPoint{Index: 1}, nil, nil))
	second.AddTxOut(wire.NewTxOut(5000, leafOutput))
	secondPoint := second.TxHash().String() + ":0"
	roots[second.TxHash().String()] = raw(second)
	combined := wire.NewMsgTx(2)
	combined.AddTxIn(wire.NewTxIn(&wire.OutPoint{Hash: parent.TxHash()}, nil, nil))
	combined.AddTxIn(wire.NewTxIn(&wire.OutPoint{Hash: second.TxHash()}, nil, nil))
	combined.AddTxOut(wire.NewTxOut(103000, keyScript))
	prevouts := txscript.NewMultiPrevOutFetcher(nil)
	prevouts.AddPrevOut(combined.TxIn[0].PreviousOutPoint, parent.TxOut[0])
	prevouts.AddPrevOut(combined.TxIn[1].PreviousOutPoint, second.TxOut[0])
	for _, input := range combined.TxIn {
		input.Sequence = 1
	}
	for i, input := range combined.TxIn {
		prev := prevouts.FetchPrevOutput(input.PreviousOutPoint)
		signature, e := txscript.RawTxInTapscriptSignature(combined, txscript.NewTxSigHashes(combined, prevouts), i, prev.Value, leafOutput, leaf, txscript.SigHashDefault, key)
		if e != nil {
			t.Fatal(e)
		}
		input.Witness = wire.TxWitness{signature, leafScript, controlBytes}
	}
	targets := []map[string]any{{"outpoint": point, "value": 99000}, {"outpoint": secondPoint, "value": 5000}}
	pkg["vtxos"] = targets
	steps[0]["forVtxos"] = []string{point, secondPoint}
	steps[1]["txid"], steps[1]["hex"] = combined.TxHash().String(), raw(combined)
	pkg["steps"] = steps
	if err := VerifyGraphForNetwork(encoded(), roots, false, "mutinynet"); err != nil {
		t.Fatal("valid atomic multi-input sweep refused", err)
	}
	pkg["vtxos"] = targets[:1]
	if VerifyGraphForNetwork(encoded(), roots, false, "mutinynet") == nil {
		t.Fatal("an unbound second input was accepted")
	}
	pkg["vtxos"] = []map[string]any{targets[0], targets[0]}
	if VerifyGraphForNetwork(encoded(), roots, false, "mutinynet") == nil {
		t.Fatal("a duplicated fragment was accepted")
	}
	pkg["vtxos"] = targets
	combined.TxIn[1].Witness[0][0] ^= 1
	steps[1]["hex"] = raw(combined)
	if VerifyGraphForNetwork(encoded(), roots, false, "mutinynet") == nil {
		t.Fatal("an invalid second signature was accepted")
	}
}
