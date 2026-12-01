package httpapi

import (
	"arket/server/internal/ark"
	"arket/server/internal/bitcoin"
	"arket/server/internal/market"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"github.com/arkade-os/arkd/pkg/client-lib/indexer"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"github.com/btcsuite/btcd/wire"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type observedWriter struct {
	coins   []types.Vtxo
	reads   int
	txs     []string
	txReads int
}

func (o *observedWriter) GetVtxos(context.Context, ...indexer.GetVtxosOption) (*indexer.VtxosResponse, error) {
	o.reads++
	return &indexer.VtxosResponse{Vtxos: o.coins}, nil
}

func (o *observedWriter) GetVirtualTxs(context.Context, []string, ...indexer.PageOption) (*indexer.VirtualTxsResponse, error) {
	o.txReads++
	return &indexer.VirtualTxsResponse{Txs: o.txs}, nil
}

func TestObservedCompletionAllowsHandoverAndExactRetryDoesNotRescan(t *testing.T) {
	db, _ := setup(t)
	reader := &observedWriter{}
	server := httptest.NewServer((&API{Store: db, Hub: &Hub{}, Ark: &ark.Observer{Indexer: reader}}).testHandler(nil))
	defer server.Close()
	a := newWriter(t, nil)
	b := newWriter(t, a.root)
	script := append([]byte{0x51, 0x20}, bytes.Repeat([]byte{1}, 32)...)
	tx := wire.NewMsgTx(3)
	tx.AddTxIn(wire.NewTxIn(&wire.OutPoint{}, nil, nil))
	tx.AddTxOut(wire.NewTxOut(10000, script))
	packet, _ := psbt.NewFromUnsignedTx(tx)
	encoded, _ := packet.B64Encode()
	intentBytes, _ := json.Marshal(struct {
		SignedArkTx   string   `json:"signedArkTx"`
		CheckpointTxs []string `json:"checkpointTxs"`
	}{encoded, []string{encoded}})
	hash := sha256.Sum256(intentBytes)
	digest := hex.EncodeToString(hash[:])
	id := tx.TxHash().String()
	requireWriter(t, server, a.sign("claim", "0", "", "", ""), 200)
	dispatch := a.sign("dispatch", "1", id, "submit", digest)
	receipt := requireWriter(t, server, dispatch, 200)
	complete := b.sign("reconcile", "1", id, "submit", digest)
	requireWriter(t, server, complete, 409)
	requireWriter(t, server, b.sign("claim", "1", "", "", ""), 409)
	reader.txs = []string{encoded}
	reader.coins = []types.Vtxo{{Outpoint: types.Outpoint{Txid: id, VOut: 0}, Amount: 10000, Script: hex.EncodeToString(script)}}
	body := requireWriter(t, server, complete, 200)
	reads, txReads := reader.reads, reader.txReads
	reader.coins = nil
	if got := requireWriter(t, server, complete, 200); !bytes.Equal(got, body) || reader.reads != reads || reader.txReads != txReads {
		t.Fatal("completion retry changed or rescanned Ark")
	}
	requireWriter(t, server, b.sign("claim", "1", "", "", ""), 200)
	// An exact saved receipt is historical evidence, never runtime permission.
	// A new preparation at the old fence fails even if that receipt is replayed.
	if got := requireWriter(t, server, dispatch, 200); !bytes.Equal(got, receipt) {
		t.Fatal("historical dispatch receipt changed after handover")
	}
	requireWriter(t, server, a.sign("dispatch", "1", id, "submit", digest), 409)
	requireWriter(t, server, b.sign("dispatch", "2", id, "submit", digest), 409)
	changed := complete
	changed.Command.Digest = randomToken()
	changed.CoordinationSignature = hex.EncodeToString(ed25519.Sign(b.root, market.WriterBytes(changed.Command)))
	changed.DeviceSignature = hex.EncodeToString(ed25519.Sign(b.device, market.WriterBytes(changed.Command)))
	requireWriter(t, server, changed, 409)
}

func TestWithdrawalCompletionNeedsNativePayoutAndRetiredArkInputs(t *testing.T) {
	db, _ := setup(t)
	reader := &observedWriter{}
	script := append([]byte{0x51, 0x20}, bytes.Repeat([]byte{1}, 32)...)
	proofTx := wire.NewMsgTx(2)
	proofTx.AddTxIn(wire.NewTxIn(&wire.OutPoint{}, nil, nil))
	point := wire.OutPoint{Index: 1}
	point.Hash[0] = 1
	proofTx.AddTxIn(wire.NewTxIn(&point, nil, nil))
	proofTx.AddTxOut(wire.NewTxOut(20000, script))
	proof, _ := psbt.NewFromUnsignedTx(proofTx)
	proof.Inputs[1].WitnessUtxo = wire.NewTxOut(42000, script)
	encoded, _ := proof.B64Encode()
	root := wire.NewMsgTx(2)
	root.AddTxIn(wire.NewTxIn(&wire.OutPoint{Index: 77}, nil, nil))
	root.AddTxOut(wire.NewTxOut(20000, script))
	commitment, _ := psbt.NewFromUnsignedTx(root)
	rootProof, _ := commitment.B64Encode()
	var buffer bytes.Buffer
	_ = root.Serialize(&buffer)
	raw, bitcoinReads, unavailable := hex.EncodeToString(buffer.Bytes()), 0, true
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bitcoinReads++
		if unavailable {
			w.WriteHeader(503)
			return
		}
		if strings.HasSuffix(r.URL.Path, "/hex") {
			_, _ = w.Write([]byte(raw))
			return
		}
		_, _ = w.Write([]byte(`{"confirmed":false}`))
	}))
	defer provider.Close()
	api := &API{Store: db, Ark: &ark.Observer{Indexer: reader}, Bitcoin: &bitcoin.Observer{URL: provider.URL}}
	server := httptest.NewServer(api.testHandler(nil))
	defer server.Close()
	a := newWriter(t, nil)
	marshal := func(request ark.BatchRequest) string { value, _ := json.Marshal(request); return string(value) }
	initial := marshal(ark.BatchRequest{Kind: "boarding-register", Intent: &ark.BatchIntent{Proof: encoded, Message: json.RawMessage(`{"type":"register","onchain_output_indexes":[0]}`)}, Withdrawal: true})
	id := proofTx.TxHash().String()
	requireWriter(t, server, a.sign("claim", "0", "", "", ""), 200)
	submit := executionCommand(a, "1", id, "submit", initial)
	retainBatchEffect(t, db, submit, false)
	final := ark.BatchRequest{Kind: "boarding-finalize", CommitmentTx: rootProof}
	retainBatchEffect(t, db, executionCommand(a, "1", id, "finalize", marshal(final)), false)
	complete := a.sign("reconcile", "1", id, "submit", submit.Authorization.Command.Digest)
	requireWriter(t, server, complete, 409) // Bitcoin provider unavailable.
	unavailable = false
	requireWriter(t, server, complete, 409) // Native root alone does not retire inputs.
	reader.coins = []types.Vtxo{{Outpoint: types.Outpoint{Txid: point.Hash.String(), VOut: point.Index}, Amount: 42000, Script: hex.EncodeToString(script), SettledBy: strings.Repeat("ff", 32)}}
	requireWriter(t, server, complete, 409)
	reader.coins[0].SettledBy = root.TxHash().String()
	validRaw := raw
	var wrong bytes.Buffer
	_ = proofTx.Serialize(&wrong)
	raw = hex.EncodeToString(wrong.Bytes())
	requireWriter(t, server, complete, 409) // A different transaction cannot clear this fence.
	raw = validRaw
	body := requireWriter(t, server, complete, 200)
	reads, arkReads := bitcoinReads, reader.reads
	unavailable = true
	reader.coins = nil
	if retry := requireWriter(t, server, complete, 200); !bytes.Equal(retry, body) || bitcoinReads != reads || reader.reads != arkReads {
		t.Fatal("exact completion retry rescanned or changed its receipt")
	}
}

