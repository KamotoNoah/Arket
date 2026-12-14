package ark

import (
	"arket/server/internal/deployment"
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/arkade-os/arkd/pkg/client-lib/indexer"
	grpcindexer "github.com/arkade-os/arkd/pkg/client-lib/indexer/grpc"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"github.com/btcsuite/btcd/txscript"
)

// One fixed Ark reader, never a client-selected provider or a Bitcoin reader.
// An observed transaction may already be spent: completion is not spendability.
type Observer struct {
	Indexer interface {
		GetVtxos(context.Context, ...indexer.GetVtxosOption) (*indexer.VtxosResponse, error)
		GetVirtualTxs(context.Context, []string, ...indexer.PageOption) (*indexer.VirtualTxsResponse, error)
	}
}

// Includes the provider's added PSBT signatures. Keep this in sync with the
// worker's financial decoder.
const MaxFinancialPSBTChars = 128_000

type FundingOutput struct {
	types.Outpoint
	Script string
	Amount uint64
}

// A seller can use multiple wallet inputs alongside the published bond.
const MaxFundingObservation = 100

// ExactUnspent reads only the expected outpoints. Contract and amount policy
// is verified by the caller before this provider observation.
func (o *Observer) ExactUnspent(ctx context.Context, outputs []FundingOutput) ([]types.Vtxo, error) {
	observed, err := o.FundingSnapshot(ctx, outputs)
	if err != nil {
		return nil, err
	}
	return ExactFundingGroup(observed, outputs)
}

// FundingSnapshot reads a bounded, exact set once. Missing outputs are left
// absent so independently authorized groups can be classified separately.
func (o *Observer) FundingSnapshot(ctx context.Context, outputs []FundingOutput) (map[types.Outpoint]types.Vtxo, error) {
	if len(outputs) == 0 || len(outputs) > MaxFundingObservation {
		return nil, errors.New("invalid funding observation size")
	}
	points := make([]types.Outpoint, len(outputs))
	wanted := make(map[types.Outpoint]bool, len(outputs))
	for i, out := range outputs {
		if wanted[out.Outpoint] {
			return nil, errors.New("duplicate funding outpoint")
		}
		wanted[out.Outpoint] = true
		points[i] = out.Outpoint
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	result, err := o.Indexer.GetVtxos(ctx, indexer.WithOutpoints(points))
	if err != nil {
		return nil, err
	}
	if result.Page != nil && result.Page.Current < result.Page.Total {
		return nil, errors.New("incomplete funding observation")
	}
	observed := make(map[types.Outpoint]types.Vtxo, len(result.Vtxos))
	for _, v := range result.Vtxos {
		if _, exists := observed[v.Outpoint]; exists || !wanted[v.Outpoint] {
			return nil, errors.New("unexpected funding outpoint")
		}
		observed[v.Outpoint] = v
	}
	return observed, nil
}

func ExactFundingGroup(observed map[types.Outpoint]types.Vtxo, outputs []FundingOutput) ([]types.Vtxo, error) {
	if len(outputs) == 0 || len(outputs) > MaxFundingObservation {
		return nil, errors.New("invalid funding observation size")
	}
	coins := make([]types.Vtxo, len(outputs))
	seen := make(map[types.Outpoint]bool, len(outputs))
	for i, out := range outputs {
		v, ok := observed[out.Outpoint]
		if !ok || seen[out.Outpoint] || v.Outpoint != out.Outpoint || v.Script != out.Script || v.Amount != out.Amount || v.Spent || v.Unrolled || len(v.Assets) != 0 {
			return nil, errors.New("funding is absent, spent or differs")
		}
		seen[out.Outpoint] = true
		coins[i] = v
	}
	return coins, nil
}

// A fresh receive script has one exact boarding output. The signed initial
// intent binds its script/value; the saved commitment binds the batch. This
// bounded Ark-only read is completion evidence, never current spendability.
func (o *Observer) BoardingCompleted(ctx context.Context, commitment string, proof *psbt.Packet, native ...uint32) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var script []byte
	var amount int64
	for i, out := range proof.UnsignedTx.TxOut {
		if slices.Contains(native, uint32(i)) {
			continue // Native withdrawal evidence is checked by the Bitcoin reader.
		}
		if out.Value > 0 && txscript.IsPayToTaproot(out.PkScript) {
			if script != nil {
				return false, errors.New("multiple boarding recipients")
			}
			script = out.PkScript
			amount = out.Value
		}
	}
	if script == nil {
		if len(native) == 1 {
			return true, nil // Native evidence and original input retirement are checked separately.
		}
		return false, errors.New("missing boarding recipient")
	}
	result, err := o.Indexer.GetVtxos(ctx, indexer.WithScripts([]string{hex.EncodeToString(script)}))
	if err != nil {
		return false, err
	}
	if result.Page != nil && result.Page.Current < result.Page.Total || len(result.Vtxos) > 100 {
		return false, errors.New("boarding observation exceeds bound")
	}
	matched := 0
	for _, coin := range result.Vtxos {
		if !slices.Contains(coin.CommitmentTxids, commitment) {
			continue
		}
		if coin.Script != hex.EncodeToString(script) || coin.Amount != uint64(amount) {
			return false, errors.New("boarding output differs")
		}
		matched++
	}
	return matched == 1, nil
}

