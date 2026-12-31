package ark

import (
	"arket/server/internal/deployment"
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"strings"
	"time"

	arkv1 "github.com/arkade-os/arkd/api-spec/protobuf/gen/ark/v1"
	"github.com/arkade-os/arkd/pkg/client-lib/indexer"
	grpcindexer "github.com/arkade-os/arkd/pkg/client-lib/indexer/grpc"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"github.com/btcsuite/btcd/txscript"
	"github.com/btcsuite/btcd/wire"
	"golang.org/x/sync/errgroup"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
)

// One fixed Ark reader, never a client-selected provider or a Bitcoin reader.
// An observed transaction may already be spent: completion is not spendability.
type Observer struct {
	Notifications arkv1.IndexerServiceClient
	Indexer       interface {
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
	observer := &Observer{Indexer: reader}
	host, tls := strings.CutPrefix(deployment.ArkURL, "https://")
	if !tls {
		return observer, reader.Close, nil
	}
	// The SDK's reconnecting reader can block sending after cancellation
	// and its connection is private. Use a lazy TLS channel for short-lived
	// subscriptions only. No connection is made until the first request.
	conn, err := grpc.NewClient(host+":443", grpc.WithTransportCredentials(credentials.NewTLS(nil)),
		grpc.WithDisableServiceConfig(), grpc.WithIdleTimeout(30*time.Second))
	if err != nil {
		reader.Close()
		return nil, nil, err
	}
	observer.Notifications = arkv1.NewIndexerServiceClient(conn)
	return observer, func() { _ = conn.Close(); reader.Close() }, nil
}

func (o *Observer) Completed(ctx context.Context, id string) (bool, error) {
	return o.completed(ctx, id, nil)
}

// CompletedPayout knows the approved transaction before either indexer read.
// Its txid commits to the exact outputs, so we can check them concurrently.
// Neither the saved payout nor its outputs alone prove completion.
func (o *Observer) CompletedPayout(ctx context.Context, id string, tx *wire.MsgTx) (bool, error) {
	if tx == nil || len(tx.TxOut) > 100 || tx.TxID() != id {
		return false, errors.New("payout differs from operation")
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	group, request := errgroup.WithContext(ctx)
	group.Go(func() error {
		_, err := o.virtualPayment(request, id, nil)
		return err
	})
	var seen bool
	group.Go(func() error {
		var err error
		seen, err = o.paymentOutputs(request, id, tx)
		return err
	})
	if err := group.Wait(); err != nil {
		return false, err
	}
	return seen, nil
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
	tx, err := o.virtualPayment(ctx, id, spent)
	if err != nil {
		return false, err
	}
	return o.paymentOutputs(ctx, id, tx)
}

func (o *Observer) virtualPayment(ctx context.Context, id string, spent *types.Vtxo) (*wire.MsgTx, error) {
	// The txid commits to every input/output. Reconstruct the accepted
	// transaction through the SDK instead of uploading a wallet recovery record.
	ids := []string{id}
	if spent != nil {
		ids = append(ids, spent.SpentBy)
	}
	virtual, err := o.Indexer.GetVirtualTxs(ctx, ids)
	if err != nil {
		return nil, err
	}
	if len(virtual.Txs) != len(ids) || virtual.Page != nil && virtual.Page.Current < virtual.Page.Total {
		return nil, errors.New("transaction is not independently available")
	}
	var tx, checkpoint *psbt.Packet
	for _, raw := range virtual.Txs {
		if len(raw) > MaxFinancialPSBTChars {
			return nil, errors.New("transaction exceeds observation limit")
		}
		packet, err := psbt.NewFromRawBytes(strings.NewReader(raw), true)
		if err != nil {
			return nil, err
		}
		txid := packet.UnsignedTx.TxID()
		if txid == id {
			tx = packet
		} else if spent != nil && txid == spent.SpentBy {
			checkpoint = packet
		}
	}
	if tx == nil || len(tx.UnsignedTx.TxOut) > 100 {
		return nil, errors.New("submission evidence does not match operation")
	}
	if spent != nil {
		if checkpoint == nil || len(checkpoint.Inputs) != 1 {
			return nil, errors.New("missing spending checkpoint")
		}
		point := checkpoint.UnsignedTx.TxIn[0].PreviousOutPoint
		if point.Hash.String() != spent.Txid || point.Index != spent.VOut {
			return nil, errors.New("checkpoint spends a different input")
		}
		found := false
		for _, in := range tx.UnsignedTx.TxIn {
			if in.PreviousOutPoint.Index == 0 && in.PreviousOutPoint.Hash.String() == spent.SpentBy {
				found = true
				break
			}
		}
		if !found {
			return nil, errors.New("payment does not spend the reported checkpoint")
		}
	}
	return tx.UnsignedTx, nil
}

func (o *Observer) paymentOutputs(ctx context.Context, id string, tx *wire.MsgTx) (bool, error) {
	expected := make(map[types.Outpoint]int)
	var points []types.Outpoint
	for vout, output := range tx.TxOut {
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
		output := tx.TxOut[vout]
		if coin.Amount != uint64(output.Value) || coin.Script != hex.EncodeToString(output.PkScript) {
			return false, errors.New("observed output differs")
		}
		seen[coin.Outpoint] = true
	}
	return len(seen) == len(expected), nil
}
