package ark

import (
	"testing"

	arkv1 "github.com/arkade-os/arkd/api-spec/protobuf/gen/ark/v1"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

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
