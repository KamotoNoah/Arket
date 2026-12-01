package ark

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"strings"
	"testing"

	arkscript "github.com/arkade-os/arkd/pkg/ark-lib/script"
	sdkidentity "github.com/arkade-os/go-sdk/identity"
	memorystore "github.com/arkade-os/go-sdk/identity/store/inmemory"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"github.com/btcsuite/btcd/chaincfg"
	"github.com/btcsuite/btcd/txscript"
	"github.com/btcsuite/btcd/wire"
)

func TestSharedEscrowTree(t *testing.T) {
	var v struct {
		Contract struct {
			Leaves   []string
			PKScript string `json:"pk_script"`
		}
	}
	b, err := os.ReadFile("../../../api/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	script, err := arkscript.ParseVtxoScript(v.Contract.Leaves)
	if err != nil {
		t.Fatal(err)
	}
	key, tree, err := script.TapTree()
	if err != nil {
		t.Fatal(err)
	}
	output, err := arkscript.P2TRScript(key)
	if err != nil {
		t.Fatal(err)
	}
	if hex.EncodeToString(output) != v.Contract.PKScript || len(tree.GetLeaves()) != 6 {
		t.Fatal("Go and TypeScript escrow trees disagree")
	}
}
func TestSDKIdentitySignsCustomScriptWithoutWalletOrNetwork(t *testing.T) {
	ctx := context.Background()
	identity, err := sdkidentity.NewIdentity(memorystore.NewStore())
	if err != nil {
		t.Fatal(err)
	}
	var entropy [32]byte
	if _, err = rand.Read(entropy[:]); err != nil {
		t.Fatal(err)
	}
	// Random test identity exists only in memory; never persist or print its phrase.
	password := hex.EncodeToString(entropy[:])
	if _, err = identity.Create(ctx, chaincfg.SigNetParams, password, ""); err != nil {
		t.Fatal(err)
	}
	if _, err = identity.Unlock(ctx, password); err != nil {
		t.Fatal(err)
	}
	defer identity.Lock(ctx)
	key, err := identity.NewKey(ctx)
	if err != nil {
		t.Fatal(err)
	}
	a, err := btcec.NewPrivateKey()
	if err != nil {
		t.Fatal(err)
	}
	b, err := btcec.NewPrivateKey()
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := (&arkscript.MultisigClosure{PubKeys: []*btcec.PublicKey{a.PubKey(), key.PubKey, b.PubKey()}}).Script()
	if err != nil {
		t.Fatal(err)
	}
	script, err := arkscript.ParseVtxoScript([]string{hex.EncodeToString(leaf)})
	if err != nil {
		t.Fatal(err)
	}
	outputKey, tree, err := script.TapTree()
	if err != nil {
		t.Fatal(err)
	}
	outputScript, err := arkscript.P2TRScript(outputKey)
	if err != nil {
		t.Fatal(err)
	}
	proof, err := tree.GetTaprootMerkleProof(txscript.NewBaseTapLeaf(leaf).TapHash())
	if err != nil {
		t.Fatal(err)
	}
	tx := wire.NewMsgTx(2)
	tx.AddTxIn(wire.NewTxIn(&wire.OutPoint{Index: 1}, nil, nil))
	tx.AddTxOut(wire.NewTxOut(149000, outputScript))
	packet, err := psbt.NewFromUnsignedTx(tx)
	if err != nil {
		t.Fatal(err)
	}
	packet.Inputs[0].WitnessUtxo = wire.NewTxOut(150000, outputScript)
	packet.Inputs[0].TaprootLeafScript = []*psbt.TaprootTapLeafScript{{ControlBlock: proof.ControlBlock, Script: leaf, LeafVersion: txscript.BaseLeafVersion}}
	encoded, err := packet.B64Encode()
	if err != nil {
		t.Fatal(err)
	}
	signed, err := identity.SignTransaction(ctx, encoded, map[string]string{hex.EncodeToString(outputScript): key.Id})
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := psbt.NewFromRawBytes(strings.NewReader(signed), true)
	if err != nil {
		t.Fatal(err)
	}
	sigs := parsed.Inputs[0].TaprootScriptSpendSig
	if len(sigs) != 1 || hex.EncodeToString(sigs[0].XOnlyPubKey) != hex.EncodeToString(schnorr.SerializePubKey(key.PubKey)) {
		t.Fatal("SDK signed unexpected key")
	}
	fetcher := txscript.NewCannedPrevOutputFetcher(outputScript, 150000)
	if _, err = arkscript.VerifyTapscriptSigs(parsed, fetcher, arkscript.WithSkipPublicKeys(a.PubKey(), b.PubKey())); err != nil {
		t.Fatal(err)
	}
	parsed.UnsignedTx.TxOut[0].Value--
	if _, err = arkscript.VerifyTapscriptSigs(parsed, fetcher, arkscript.WithSkipPublicKeys(a.PubKey(), b.PubKey())); err == nil {
		t.Fatal("altered payout accepted")
	}
}