type sweptObservation struct {
	observedWriter
	responses [][]types.Vtxo
}

func (o *sweptObservation) GetVtxos(context.Context, ...indexer.GetVtxosOption) (*indexer.VtxosResponse, error) {
	o.reads++
	if len(o.responses) == 0 {
		return &indexer.VtxosResponse{}, nil
	}
	coins := o.responses[0]
	o.responses = o.responses[1:]
	return &indexer.VtxosResponse{Vtxos: coins}, nil
}
func TestSweptCompletionNeedsExactOutputAndRetiredInputsWithoutForfeitCall(t *testing.T) {
	db, _ := setup(t)
	reader := &sweptObservation{}
	server := httptest.NewServer((&API{Store: db, Ark: &ark.Observer{Indexer: reader}}).testHandler(nil))
	defer server.Close()
	a := newWriter(t, nil)
	_, initial, _, final := boardingPayloads(t)
	var batch, commitment ark.BatchRequest
	_ = json.Unmarshal([]byte(initial), &batch)
	_ = json.Unmarshal([]byte(final), &commitment)
	proof, _ := psbt.NewFromRawBytes(strings.NewReader(batch.Intent.Proof), true)
	proof.Inputs[1].WitnessUtxo = proof.UnsignedTx.TxOut[0]
	batch.Intent.Proof, _ = proof.B64Encode()
	batch.Renewal = true
	batch.SweptRecovery = true
	encoded, _ := json.Marshal(batch)
	id := proof.UnsignedTx.TxHash().String()
	requireWriter(t, server, a.sign("claim", "0", "", "", ""), 200)
	submit := executionCommand(a, "1", id, "submit", string(encoded))
	retainBatchEffect(t, db, submit, false)
	partials := ark.BatchRequest{Kind: "boarding-signatures", BatchID: id, Pubkey: "02" + strings.Repeat("01", 32), Values: map[string]string{id: strings.Repeat("01", 32)}, CommitmentTx: commitment.SignedCommitmentTx, SweptRecovery: true}
	encoded, _ = json.Marshal(partials)
	retainBatchEffect(t, db, executionCommand(a, "1", id, "signatures", string(encoded)), true)
	root, _ := psbt.NewFromRawBytes(strings.NewReader(commitment.SignedCommitmentTx), true)
	rootID := root.UnsignedTx.TxHash().String()
	output := types.Vtxo{Outpoint: types.Outpoint{Txid: strings.Repeat("aa", 32), VOut: 0}, Amount: 42000, Script: hex.EncodeToString(proof.UnsignedTx.TxOut[0].PkScript), CommitmentTxids: []string{rootID}}
	point := proof.UnsignedTx.TxIn[1].PreviousOutPoint
	input := types.Vtxo{Outpoint: types.Outpoint{Txid: point.Hash.String(), VOut: point.Index}, Amount: 42000, Script: output.Script, SettledBy: strings.Repeat("ff", 32)}
	complete := a.sign("reconcile", "1", id, "submit", submit.Authorization.Command.Digest)
	reader.responses = [][]types.Vtxo{{output}, {input}}
	requireWriter(t, server, complete, 409)
	input.SettledBy = rootID
	reader.responses = [][]types.Vtxo{{output}, {input}}
	body := requireWriter(t, server, complete, 200)
	reads := reader.reads
	if got := requireWriter(t, server, complete, 200); !bytes.Equal(got, body) || reader.reads != reads {
		t.Fatal("completion retry rescanned or changed")
	}
}
