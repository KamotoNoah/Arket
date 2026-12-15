// Package walletfixture runs the TypeScript test wallet with the same
// deployment constants as the Go tests. Fixtures run with local test keys and inputs.
package walletfixture

import (
	"context"
	"encoding/base64"
	"fmt"
	"os/exec"

	"arket/server/internal/deployment"
)

// Command installs the profile before Node evaluates any static imports.
func Command(ctx context.Context, script string, args ...string) *exec.Cmd {
	release := fmt.Sprintf(`globalThis.__ARKET_WEB_RELEASE__={network:%q,coordinator:%q}`, deployment.Network, deployment.Coordinator)
	preload := "data:text/javascript;base64," + base64.StdEncoding.EncodeToString([]byte(release))
	cmd := exec.CommandContext(ctx, "node", append([]string{"--import", "tsx", "--import", preload, "--input-type=module", "-e", script}, args...)...)
	cmd.Dir = "../../.."
	return cmd
}
