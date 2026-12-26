package market

import (
	"arket/server/internal/deployment"
	"encoding/hex"
	"errors"
	arklib "github.com/arkade-os/arkd/pkg/ark-lib"
	"github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/btcutil/hdkeychain"
	"regexp"
)

// Accept only the SDK's public BIP86 external receive branch.
var treasuryPattern = regexp.MustCompile("^tr\\(\\[([0-9a-f]{8})/86'/([01])'/0'\\]([1-9A-HJ-NP-Za-km-z]+)/0/\\*\\)$")

type Treasury struct {
	branch     *hdkeychain.ExtendedKey
	Descriptor string
}

func ParseTreasury(descriptor string) (*Treasury, error) {
	m := treasuryPattern.FindStringSubmatch(descriptor)
	if m == nil || (m[2] == "0") != deployment.Mainnet {
		return nil, errors.New("expected a deployment-specific BIP86 treasury descriptor")
	}
	key, err := hdkeychain.NewKeyFromString(m[3])
	params, _ := deployment.BitcoinNetwork(deployment.Network)
	if err != nil || !key.IsForNet(params) || key.IsPrivate() || key.Depth() != 3 || key.ChildIndex() != hdkeychain.HardenedKeyStart {
		return nil, errors.New("invalid public treasury account")
	}
	branch, err := key.Derive(0)
	if err != nil {
		return nil, err
	}
	return &Treasury{branch, descriptor}, nil
}

func (t *Treasury) Address(index uint32, operator string) (string, string, error) {
	child, err := t.branch.Derive(index)
	if err != nil {
		return "", "", err
	}
	pub, err := child.ECPubKey()
	if err != nil {
		return "", "", err
	}
	key := hex.EncodeToString(schnorr.SerializePubKey(pub))
	address, err := ReceivingAddress(key, operator)
	return address, key, err
}

// ReceivingAddress matches the SDK default receiver with the deployment exit delay.
func ReceivingAddress(ownerKey, signer string) (string, error) {
	owner, err := Key(ownerKey)
	if err != nil {
		return "", err
	}
	operator, err := contractKey(signer, owner)
	if err != nil {
		return "", err
	}
	tree := script.NewDefaultVtxoScript(owner, operator, arklib.RelativeLocktime{Type: arklib.LocktimeTypeSecond, Value: deployment.ExitDelay})
	tap, _, err := tree.TapTree()
	if err != nil {
		return "", err
	}
	return (&arklib.Address{HRP: deployment.ArkHRP, Signer: operator, VtxoTapKey: tap}).EncodeV0()
}
