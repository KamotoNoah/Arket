package httpapi

import (
	"arket/server/internal/bitcoin"
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"golang.org/x/sync/errgroup"
)

var errUnconfirmed = errors.New("Bitcoin settlement is not independently confirmed")

// A fee child can reference many independent inputs. Bound in-flight reads and
// stop on the first missing confirmation, preserving the caller's transaction order.
func (a *API) confirmedTransactions(ctx context.Context, ids []string) ([]bitcoin.TransactionObservation, error) {
	group, request := errgroup.WithContext(ctx)
	group.SetLimit(4)
	results := make([]bitcoin.TransactionObservation, len(ids))
	for i, id := range ids {
		group.Go(func() error {
			if request.Err() != nil {
				return errUnconfirmed
			}
			read, err := a.Bitcoin.Transaction(request, id)
			if err != nil || !read.Confirmed || read.Height == 0 || !market.ValidKey(read.BlockHash) || read.Raw == "" || len(read.Raw) > bitcoin.MaxTransactionHex {
				return errUnconfirmed
			}
			results[i] = read
			return nil
		})
	}
	if err := group.Wait(); err != nil {
		return nil, err
	}
	return results, nil
}

// Independent admission, never a participant's copied status label. Re-read the
// original inputs and both exact transactions through the configured provider.
// Confirmed children cannot coexist with a conflicting spend of those inputs.
func (a *API) observeBitcoinSettlement(ctx context.Context, t wire.Trade, d market.TradeDetails, parentRaw string) ([]market.BitcoinConfirmation, error) {
	state := d.Bitcoin
	if a.Bitcoin == nil || state == nil || state.Consent == nil || state.Consent.Command.Action != "bitcoin" || state.Consent.Command.Actor != market.Person(t, d, market.Executor(d)).Actor ||
		!market.Verify(state.Consent.Command.Actor, state.Consent.Signature, market.TradeCommandBytes(state.Consent.Command)) || market.TradeDigest(state.Consent.Command) != state.Digest {
		return nil, errUnconfirmed
	}
	parent, err := bitcoin.DecodeTransaction(parentRaw)
	if err != nil {
		return nil, errUnconfirmed
	}
	original, err := market.ParsePSBT(state.Parent)
	if err != nil || parent.TxHash() != original.UnsignedTx.TxHash() || len(parent.TxIn) != len(original.Inputs) || len(d.Locks) != len(parent.TxIn) || len(d.Locks) != market.EscrowLockCount {
		return nil, errUnconfirmed
	}
	for i, input := range parent.TxIn {
		lock := d.Locks[i]
		if lock.Txid != input.PreviousOutPoint.Hash.String() || lock.Vout != input.PreviousOutPoint.Index || input.Sequence != original.UnsignedTx.TxIn[i].Sequence {
			return nil, errUnconfirmed
		}
		leaf := original.Inputs[i].TaprootLeafScript
		if len(leaf) != 1 || len(input.Witness) != 4 || !bytes.Equal(input.Witness[2], leaf[0].Script) || !bytes.Equal(input.Witness[3], leaf[0].ControlBlock) {
			return nil, errUnconfirmed
		}
	}
	// Transaction IDs bind non-witness bytes; the VM below verifies the exact
	// witnesses fetched independently, including the fee sponsor's signature.
	child, err := bitcoin.DecodeTransaction(state.Child)
	if err != nil {
		return nil, errUnconfirmed
	}
	ids := []string{parent.TxHash().String(), child.TxHash().String()}
	pair, err := a.confirmedTransactions(ctx, ids)
	if err != nil || pair[0].Raw != parentRaw || pair[1].Raw != state.Child {
		return nil, errUnconfirmed
	}
	roots := make(map[string]string)
	observed := make([]market.BitcoinConfirmation, len(pair))
	for i, read := range pair {
		roots[ids[i]] = read.Raw
		observed[i] = market.BitcoinConfirmation{Txid: ids[i], Height: read.Height, BlockHash: read.BlockHash}
	}
	// Fetch each source once, only after both submitted transactions match.
	var missing []string
	for _, input := range append(parent.TxIn, child.TxIn...) {
		id := input.PreviousOutPoint.Hash.String()
		if _, ok := roots[id]; !ok {
			roots[id] = ""
			missing = append(missing, id)
		}
	}
	sources, err := a.confirmedTransactions(ctx, missing)
	if err != nil {
		return nil, errUnconfirmed
	}
	for i, source := range sources {
		roots[missing[i]] = source.Raw
	}
	for _, lock := range d.Locks {
		source, err := bitcoin.DecodeTransaction(roots[lock.Txid])
		if err != nil || source.TxHash().String() != lock.Txid || uint64(lock.Vout) >= uint64(len(source.TxOut)) {
			return nil, errUnconfirmed
		}
		out := source.TxOut[lock.Vout]
		if out.Value != lock.Value || hex.EncodeToString(out.PkScript) != lock.Script {
			return nil, errUnconfirmed
		}
	}
	if bitcoin.VerifyTransaction(parentRaw, roots) != nil || bitcoin.VerifyTransaction(state.Child, roots) != nil {
		return nil, errUnconfirmed
	}
	return observed, nil
}
