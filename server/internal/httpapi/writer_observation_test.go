package httpapi

import (
	"arket/server/internal/ark"
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"github.com/arkade-os/arkd/pkg/client-lib/indexer"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"net/http/httptest"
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

func observeWriter(t *testing.T, server *httptest.Server, request wire.WriterExecution) *observedWriter {
	t.Helper()
	var submitted writerSubmission
	if err := json.Unmarshal([]byte(request.Payload), &submitted); err != nil {
		t.Fatal(err)
	}
	packet, err := psbt.NewFromRawBytes(bytes.NewBufferString(submitted.SignedArkTx), true)
	if err != nil {
		t.Fatal(err)
	}
	tx := packet.UnsignedTx
	reader := &observedWriter{txs: []string{submitted.SignedArkTx}}
	for i, out := range tx.TxOut {
		reader.coins = append(reader.coins, types.Vtxo{Outpoint: types.Outpoint{Txid: tx.TxHash().String(), VOut: uint32(i)}, Amount: uint64(out.Value), Script: hex.EncodeToString(out.PkScript)})
	}
	fixtureAPI(server).Ark = &ark.Observer{Indexer: reader}
	return reader
}

func TestObservedCompletionAllowsHandoverAndExactRetryDoesNotRescan(t *testing.T) {
	db, server, a := setupTradeWriter(t)
	b := a.otherDevice(t)
	id, payload, _ := executionPayload(t, 0)
	request := executionCommand(a, "1", id, "submit", payload)
	dispatch := request.Authorization
	digest := dispatch.Command.Digest
	requireWriter(t, server, a.sign("claim", "0", "", "", ""), 200)
	executeCall(t, server, request, 200)
	receipt, found, err := db.WriterResult(t.Context(), dispatch.Command)
	if err != nil || !found || receipt.Status != 200 {
		t.Fatal("missing dispatch receipt", err)
	}
	complete := b.sign("reconcile", "1", id, "submit", digest)
	requireWriter(t, server, complete, 409)
	requireWriter(t, server, b.sign("claim", "1", "", "", ""), 409)
	reader := observeWriter(t, server, request)
	body := requireWriter(t, server, complete, 200)
	reads, txReads := reader.reads, reader.txReads
	reader.coins = nil
	if got := requireWriter(t, server, complete, 200); !bytes.Equal(got, body) || reader.reads != reads || reader.txReads != txReads {
		t.Fatal("completion retry changed or rescanned Ark")
	}
	requireWriter(t, server, b.sign("claim", "1", "", "", ""), 200)
	// An exact saved receipt is historical evidence, never runtime permission.
	// A new preparation at the old fence fails even if that receipt is replayed.
	if got, found, err := db.WriterResult(t.Context(), dispatch.Command); err != nil || !found || got.Status != 200 || !bytes.Equal(got.Body, receipt.Body) {
		t.Fatal("historical dispatch receipt changed after handover", err)
	}
	executeCall(t, server, request, 409)
	executeCall(t, server, executionCommand(a, "1", id, "submit", payload), 409)
	executeCall(t, server, executionCommand(b, "2", id, "submit", payload), 409)
	changed := complete
	changed.Command.Digest = randomToken()
	changed.CoordinationSignature = hex.EncodeToString(ed25519.Sign(b.root, market.WriterBytes(changed.Command)))
	changed.DeviceSignature = hex.EncodeToString(ed25519.Sign(b.device, market.WriterBytes(changed.Command)))
	changed.ActorSignature = &changed.CoordinationSignature
	requireWriter(t, server, changed, 409)
}
