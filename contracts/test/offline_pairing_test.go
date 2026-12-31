// Run from this directory with go test -count=1 after npm ci in the root.
// This module pins the operator's emulator independently of the server.
package contracts

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"os/exec"
	"strings"
	"testing"

	"github.com/arkade-os/arkd/pkg/ark-lib/intent"
	"github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/arkade-os/arkd/pkg/ark-lib/txutils"
	"github.com/arkade-os/emulator/pkg/arkade"
	"github.com/arkade-os/emulator/pkg/emulator"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/psbt/v2"
)

func TestOfflinePairing(t *testing.T) {
	cmd := exec.CommandContext(t.Context(), "node", "--import", "tsx", "offline-pairing.mjs")
	cmd.Stderr = os.Stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	var fixtures struct {
		Provider string
		Cases    []struct {
			Name, Tx, Proof string
			Checkpoints     []string
			Programs        int
			Valid           bool
		}
	}
	if err := json.Unmarshal(out, &fixtures); err != nil || len(fixtures.Cases) == 0 {
		t.Fatalf("invalid pairing fixtures: %v", err)
	}
	raw, err := hex.DecodeString(fixtures.Provider)
	if err != nil {
		t.Fatal(err)
	}
	operator, err := schnorr.ParsePubKey(raw)
	if err != nil {
		t.Fatal(err)
	}
	vm := emulator.New(arkade.DefaultComputeLimits())
	for _, f := range fixtures.Cases {
		t.Run(f.Name, func(t *testing.T) {
			parse := func(encoded string) *psbt.Packet {
				t.Helper()
				p, err := psbt.NewFromRawBytes(strings.NewReader(encoded), true)
				if err != nil {
					t.Fatal(err)
				}
				return p
			}
			tx := emulator.OffchainTx{ArkTx: parse(f.Tx)}
			for _, cp := range f.Checkpoints {
				tx.Checkpoints = append(tx.Checkpoints, parse(cp))
			}
			sign, err := vm.EmulateOffchainTx(t.Context(), tx, emulator.OffchainData{})
			if !f.Valid {
				if err == nil || len(sign) != 0 {
					t.Fatal("unauthorized funding accepted")
				}
				return
			}
			if err != nil || len(sign) != 2*f.Programs || len(sign) == 0 {
				t.Fatalf("expected authorization of all inputs and checkpoints, got %d: %v", len(sign), err)
			}
			const lookup = `{"type":"get-pending-tx","expire_at":0}`
			if err := intent.Verify(f.Proof, lookup, []*btcec.PublicKey{operator}); err != nil {
				t.Fatal(err)
			}
			// The Ark transaction can use two different operator tweaks. Each
			// checkpoint only permits the tweak for its own input.
			skip := make(map[string][]*btcec.PublicKey)
			for _, req := range sign {
				if req.Packet == tx.ArkTx && req.InputIndex >= f.Programs {
					t.Fatal("ordinary seller input requested a delegated signature")
				}
				key := arkade.ComputeArkadeScriptPublicKey(operator, req.ScriptHash)
				if len(req.ClosurePubKeys) != 2 || !bytes.Equal(schnorr.SerializePubKey(req.ClosurePubKeys[1]), schnorr.SerializePubKey(key)) {
					t.Fatal("operator key differs from the committed policy")
				}
				id := req.Packet.UnsignedTx.TxID()
				skip[id] = append(skip[id], key)
			}
			for _, cp := range tx.Checkpoints[f.Programs:] {
				skip[cp.UnsignedTx.TxID()] = []*btcec.PublicKey{operator}
				skip[tx.ArkTx.UnsignedTx.TxID()] = append(skip[tx.ArkTx.UnsignedTx.TxID()], operator)
			}
			for _, packet := range append(tx.Checkpoints, tx.ArkTx) {
				keys := skip[packet.UnsignedTx.TxID()]
				if len(keys) != len(packet.Inputs) {
					t.Fatal("operator authorization missing for a packet input")
				}
				prev, err := txutils.GetPrevOutputFetcher(packet)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := script.VerifyTapscriptSigs(packet, prev, script.WithSkipPublicKeys(keys...)); err != nil {
					t.Fatal(err)
				}
			}
		})
	}
}
