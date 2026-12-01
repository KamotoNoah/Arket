package httpapi

import (
	"arket/server/internal/bitcoin"
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"bytes"
	"context"
	"encoding/hex"
	"errors"
)

// Independent admission, never a participant's copied status label. Re-read the
// original inputs and both exact transactions through the configured provider.
// Confirmed children cannot coexist with a conflicting spend of those inputs.
func (a *API) observeBitcoinSettlement(ctx context.Context, t wire.Trade, d market.TradeDetails, parentRaw string) ([]market.BitcoinConfirmation, error) {
	invalid := errors.New("Bitcoin settlement is not independently confirmed")
	state := d.Bitcoin
	if state == nil || state.Consent == nil || state.Consent.Command.Action != "bitcoin" || state.Consent.Command.Actor != market.Person(t, d, market.Executor(d)).Actor ||
		!market.Verify(state.Consent.Command.Actor, state.Consent.Signature, market.TradeCommandBytes(state.Consent.Command)) || market.TradeDigest(state.Consent.Command) != state.Digest {
		return nil, invalid
	}
	parent, err := market.BitcoinTransaction(parentRaw)
	if err != nil {
		return nil, invalid
	}
	original, err := market.ParsePSBT(state.Parent)
	if err != nil || parent.TxHash() != original.UnsignedTx.TxHash() || len(parent.TxIn) != len(original.Inputs) {
		return nil, invalid
	}
	for i, input := range parent.TxIn {
		leaf := original.Inputs[i].TaprootLeafScript
		if len(leaf) != 1 || len(input.Witness) != 4 || !bytes.Equal(input.Witness[2], leaf[0].Script) || !bytes.Equal(input.Witness[3], leaf[0].ControlBlock) {
			return nil, invalid
		}
	}
	// Transaction IDs bind non-witness bytes; the VM below verifies the exact
	// witnesses fetched independently, including the fee sponsor's signature.
	child, err := market.BitcoinTransaction(state.Child)
	if err != nil {
		return nil, invalid
	}
	roots := make(map[string]string)
	observed := make([]market.BitcoinConfirmation, 0, 2)
	for _, tx := range []struct{ id, raw string }{{parent.TxHash().String(), parentRaw}, {child.TxHash().String(), state.Child}} {
		read, err := a.Bitcoin.Transaction(ctx, tx.id)
		if err != nil || !read.Confirmed || read.Height == 0 || !market.ValidKey(read.BlockHash) || read.Raw != tx.raw {
			return nil, invalid
		}
		roots[tx.id] = read.Raw
		observed = append(observed, market.BitcoinConfirmation{Txid: tx.id, Height: read.Height, BlockHash: read.BlockHash})
	}
	for _, input := range append(parent.TxIn, child.TxIn...) {
		id := input.PreviousOutPoint.Hash.String()
		if _, ok := roots[id]; ok {
			continue
		}
		source, err := a.Bitcoin.Transaction(ctx, id)
		if err != nil || !source.Confirmed || source.Height == 0 {
			return nil, invalid
		}
		tx, err := market.BitcoinTransaction(source.Raw)
		if err != nil || tx.TxHash() != input.PreviousOutPoint.Hash || uint64(input.PreviousOutPoint.Index) >= uint64(len(tx.TxOut)) {
			return nil, invalid
		}
		roots[id] = source.Raw
	}
	for i, lock := range d.Locks {
		source, _ := market.BitcoinTransaction(roots[lock.Txid])
		out := source.TxOut[lock.Vout]
		if out.Value != lock.Value || hex.EncodeToString(out.PkScript) != lock.Script || parent.TxIn[i].Sequence != original.UnsignedTx.TxIn[i].Sequence {
			return nil, invalid
		}
	}
	if bitcoin.VerifyTransaction(parentRaw, roots) != nil || bitcoin.VerifyTransaction(state.Child, roots) != nil {
		return nil, invalid
	}
	return observed, nil
}
