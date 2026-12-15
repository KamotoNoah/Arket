package ark

import (
	"errors"
	"strings"
	"time"

	"arket/server/internal/deployment"
	"github.com/arkade-os/arkd/pkg/client-lib/client"
)

// SignerRotation is derived by the coordinator from the compiled escrow.
// It is never decoded from a wallet or provider request.
type SignerRotation struct {
	From   string
	Script string
}

func (r *SignerRotation) check(info *client.Info, now time.Time) error {
	if r == nil {
		return nil
	}
	if !deployment.RetiredSigner(r.From) || info == nil || info.SignerPubKey != deployment.Signer || info.Network != deployment.SDKNetwork || info.SessionDuration <= 0 {
		return errors.New("unapproved Ark signer migration")
	}
	found := false
	for _, key := range info.DeprecatedSignerPubKeys {
		// Match the wallet's x-only comparison before checking canonical
		// encoding. Case or prefix changes must not hide a second cutoff.
		if !strings.HasSuffix(strings.ToLower(key.PubKey), r.From) {
			continue
		}
		if found || key.PubKey != r.From && key.PubKey != "02"+r.From && key.PubKey != "03"+r.From {
			return errors.New("ambiguous Ark signer migration window")
		}
		found = true
		if key.CutoffDate != 0 && (key.CutoffDate <= now.Unix() || key.CutoffDate-now.Unix() <= info.SessionDuration) {
			return errors.New("Ark signer migration window has closed")
		}
	}
	if !found {
		return errors.New("original escrow signer is no longer advertised by Ark")
	}
	return nil
}
