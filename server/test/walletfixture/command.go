// Package walletfixture runs the TypeScript test wallet with the same
// deployment constants as the Go tests. Fixtures run with local test keys and inputs.
package walletfixture

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"os/exec"

	"arket/server/internal/deployment"
	"arket/server/internal/wire"
)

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