// A native payout alone cannot retire another batch's still-spendable inputs.
// Observe only the exact signed intent inputs; absence stays inconclusive.
func (o *Observer) BatchInputsRetired(ctx context.Context, commitment string, proof *psbt.Packet) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if len(proof.Inputs) < 2 || len(proof.Inputs) > 101 {
		return false, errors.New("invalid batch input scope")
	}
	points := make([]types.Outpoint, 0, len(proof.Inputs)-1)
	expected := make(map[types.Outpoint]int)
	for i, input := range proof.UnsignedTx.TxIn[1:] {
		point := types.Outpoint{Txid: input.PreviousOutPoint.Hash.String(), VOut: input.PreviousOutPoint.Index}
		if _, duplicate := expected[point]; duplicate {
			return false, errors.New("duplicate batch input")
		}
		expected[point] = i + 1
		points = append(points, point)
	}
	result, err := o.Indexer.GetVtxos(ctx, indexer.WithOutpoints(points))
	if err != nil {
		return false, err
	}
	if result.Page != nil && result.Page.Current < result.Page.Total || len(result.Vtxos) > len(points) {
		return false, errors.New("batch input observation exceeds bound")
	}
	seen := make(map[types.Outpoint]bool)
	retired := 0
	for _, coin := range result.Vtxos {
		i, found := expected[coin.Outpoint]
		if !found || seen[coin.Outpoint] || proof.Inputs[i].WitnessUtxo == nil || coin.Amount != uint64(proof.Inputs[i].WitnessUtxo.Value) || coin.Script != hex.EncodeToString(proof.Inputs[i].WitnessUtxo.PkScript) {
			return false, errors.New("batch input observation differs")
		}
		seen[coin.Outpoint] = true
		if coin.SettledBy == commitment {
			retired++
		}
	}
	return retired == len(points), nil
}

func NewObserver() (*Observer, func(), error) {
	reader, err := grpcindexer.NewClient(deployment.ArkURL)
	if err != nil {
		return nil, nil, err
	}
	return &Observer{Indexer: reader}, reader.Close, nil
}

func (o *Observer) Completed(ctx context.Context, id string) (bool, error) {
	return o.completed(ctx, id, nil)
}

// CompletedSpend also binds a reported conflicting spend to the checkpoint
// listed on the spent VTXO. An unrelated completed payment cannot retire it.
func (o *Observer) CompletedSpend(ctx context.Context, v types.Vtxo) (bool, error) {
	if !v.Spent || v.SpentBy == "" || v.ArkTxid == "" {
		return false, nil
	}
	return o.completed(ctx, v.ArkTxid, &v)
}

