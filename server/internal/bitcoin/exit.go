package bitcoin

import (
	"arket/server/internal/deployment"
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"strconv"
	"strings"

	"github.com/btcsuite/btcd/btcutil"
	"github.com/btcsuite/btcd/chaincfg/chainhash"
	"github.com/btcsuite/btcd/txscript"
	"github.com/btcsuite/btcd/wire"
)

// SDK 0.4.79 prepares exits but has no public complete-graph verifier. Use
// btcd's script engine, including Taproot control blocks and key-path signatures.
// This is offline material verification, never a Bitcoin maturity/spend-status check.
func VerifyExitGraph(encoded string, roots map[string]string) error {
	return VerifyGraphForNetwork(encoded, roots, false, "mutinynet")
}

// Escrow recovery transports only existing signed ancestors. The exact terminal
// output stays unspent with its original script: a timeout grants no refund or
// arbiter-only spend. Settlement is a separate, explicitly authorized action.
func VerifyEscrowGraph(encoded string, roots map[string]string) error {
	return VerifyGraphForNetwork(encoded, roots, true, "mutinynet")
}

// VerifyGraphForNetwork binds both the package label and destination script to
// the wallet's trusted deployment. The package never selects the network.
func VerifyGraphForNetwork(encoded string, roots map[string]string, preserveEscrow bool, network string) error {
	var pkg struct {
		Version      int     `json:"version"`
		Mode         string  `json:"mode"`
		Network      string  `json:"network"`
		SweepAddress string  `json:"sweepAddress"`
		FeeRate      float64 `json:"feeRate"`
		Vtxos        []struct {
			Outpoint string `json:"outpoint"`
			Value    int64  `json:"value"`
			Skipped  string `json:"skipped"`
		} `json:"vtxos"`
		Steps []struct {
			Kind          string `json:"kind"`
			ParentTxid    string `json:"parentTxid"`
			ParentHex     string `json:"parentHex"`
			Txid          string `json:"txid"`
			Hex           string `json:"hex"`
			Vtxo          string `json:"vtxo"`
			DependsOnTxid string `json:"dependsOnTxid"`
			Delay         struct {
				Type  string `json:"type"`
				Value uint32 `json:"value"`
			} `json:"delay"`
			ForVtxos []string `json:"forVtxos"`
		} `json:"steps"`
	}
	invalid := errors.New("incomplete or invalid exit graph")
	params, sdkNetwork := deployment.BitcoinNetwork(network)
	if params == nil || len(encoded) > 512*1024 || len(roots) == 0 || len(roots) > 100 || json.Unmarshal([]byte(encoded), &pkg) != nil || pkg.FeeRate < 1 ||
		pkg.Version != 1 || pkg.Mode != "graph" || pkg.Network != sdkNetwork || len(pkg.Vtxos) < 1 || len(pkg.Vtxos) > 100 ||
		preserveEscrow && len(pkg.Vtxos) != 1 || (!preserveEscrow && len(pkg.Steps) == 0) || len(pkg.Steps) > 512 {
		return invalid
	}
	targets := make(map[string]bool)
	for _, target := range pkg.Vtxos {
		if target.Skipped != "" || target.Value <= 0 || targets[target.Outpoint] {
			return invalid
		}
		targets[target.Outpoint] = true
	}
	address, err := btcutil.DecodeAddress(pkg.SweepAddress, params)
	if err != nil || !address.IsForNet(params) {
		return invalid
	}
	destination, err := txscript.PayToAddrScript(address)
	if err != nil {
		return invalid
	}
	transactions := make(map[chainhash.Hash]*wire.MsgTx)
	decode := func(id, raw string) (*wire.MsgTx, error) {
		if len(raw) > 200000 {
			return nil, invalid
		}
		data, e := hex.DecodeString(raw)
		if e != nil {
			return nil, invalid
		}
		tx := wire.NewMsgTx(2)
		reader := bytes.NewReader(data)
		if tx.Deserialize(reader) != nil || reader.Len() != 0 || tx.TxHash().String() != id {
			return nil, invalid
		}
		if transactions[tx.TxHash()] != nil {
			return nil, invalid
		}
		transactions[tx.TxHash()] = tx
		return tx, nil
	}
	for id, raw := range roots {
		if _, err = decode(id, raw); err != nil {
			return invalid
		}
	}
	var ordered []*wire.MsgTx
	sweeps := 0
	for _, step := range pkg.Steps {
		id, raw := step.ParentTxid, step.ParentHex
		if step.Kind == "sweep" {
			id, raw = step.Txid, step.Hex
		} else if step.Kind != "bump" {
			return invalid
		} else {
			if len(step.ForVtxos) < 1 || len(step.ForVtxos) > len(targets) {
				return invalid
			}
			seen := make(map[string]bool)
			for _, point := range step.ForVtxos {
				if !targets[point] || seen[point] {
					return invalid
				}
				seen[point] = true
			}
		}
		tx, e := decode(id, raw)
		if e != nil {
			return invalid
		}
		ordered = append(ordered, tx)
		if step.Kind == "sweep" {
			sweeps++
			if step.Vtxo != pkg.Vtxos[0].Outpoint || len(tx.TxIn) != len(pkg.Vtxos) || tx.TxIn[0].PreviousOutPoint.String() != step.Vtxo ||
				tx.TxIn[0].PreviousOutPoint.Hash.String() != step.DependsOnTxid || len(tx.TxOut) != 1 ||
				!bytes.Equal(tx.TxOut[0].PkScript, destination) || tx.TxOut[0].Value <= 0 {
				return invalid
			}
			for i, input := range tx.TxIn {
				if input.PreviousOutPoint.String() != pkg.Vtxos[i].Outpoint {
					return invalid // One atomic sweep covers every exact fragment.
				}
				sequence := input.Sequence
				value := sequence & wire.SequenceLockTimeMask
				typeName := "blocks"
				if sequence&wire.SequenceLockTimeIsSeconds != 0 {
					typeName = "seconds"
					value <<= wire.SequenceLockTimeGranularity
				}
				if sequence&wire.SequenceLockTimeDisabled != 0 || typeName != step.Delay.Type || value != step.Delay.Value {
					return invalid
				}
			}
		}
	}
	if (!preserveEscrow && sweeps != 1) || (preserveEscrow && sweeps != 0) {
		return invalid
	}
	seenInputs := make(map[wire.OutPoint]bool)
	for _, tx := range ordered {
		fetcher := txscript.NewMultiPrevOutFetcher(nil)
		var inValue, outValue int64
		for _, input := range tx.TxIn {
			parent := transactions[input.PreviousOutPoint.Hash]
			if parent == nil || uint64(input.PreviousOutPoint.Index) >= uint64(len(parent.TxOut)) || seenInputs[input.PreviousOutPoint] {
				return invalid
			}
			seenInputs[input.PreviousOutPoint] = true
			prev := parent.TxOut[input.PreviousOutPoint.Index]
			if prev.Value < 0 || inValue > math.MaxInt64-prev.Value {
				return invalid
			}
			inValue += prev.Value
			fetcher.AddPrevOut(input.PreviousOutPoint, prev)
		}
		for _, output := range tx.TxOut {
			if output.Value < 0 || outValue > math.MaxInt64-output.Value {
				return invalid
			}
			outValue += output.Value
		}
		if outValue > inValue || len(tx.TxIn) == 0 {
			return invalid
		}
		if verifyScripts(tx, fetcher) != nil {
			return invalid
		}
	}
	for _, target := range pkg.Vtxos {
		parts := strings.Split(target.Outpoint, ":")
		if len(parts) != 2 {
			return invalid
		}
		hash, e := chainhash.NewHashFromStr(parts[0])
		if e != nil {
			return invalid
		}
		index, e := strconv.ParseUint(parts[1], 10, 32)
		if e != nil {
			return invalid
		}
		parent := transactions[*hash]
		if parent == nil || index >= uint64(len(parent.TxOut)) || parent.TxOut[index].Value != target.Value {
			return invalid
		}
		if preserveEscrow && seenInputs[wire.OutPoint{Hash: *hash, Index: uint32(index)}] {
			return invalid // An "ancestor" must never spend the protected escrow.
		}
		if preserveEscrow {
			needed := make(map[chainhash.Hash]bool)
			var visit func(chainhash.Hash)
			visit = func(id chainhash.Hash) {
				if needed[id] {
					return
				}
				needed[id] = true
				if _, root := roots[id.String()]; root {
					return
				}
				if tx := transactions[id]; tx != nil {
					for _, input := range tx.TxIn {
						visit(input.PreviousOutPoint.Hash)
					}
				}
			}
			visit(*hash)
			for id := range transactions {
				if !needed[id] {
					return invalid
				} // No unrelated signed transaction may ride along.
			}
		}
	}
	return nil
}
