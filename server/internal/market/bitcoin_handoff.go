package market

import (
	"arket/server/internal/wire"
	"bytes"
	"context"
	"errors"
	"fmt"
	"reflect"

	"arket/server/internal/bitcoin"
	btcwire "github.com/btcsuite/btcd/wire"
)

// Groups are in dependency order. Bitcoin may require a zero-fee transaction
// and its signed fee child to be submitted in one package.
type BitcoinBroadcastGroup struct {
	Parent string `json:"parent"`
	Child  string `json:"child,omitempty"`
}
type BitcoinHandoff struct {
	Operation string                  `json:"operation"`
	Groups    []BitcoinBroadcastGroup `json:"groups"`
}

func (h BitcoinHandoff) Validate(ctx context.Context, settlement *BitcoinSettlement, read func(context.Context, string) (bitcoin.TransactionObservation, error)) error {
	invalid := errors.New("Bitcoin handoff differs from the authorized payout or ancestry")
	if !settlement.withinFeeLimit() || h.Operation != settlement.Operation || len(h.Groups) == 0 || len(h.Groups) > 257 {
		return invalid
	}
	packet, err := ParsePSBT(settlement.Parent)
	if err != nil {
		return invalid
	}
	expected := make(map[string]bool)
	for _, id := range settlement.Ancestors.Children {
		expected[id] = true
	}
	roots := make(map[string]string)
	transactions := make(map[string]*btcwire.MsgTx)
	spenders := make(map[btcwire.OutPoint]bool)
	parents := make(map[string]bool)
	var ancestorFee int64
	for i, g := range h.Groups {
		parent, err := bitcoin.DecodeTransaction(g.Parent)
		if err != nil {
			return invalid
		}
		id := parent.TxHash().String()
		last := i == len(h.Groups)-1
		if last && (id != h.Operation || id != packet.UnsignedTx.TxHash().String() || g.Child != settlement.Child) {
			return invalid
		}
		if last {
			for k, input := range parent.TxIn {
				leaf := packet.Inputs[k].TaprootLeafScript
				if len(leaf) != 1 || len(input.Witness) != 4 || !bytes.Equal(input.Witness[2], leaf[0].Script) || !bytes.Equal(input.Witness[3], leaf[0].ControlBlock) {
					return invalid
				}
			}
		}
		parents[id] = true
		for j, encoded := range []string{g.Parent, g.Child} {
			if encoded == "" && j == 1 {
				continue
			}
			tx, err := bitcoin.DecodeTransaction(encoded)
			if err != nil || len(tx.TxIn) == 0 {
				return invalid
			}
			txid := tx.TxHash().String()
			if _, seen := roots[txid]; seen {
				return invalid
			}
			if j == 1 {
				anchor := tx.TxIn[0].PreviousOutPoint
				if anchor.Hash != parent.TxHash() || uint64(anchor.Index) >= uint64(len(parent.TxOut)) || !bytes.Equal(parent.TxOut[anchor.Index].PkScript, []byte{0x51, 0x02, 0x4e, 0x73}) {
					return invalid
				}
				if !last {
					if !expected[txid] {
						return invalid
					}
					delete(expected, txid)
				}
			}
			var in, out int64
			for _, input := range tx.TxIn {
				point := input.PreviousOutPoint
				if spenders[point] {
					return invalid
				}
				spenders[point] = true
				key := point.Hash.String()
				src := transactions[key]
				if src == nil {
					if len(roots) >= 1024 {
						return invalid
					}
					observed, err := read(ctx, key)
					if err != nil {
						return fmt.Errorf("Bitcoin handoff prevout unavailable: %w", err)
					}
					src, err = bitcoin.DecodeTransaction(observed.Raw)
					if err != nil || !observed.Confirmed || observed.Height == 0 || !ValidKey(observed.BlockHash) || src.TxHash() != point.Hash {
						return invalid
					}
					transactions[key] = src
					roots[key] = observed.Raw
				}
				if uint64(point.Index) >= uint64(len(src.TxOut)) {
					return invalid
				}
				in += src.TxOut[point.Index].Value
			}
			if err := bitcoin.VerifyTransaction(encoded, roots); err != nil {
				return invalid
			}
			for _, o := range tx.TxOut {
				out += o.Value
			}
			if !last {
				ancestorFee += in - out
				if ancestorFee > settlement.Ancestors.FeeSats {
					return invalid
				}
			}
			roots[txid] = encoded
			transactions[txid] = tx
		}
	}
	// Every broadcast parent must lead to the exact payout. A fee child is
	// authorized separately by its reviewed transaction ID.
	var visit func(string)
	visit = func(id string) {
		if !parents[id] {
			return
		}
		delete(parents, id)
		for _, in := range transactions[id].TxIn {
			visit(in.PreviousOutPoint.Hash.String())
		}
	}
	visit(h.Operation)
	if len(parents) != 0 || len(expected) != 0 {
		return invalid
	}
	return nil
}

func validBitcoinHandoff(current, next wire.Trade, d TradeDetails, c wire.TradeCommand) bool {
	if c.Action != "handoff_bitcoin" || current.State != "adjudicating" || next.State != current.State || d.Bitcoin.Handoff != "" || Role(current, c.Actor) != Executor(d) {
		return false
	}
	proposed, err := ReadDetails(next)
	if err != nil || proposed.Bitcoin == nil || proposed.Bitcoin.Handoff != TradeDigest(c) {
		return false
	}
	proposed.Bitcoin.Handoff = ""
	return reflect.DeepEqual(d, proposed)
}

// Only the internal observer calls ApplyTrade as this actor. The public
// command dispatcher has no handler for setting observation progress.
func validBitcoinProgress(current, next wire.Trade, d TradeDetails, c wire.TradeCommand) bool {
	if c.Action != "admin" || c.Actor != d.Arbiter || current.State != "adjudicating" || next.State != current.State || d.Bitcoin.Handoff == "" {
		return false
	}
	proposed, e := ReadDetails(next)
	if e != nil || proposed.Bitcoin == nil || proposed.Bitcoin.Progress == nil {
		return false
	}
	proposed.Bitcoin.Progress = d.Bitcoin.Progress
	return reflect.DeepEqual(d, proposed)
}
