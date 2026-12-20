package bitcoin

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"arket/server/test/walletfixture"
	oldscript "github.com/btcsuite/btcd/txscript"
	"github.com/btcsuite/btcd/txscript/v2"
	oldwire "github.com/btcsuite/btcd/wire"
	"github.com/btcsuite/btcd/wire/v2"
)

// Exercise the normal wire adapter and full standard flags; no input is exempt.
func TestSDKAnchorStandardFlags(t *testing.T) {
	fixture := anchorFixture(t, false)
	for _, vector := range fixture.Vectors {
		t.Run(vector.Maker+"-maker/"+vector.Owner+"-bond", func(t *testing.T) {
			parent, child := anchorTx(t, vector.Parent), anchorTx(t, vector.Child)
			prevouts := txscript.NewMultiPrevOutFetcher(nil)
			for _, raw := range vector.Roots {
				root := anchorTx(t, raw)
				for i, output := range root.TxOut {
					prevouts.AddPrevOut(wire.OutPoint{Hash: root.TxHash(), Index: uint32(i)}, output)
				}
			}
			if err := anchorScripts(parent, prevouts); err != nil {
				t.Fatal("SDK participant+arbiter return", err)
			}
			for i, output := range parent.TxOut {
				prevouts.AddPrevOut(wire.OutPoint{Hash: parent.TxHash(), Index: uint32(i)}, output)
			}
			if parent.Version != 3 || child.Version != 3 || parent.TxOut[0].Value != 10000 ||
				!bytes.Equal(parent.TxOut[1].PkScript, []byte{0x51, 0x02, 0x4e, 0x73}) {
				t.Fatal("changed fixed return or anchor")
			}
			if err := anchorScripts(child, prevouts); err != nil {
				t.Fatal("public v2 engine must verify anchor AND fee-key signature", err)
			}
			badParent := parent.Copy()
			badParent.TxOut[0].Value--
			if anchorScripts(badParent, prevouts) == nil {
				t.Fatal("altered full bond return accepted")
			}
			bad := child.Copy()
			bad.TxIn[1].Witness[0][0] ^= 1
			if anchorScripts(bad, prevouts) == nil {
				t.Fatal("invalid fee-key signature accepted")
			}
			bad = child.Copy()
			bad.TxOut[0].Value--
			if anchorScripts(bad, prevouts) == nil {
				t.Fatal("altered fee/change accepted")
			}
			feePoint := child.TxIn[1].PreviousOutPoint
			feeOutput := prevouts.FetchPrevOutput(feePoint)
			prevouts.AddPrevOut(feePoint, wire.NewTxOut(feeOutput.Value+1, feeOutput.PkScript))
			if anchorScripts(child, prevouts) == nil {
				t.Fatal("altered fee prevout amount accepted")
			}
			prevouts.AddPrevOut(feePoint, feeOutput)
			// P2A is intentionally anyone-can-spend, including nonempty witness.
			// Do not invent a signature/empty-witness rule or generalize it to all v1.
			bad = child.Copy()
			bad.TxIn[0].Witness = wire.TxWitness{[]byte{1}}
			if err := anchorScripts(bad, prevouts); err != nil {
				t.Fatal("native P2A semantics", err)
			}
			unknown := wire.NewTxOut(0, []byte{0x51, 0x02, 0x4e, 0x74})
			prevouts.AddPrevOut(child.TxIn[0].PreviousOutPoint, unknown)
			err := anchorScripts(child, prevouts)
			var scriptError txscript.Error
			if !errors.As(err, &scriptError) || scriptError.ErrorCode != txscript.ErrDiscourageUpgradableWitnessProgram {
				t.Fatalf("unknown short v1 program must still be rejected: %v", err)
			}
		})
	}
}

func TestSDKAnchorRegtestPackage(t *testing.T) {
	if os.Getenv("ARKET_BITCOIND") == "" {
		t.Skip("set ARKET_BITCOIND to a local Bitcoin Core 29.2 executable; fresh network-disabled regtest only")
	}
	fixture := anchorFixture(t, true)
	if fixture.Core != "29.2 isolated regtest" || len(fixture.Measurements) != 4 {
		t.Fatal("isolated-node proof did not complete")
	}
	for _, sample := range fixture.Measurements {
		t.Log("isolated regtest fixture:", string(sample))
	}
}

type anchorVector struct {
	Maker, Owner, Parent, Child string
	Roots                       map[string]string
}
type anchorProof struct {
	Vectors      []anchorVector
	Measurements []json.RawMessage
	Core         string
}

func anchorFixture(t *testing.T, core bool) anchorProof {
	t.Helper()
	walletfixture.RequireNode(t)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--import", "tsx", "web/test/anchor-policy-fixture.ts")
	command.Dir = filepath.Join("..", "..", "..")
	command.Env = os.Environ()
	if !core {
		command.Env = append(command.Env, "ARKET_BITCOIND=")
	}
	var output, stderr bytes.Buffer
	command.Stdout, command.Stderr = &output, &stderr
	if err := command.Run(); err != nil {
		// Never dump stdout: it carries the synthetic signed transaction vectors.
		t.Fatalf("anchor SDK fixture: %v; %s", err, stderr.String())
	}
	var fixture anchorProof
	if json.Unmarshal(output.Bytes(), &fixture) != nil || len(fixture.Vectors) != 4 {
		t.Fatal("incomplete anchor fixture result")
	}
	return fixture
}

func anchorTx(t *testing.T, raw string) *wire.MsgTx {
	t.Helper()
	data, err := hex.DecodeString(raw)
	if err != nil {
		t.Fatal(err)
	}
	var tx wire.MsgTx
	if err := tx.Deserialize(bytes.NewReader(data)); err != nil {
		t.Fatal(err)
	}
	return &tx
}

func anchorScripts(tx *wire.MsgTx, prevouts *txscript.MultiPrevOutFetcher) error {
	var encoded bytes.Buffer
	if err := tx.Serialize(&encoded); err != nil {
		return err
	}
	var source oldwire.MsgTx
	if err := source.Deserialize(&encoded); err != nil {
		return err
	}
	previous := oldscript.NewMultiPrevOutFetcher(nil)
	for i, input := range source.TxIn {
		output := prevouts.FetchPrevOutput(tx.TxIn[i].PreviousOutPoint)
		previous.AddPrevOut(input.PreviousOutPoint, oldwire.NewTxOut(output.Value, output.PkScript))
	}
	return verifyScripts(&source, previous)
}
