package bitcoin

import (
	"bytes"
	"encoding/hex"
	"errors"

	oldscript "github.com/btcsuite/btcd/txscript"
	"github.com/btcsuite/btcd/txscript/v2"
	oldwire "github.com/btcsuite/btcd/wire"
	"github.com/btcsuite/btcd/wire/v2"
)

// MaxTransactionHex bounds the encoded transaction accepted for settlement.
const MaxTransactionHex = 2 * 100000

func DecodeTransaction(raw string) (*oldwire.MsgTx, error) {
	if len(raw) > MaxTransactionHex {
		return nil, errors.New("invalid Bitcoin transaction")
	}
	data, err := hex.DecodeString(raw)
	if err != nil {
		return nil, errors.New("invalid Bitcoin transaction")
	}
	reader := bytes.NewReader(data)
	var tx oldwire.MsgTx
	if tx.Deserialize(reader) != nil || reader.Len() != 0 {
		return nil, errors.New("invalid Bitcoin transaction")
	}
	return &tx, nil
}

// Exact transaction verification shares the same VM as saved graph admission.
// Prevouts are authenticated separately by the caller's graph or chain reader.
func VerifyTransaction(encoded string, roots map[string]string) error {
	tx, err := DecodeTransaction(encoded)
	if err != nil {
		return err
	}
	fetcher := oldscript.NewMultiPrevOutFetcher(nil)
	seen := make(map[oldwire.OutPoint]bool)
	var inputs, outputs int64
	for _, input := range tx.TxIn {
		parent, err := DecodeTransaction(roots[input.PreviousOutPoint.Hash.String()])
		if err != nil || parent.TxHash() != input.PreviousOutPoint.Hash || uint64(input.PreviousOutPoint.Index) >= uint64(len(parent.TxOut)) || seen[input.PreviousOutPoint] {
			return errors.New("Bitcoin prevout differs")
		}
		seen[input.PreviousOutPoint] = true
		output := parent.TxOut[input.PreviousOutPoint.Index]
		if output.Value < 0 || output.Value > btcSupply-inputs {
			return errors.New("Bitcoin input amount differs")
		}
		inputs += output.Value
		fetcher.AddPrevOut(input.PreviousOutPoint, output)
	}
	for _, output := range tx.TxOut {
		if output.Value < 0 || output.Value > btcSupply-outputs {
			return errors.New("Bitcoin output amount differs")
		}
		outputs += output.Value
	}
	if len(tx.TxIn) == 0 || len(tx.TxOut) == 0 || outputs > inputs {
		return errors.New("Bitcoin amounts differ")
	}
	return verifyScripts(tx, fetcher)
}

const btcSupply = int64(21000000 * 100000000)

// Bound successful signature reuse; every input still executes the full public
// VM with standard flags and the original graph/binding checks.
var scriptSignatures = txscript.NewSigCache(1024)

// The SDK still exposes v1 wire types. Serialize across that public boundary;
// verifier support grants no signing or fallback execution authority.
func verifyScripts(source *oldwire.MsgTx, previous *oldscript.MultiPrevOutFetcher) error {
	var data bytes.Buffer
	if err := source.Serialize(&data); err != nil {
		return err
	}
	var tx wire.MsgTx
	if err := tx.Deserialize(&data); err != nil {
		return err
	}
	fetcher := txscript.NewMultiPrevOutFetcher(nil)
	for i, input := range tx.TxIn {
		output := previous.FetchPrevOutput(source.TxIn[i].PreviousOutPoint)
		fetcher.AddPrevOut(input.PreviousOutPoint, wire.NewTxOut(output.Value, output.PkScript))
	}
	hashes := txscript.NewTxSigHashes(&tx, fetcher)
	for i, input := range tx.TxIn {
		output := fetcher.FetchPrevOutput(input.PreviousOutPoint)
		engine, err := txscript.NewEngine(output.PkScript, &tx, i, txscript.StandardVerifyFlags, scriptSignatures, hashes, output.Value, fetcher)
		if err != nil {
			return err
		}
		if err = engine.Execute(); err != nil {
			return err
		}
	}
	return nil
}