func (o *Observer) completed(ctx context.Context, id string, spent *types.Vtxo) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	// The txid commits to every input/output. Reconstruct the accepted
	// transaction through the SDK instead of uploading a wallet recovery record.
	ids := []string{id}
	if spent != nil {
		ids = append(ids, spent.SpentBy)
	}
	virtual, err := o.Indexer.GetVirtualTxs(ctx, ids)
	if err != nil {
		return false, err
	}
	if len(virtual.Txs) != len(ids) || virtual.Page != nil && virtual.Page.Current < virtual.Page.Total {
		return false, errors.New("transaction is not independently available")
	}
	var tx, checkpoint *psbt.Packet
	for _, raw := range virtual.Txs {
		if len(raw) > MaxFinancialPSBTChars {
			return false, errors.New("transaction exceeds observation limit")
		}
		packet, err := psbt.NewFromRawBytes(strings.NewReader(raw), true)
		if err != nil {
			return false, err
		}
		txid := packet.UnsignedTx.TxID()
		if txid == id {
			tx = packet
		} else if spent != nil && txid == spent.SpentBy {
			checkpoint = packet
		}
	}
	if tx == nil || len(tx.UnsignedTx.TxOut) > 100 {
		return false, errors.New("submission evidence does not match operation")
	}
	if spent != nil {
		if checkpoint == nil || len(checkpoint.Inputs) != 1 {
			return false, errors.New("missing spending checkpoint")
		}
		point := checkpoint.UnsignedTx.TxIn[0].PreviousOutPoint
		if point.Hash.String() != spent.Txid || point.Index != spent.VOut {
			return false, errors.New("checkpoint spends a different input")
		}
		found := false
		for _, in := range tx.UnsignedTx.TxIn {
			if in.PreviousOutPoint.Index == 0 && in.PreviousOutPoint.Hash.String() == spent.SpentBy {
				found = true
				break
			}
		}
		if !found {
			return false, errors.New("payment does not spend the reported checkpoint")
		}
	}
	expected := make(map[types.Outpoint]int)
	var points []types.Outpoint
	for vout, output := range tx.UnsignedTx.TxOut {
		if output.Value == 0 && (bytes.Equal(output.PkScript, []byte{0x51, 0x02, 0x4e, 0x73}) ||
			len(output.PkScript) > 0 && output.PkScript[0] == txscript.OP_RETURN) {
			continue
		}
		// The SDK parks change below the 330-sat dust threshold as OP_RETURN
		// followed by the wallet's 32-byte key. The exact txid binds this
		// amount and script, but the output is excluded from the P2TR check.
		if output.Value > 0 && output.Value < 330 && len(output.PkScript) == 34 &&
			output.PkScript[0] == txscript.OP_RETURN && output.PkScript[1] == txscript.OP_DATA_32 {
			continue
		}
		if output.Value <= 0 || !txscript.IsPayToTaproot(output.PkScript) {
			return false, errors.New("unsupported Ark output")
		}
		point := types.Outpoint{Txid: id, VOut: uint32(vout)}
		expected[point] = vout
		points = append(points, point)
	}
	if len(points) == 0 {
		return false, errors.New("no Ark outputs")
	}
	result, err := o.Indexer.GetVtxos(ctx, indexer.WithOutpoints(points))
	if err != nil {
		return false, err
	}
	if result.Page != nil && result.Page.Current < result.Page.Total {
		return false, errors.New("unexpected observation pagination")
	}
	seen := make(map[types.Outpoint]bool)
	for _, coin := range result.Vtxos {
		vout, ok := expected[coin.Outpoint]
		if !ok || seen[coin.Outpoint] {
			return false, errors.New("unexpected observed output")
		}
		output := tx.UnsignedTx.TxOut[vout]
		if coin.Amount != uint64(output.Value) || coin.Script != hex.EncodeToString(output.PkScript) {
			return false, errors.New("observed output differs")
		}
		seen[coin.Outpoint] = true
	}
	return len(seen) == len(expected), nil
}
