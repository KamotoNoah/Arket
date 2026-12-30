package ark

import (
	"arket/server/internal/deployment"
	"context"
	"errors"
	"regexp"
	"slices"
	"strconv"
	"sync"
	"time"

	arkv1 "github.com/arkade-os/arkd/api-spec/protobuf/gen/ark/v1"
	"github.com/arkade-os/arkd/pkg/client-lib/client"
	grpcclient "github.com/arkade-os/arkd/pkg/client-lib/client/grpc"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"github.com/btcsuite/btcd/btcec/v2"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// Only exact, browser-signed bytes reach this public SDK client. No wallet keys,
// coin selection, Bitcoin reads or client-selected upstream URLs live here.
type Transport struct {
	client     pinnedClient
	mu         sync.Mutex
	checked    time.Time
	checkpoint string
}

func NewTransport() (*Transport, func(), error) {
	c, err := grpcclient.NewClient(deployment.ArkURL, "arket/0.1.0")
	if err != nil {
		return nil, nil, err
	}
	return &Transport{client: pinnedClient{c}}, c.Close, nil
}

// A batch always needs fresh prices and signer cutoffs. Validate that very
// response, even when Ready recently cached a successful connection check.
type pinnedClient struct{ client.Client }

func (c pinnedClient) GetInfo(ctx context.Context) (*client.Info, error) {
	info, err := c.Client.GetInfo(ctx)
	if err != nil {
		return nil, err
	}
	if info == nil || info.Network != deployment.SDKNetwork || info.SignerPubKey != deployment.Signer {
		return nil, errors.New("Ark network or signer differs")
	}
	if deployment.Mainnet && (info.CheckpointTapscript != deployment.Checkpoint ||
		info.UnilateralExitDelay != deployment.ExitDelay || info.BoardingExitDelay != deployment.BoardingDelay ||
		info.ForfeitAddress != deployment.ForfeitAddress || info.Dust != 330 || info.VtxoMinAmount != 330 ||
		info.VtxoMaxAmount != 50_000_000 || info.MaxTxWeight != 40_000 || info.MaxOpReturnOutputs != 2) {
		return nil, errors.New("mainnet Ark policy differs from this release")
	}
	return info, nil
}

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

// The public Ark client has no authoritative block clock in GetInfo. Use
// the operator's own observation, only for this exact time-based closure.
// A transport that drops ErrorDetails can still carry the full diagnostic.
var lockedClosure = regexp.MustCompile(`^FORFEIT_CLOSURE_LOCKED \(11\): (?:closure is CLTV locked, )?([0-9]+) > ([0-9]+) \(block ?time\)$`)

func ForfeitBlockTime(err error, at int64) (int64, bool) {
	st, ok := status.FromError(err)
	if !ok || at <= 0 || st.Code() != codes.FailedPrecondition {
		return 0, false
	}
	var target, current string
	for _, detail := range st.Details() {
		if d, ok := detail.(*arkv1.ErrorDetails); ok {
			if d.Code != 11 || d.Name != "FORFEIT_CLOSURE_LOCKED" || d.Metadata["type"] != "time" {
				return 0, false
			}
			target, current = d.Metadata["locktime"], d.Metadata["current_locktime"]
			break
		}
	}
	if target == "" && current == "" {
		match := lockedClosure.FindStringSubmatch(st.Message())
		if match == nil {
			return 0, false
		}
		target, current = match[1], match[2]
	}
	// Ark serializes numeric metadata via JSON, sometimes in exponent form.
	lock, err := strconv.ParseFloat(target, 64)
	if err != nil || lock != float64(at) {
		return 0, false
	}
	block, err := strconv.ParseFloat(current, 64)
	if err != nil || block < 0 || block >= lock || block != float64(int64(block)) {
		return 0, false
	}
	return int64(block), true
}

func (t *Transport) HasPending(ctx context.Context, proof string) (bool, error) {
	if err := t.Ready(ctx); err != nil {
		return false, err
	}
	values, err := t.client.GetPendingTx(ctx, proof, `{"type":"get-pending-tx","expire_at":0}`)
	return len(values) != 0, err
}

func (t *Transport) RefreshDispute(ctx context.Context, cosigner *btcec.PrivateKey, proof, message string, forfeits []string, coins []types.Vtxo, checkpoints RefreshCheckpoints) (string, string, error) {
	return RefreshEscrowBatch(ctx, t.client, cosigner, proof, message, forfeits, coins, checkpoints)
}

// A pending proof names inputs. A shared sale output may already be part
// of a different payment, even if this exact transaction is absent.
var ErrPendingInput = errors.New("Ark input has another pending spend")

func (t *Transport) PendingOffchainTx(ctx context.Context, id, proof string) (string, []string, error) {
	pending, err := t.client.GetPendingTx(ctx, proof, `{"type":"get-pending-tx","expire_at":0}`)
	if err != nil || len(pending) == 0 {
		return "", nil, err
	}
	p := pending[0]
	// The same result may be reported for both inputs. A conflicting
	// operation or two different responses for one ID require a fresh read.
	for _, observed := range pending {
		if observed.Txid != id || observed.FinalArkTx != p.FinalArkTx || !slices.Equal(observed.SignedCheckpointTxs, p.SignedCheckpointTxs) {
			return "", nil, ErrPendingInput
		}
	}
	if p.FinalArkTx == "" || len(p.SignedCheckpointTxs) == 0 {
		return "", nil, errors.New("pending Ark transaction is incomplete")
	}
	return p.FinalArkTx, p.SignedCheckpointTxs, nil
}
