package httpapi

import (
	"arket/server/internal/ark"
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"github.com/btcsuite/btcd/btcutil/psbt"
	btwire "github.com/btcsuite/btcd/wire"
	"strings"
)

func (a *API) writerCall(ctx context.Context, signed wire.SignedWriterCommand) (result applicationResult, failure *applicationError) {
	c := signed.Command
	if err := market.ValidateWriter(c); err != nil {
		failure = &applicationError{400, "invalid_writer", err.Error()}
		return
	}
	commandBytes := market.WriterBytes(c)
	if !market.Verify(c.Key, signed.CoordinationSignature, commandBytes) || !market.Verify(c.Device, signed.DeviceSignature, commandBytes) {
		failure = &applicationError{403, "invalid_writer_signature", "The coordination key and claimed device must sign these exact writer bytes."}
		return
	}
	if failure = a.writerScopeCall(ctx, signed, nil); failure != nil {
		return
	}
	if c.Action == "archive" {
		archive, err := a.Store.CoordinatorArchive(ctx, c.Key, c.OperationId)
		if err != nil {
			failure = internalError(err)
			return
		}
		if a.TradeAuthority == nil {
			failure = &applicationError{503, "recovery_unavailable", "Original recovery authority is unavailable."}
			return
		}
		archive.Authority = a.TradeAuthority.PublicKey
		result.Status = 200
		result.Body, _ = json.Marshal(archive)
		return
	}
	if c.Action == "reconcile" {
		if a.Ark == nil {
			failure = &applicationError{409, "writer_unobserved", "Exact Ark completion evidence is required."}
			return
		}
		if saved, found, err := a.Store.WriterResult(ctx, c); err != nil {
			failure = internalError(err)
			return
		} else if found {
			result.Status, result.Body = saved.Status, saved.Body
			return
		}
		var batch ark.BatchRequest
		initial, _ := a.Store.WriterRequest(ctx, market.WriterKey(c), c.OperationId, "submit")
		var complete bool
		var err error
		_ = json.Unmarshal(initial, &batch)
		if batch.Kind != "" && batch.Kind != "boarding-register" {
			return applicationResult{}, &applicationError{409, "writer_unobserved", "Unknown batch type. The operation remains fenced."}
		}
		if batch.Kind == "boarding-register" {
			var final ark.BatchRequest
			raw, e := a.Store.WriterRequest(ctx, c.Key, c.OperationId, "finalize")
			if e != nil && batch.SweptRecovery && batch.Renewal && !batch.Withdrawal {
				raw, e = a.Store.WriterRequest(ctx, c.Key, c.OperationId, "signatures")
				if e == nil && (json.Unmarshal(raw, &final) != nil || !final.SweptRecovery || final.Kind != "boarding-signatures") {
					failure = &applicationError{409, "writer_unobserved", "Recover the exact swept signing plan first."}
					return
				}
			}
			if e != nil || json.Unmarshal(raw, &final) != nil {
				failure = &applicationError{409, "writer_unobserved", "Recover the exact boarding commitment first."}
				return
			}
			if batch.Intent == nil {
				failure = &applicationError{409, "writer_unobserved", "Retain the original signed boarding intent."}
				return
			}
			proof, e := psbt.NewFromRawBytes(strings.NewReader(batch.Intent.Proof), true)
			encoded := final.SignedCommitmentTx
			if batch.Renewal || batch.Withdrawal {
				encoded = final.CommitmentTx
			}
			commitment, e2 := psbt.NewFromRawBytes(strings.NewReader(encoded), true)
			if e != nil || e2 != nil {
				failure = &applicationError{409, "writer_unobserved", "Boarding evidence is invalid."}
				return
			}
			var message struct {
				Native []uint32 `json:"onchain_output_indexes"`
			}
			if batch.Withdrawal {
				if json.Unmarshal(batch.Intent.Message, &message) != nil || len(message.Native) != 1 || int(message.Native[0]) >= len(proof.UnsignedTx.TxOut) || a.Bitcoin == nil {
					failure = &applicationError{409, "writer_unobserved", "Recover the exact Bitcoin withdrawal first."}
					return
				}
				// This explicit withdrawal alone may read Bitcoin. Ordinary Ark
				// completion remains on the Ark reader, without scans or a new route.
				observed, bitcoinErr := a.Bitcoin.Transaction(ctx, commitment.UnsignedTx.TxHash().String())
				data, decodeErr := hex.DecodeString(observed.Raw)
				transaction := btwire.NewMsgTx(2)
				reader := bytes.NewReader(data)
				if bitcoinErr != nil || decodeErr != nil || transaction.Deserialize(reader) != nil || reader.Len() != 0 || transaction.TxHash() != commitment.UnsignedTx.TxHash() {
					failure = &applicationError{409, "writer_unobserved", "The exact Bitcoin withdrawal is not observed. Its fence is retained."}
					return
				}
				wanted := proof.UnsignedTx.TxOut[message.Native[0]]
				matched := false
				for _, out := range transaction.TxOut {
					if out.Value == wanted.Value && out.Value > 0 && bytes.Equal(out.PkScript, wanted.PkScript) {
						matched = true
					}
				}
				if !matched {
					failure = &applicationError{409, "writer_unobserved", "Bitcoin withdrawal recipient or amount differs."}
					return
				}
			}
			complete, err = a.Ark.BoardingCompleted(ctx, commitment.UnsignedTx.TxHash().String(), proof, message.Native...)
			if complete && err == nil && (batch.Withdrawal || batch.SweptRecovery) {
				complete, err = a.Ark.BatchInputsRetired(ctx, commitment.UnsignedTx.TxHash().String(), proof)
			}
		} else {
			complete, err = a.Ark.Completed(ctx, c.OperationId)
		}
		if err != nil || !complete {
			failure = &applicationError{409, "writer_unobserved", "Ark completion is not independently observed. The operation remains fenced."}
			return
		}
	}
	out, err := a.Store.Writer(ctx, c)
	if err != nil {
		failure = internalError(err)
		return
	}
	result.Status, result.Body = out.Status, out.Body
	return
}
