// Package walletfixture runs the TypeScript test wallet with the same
// deployment constants as the Go tests. Fixtures run with local test keys and inputs.
package walletfixture

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"os/exec"
	"testing"

	"arket/server/internal/deployment"
	"arket/server/internal/wire"
)

// RequireNode keeps short runs independent of the frontend installation.
// Qualification requires the fixtures even if short mode was requested.
func RequireNode(t testing.TB) {
	t.Helper()
	if os.Getenv("ARKET_REQUIRE_INTEGRATION") == "1" {
		return
	}
	if testing.Short() {
		t.Skip("TypeScript wallet integration requires a full test run")
	}
	if _, err := os.Lstat("../../../node_modules"); os.IsNotExist(err) {
		t.Skip("TypeScript integration requires npm ci at the repository root")
	}
}

// Command installs the profile before Node evaluates any static imports.
func Command(ctx context.Context, script string, args ...string) *exec.Cmd {
	return ServiceCommand(ctx, wire.ServiceConnection{
		Network: deployment.Network, Coordinator: deployment.Coordinator, Relays: []string{},
	}, script, args...)
}

// ServiceCommand pins the test wallet to the coordinator and its relay routes.
func ServiceCommand(ctx context.Context, connection wire.ServiceConnection, script string, args ...string) *exec.Cmd {
	descriptor, err := json.Marshal(connection)
	if err != nil {
		panic(err)
	}
	release := "globalThis.__ARKET_NATIVE_IDENTITY__=" + string(descriptor)
	preload := "data:text/javascript;base64," + base64.StdEncoding.EncodeToString([]byte(release))
	cmd := exec.CommandContext(ctx, "node", append([]string{"--import", "tsx", "--import", preload, "--input-type=module", "-e", script}, args...)...)
	cmd.Dir = "../../.."
	return cmd
}
