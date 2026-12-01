package ark

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/arkade-os/arkd/pkg/client-lib/client"
	grpcclient "github.com/arkade-os/arkd/pkg/client-lib/client/grpc"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"github.com/btcsuite/btcd/btcec/v2"
)

// Only exact, browser-signed bytes reach this public SDK client. No wallet keys,
// coin selection, Bitcoin reads or client-selected upstream URLs live here.
type Transport struct {
	client     client.Client
	mu         sync.Mutex
	checked    time.Time
	checkpoint string
}

func NewTransport() (*Transport, func(), error) {
	c, err := grpcclient.NewClient("https://mutinynet.arkade.sh", "arket/0.1.0")
	if err != nil {
		return nil, nil, err
	}
	return &Transport{client: c}, c.Close, nil
}

// Boarding uses the same pinned upstream client as the scoped Ark writer.

func (t *Transport) Ready(ctx context.Context) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if time.Since(t.checked) < 30*time.Second {
		return nil
	}
	info, err := t.client.GetInfo(ctx)
	if err != nil {
		return err
	}
	if info.Network != "mutinynet" || info.SignerPubKey != "03301078808e4f7bc0dadfe29e34b1df8eaf0108ef06b1722274075ebc107a127a" {
		return errors.New("Ark network or signer differs")
	}
	t.checked = time.Now()
	t.checkpoint = info.CheckpointTapscript
	return nil
}
func (t *Transport) CheckpointTapscript(ctx context.Context) (string, error) {
	if err := t.Ready(ctx); err != nil {
		return "", err
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.checkpoint, nil
}
func (t *Transport) SubmitTx(ctx context.Context, tx string, cps []string) (string, string, []string, error) {
	// The scoped writer checks Ready before committing its attempted marker.
	return t.client.SubmitTx(ctx, tx, cps)
}
func (t *Transport) FinalizeTx(ctx context.Context, id string, cps []string) error {
	return t.client.FinalizeTx(ctx, id, cps)
}

func (t *Transport) HasPending(ctx context.Context, proof string) (bool, error) {
	if err := t.Ready(ctx); err != nil {
		return false, err
	}
	values, err := t.client.GetPendingTx(ctx, proof, `{"type":"get-pending-tx","expire_at":0}`)
	return len(values) != 0, err
}

func (t *Transport) RefreshDispute(ctx context.Context, cosigner *btcec.PrivateKey, proof, message string, forfeits []string, coins []types.Vtxo, checkpoints RefreshCheckpoints) (string, string, error) {
	if err := t.Ready(ctx); err != nil {
		return "", "", err
	}
	return RefreshEscrowBatch(ctx, t.client, cosigner, proof, message, forfeits, coins, checkpoints)
}
