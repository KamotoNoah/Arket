package ark

import (
	"context"
	"errors"
	"slices"
	"testing"

	arkv1 "github.com/arkade-os/arkd/api-spec/protobuf/gen/ark/v1"
	"github.com/arkade-os/arkd/pkg/client-lib/client"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type pendingClient struct {
	client.Client
	pending []client.AcceptedOffchainTx
	err     error
}

func (c pendingClient) GetPendingTx(_ context.Context, proof, message string) ([]client.AcceptedOffchainTx, error) {
	if proof != "both inputs" || message != `{"type":"get-pending-tx","expire_at":0}` {
		return nil, errors.New("unexpected pending proof")
	}
	return c.pending, c.err
}

func TestPendingOffchainTxRequiresUnambiguousLookup(t *testing.T) {
	type accepted = client.AcceptedOffchainTx
	own := accepted{Txid: "own", FinalArkTx: "saved", SignedCheckpointTxs: []string{"sale", "deposit"}}
	other := accepted{Txid: "other", FinalArkTx: "foreign", SignedCheckpointTxs: []string{"shared sale"}}
	for _, trial := range []struct {
		name    string
		pending []accepted
		lookup  error
		want    error
	}{
		{"available", nil, nil, nil},
		{"recover own", []accepted{own}, nil, nil},
		{"shared sale pending", []accepted{other}, nil, ErrPendingInput},
		{"mixed", []accepted{own, other}, nil, ErrPendingInput},
		{"same result for both inputs", []accepted{own, own}, nil, nil},
		{"inconsistent", []accepted{own, {Txid: own.Txid, FinalArkTx: own.FinalArkTx}}, nil, ErrPendingInput},
		{"interrupted", []accepted{own}, context.DeadlineExceeded, context.DeadlineExceeded},
	} {
		t.Run(trial.name, func(t *testing.T) {
			tr := Transport{client: pinnedClient{pendingClient{pending: trial.pending, err: trial.lookup}}}
			final, signed, err := tr.PendingOffchainTx(t.Context(), own.Txid, "both inputs")
			if !errors.Is(err, trial.want) {
				t.Fatalf("lookup returned %v, want %v", err, trial.want)
			}
			if err == nil && len(trial.pending) != 0 {
				if final != own.FinalArkTx || !slices.Equal(signed, own.SignedCheckpointTxs) {
					t.Fatal("lost the original pending transaction")
				}
			} else if final != "" || len(signed) != 0 {
				t.Fatal("unexpected pending transaction")
			}
		})
	}
}

func TestForfeitBlockTime(t *testing.T) {
	const at = 1800000000
	const message = "FORFEIT_CLOSURE_LOCKED (11): closure is CLTV locked, 1800000000 > 1799999800 (block time)"
	locked := status.New(codes.FailedPrecondition, message)
	detail := func(kind, target, current string) error {
		t.Helper()
		s, err := locked.WithDetails(&arkv1.ErrorDetails{
			Name: "FORFEIT_CLOSURE_LOCKED", Code: 11,
			Metadata: map[string]string{"type": kind, "locktime": target, "current_locktime": current},
		})
		if err != nil {
			t.Fatal(err)
		}
		return s.Err()
	}
	for _, err := range []error{
		detail("time", "1.8e+09", "1.7999998e+09"),
		locked.Err(),
		status.Error(codes.FailedPrecondition, "FORFEIT_CLOSURE_LOCKED (11): 1800000000 > 1799999800 (blocktime)"),
	} {
		if got, ok := ForfeitBlockTime(err, at); !ok || got != at-200 {
			t.Fatalf("missing block time %d, %v: %v", got, ok, err)
		}
	}
	for _, err := range []error{
		nil,
		status.Error(codes.Unavailable, message),
		status.Error(codes.FailedPrecondition, "another error: "+message),
		status.Error(codes.FailedPrecondition, "FORFEIT_CLOSURE_LOCKED (11): 1800000001 > 1799999800 (blocktime)"),
		detail("height", "1800000000", "1799999800"),
		detail("time", "1800000001", "1799999800"),
		detail("time", "1800000000", "1800000000"),
		detail("time", "1800000000", "not a block time"),
		detail("time", "1800000000", "1799999800.1"),
	} {
		if _, ok := ForfeitBlockTime(err, at); ok {
			t.Fatalf("classified an unrelated or invalid error as an operator wait: %v", err)
		}
	}
}
