package market

import (
	"encoding/hex"
	"errors"
	"slices"

	"arket/server/internal/deployment"
	"arket/server/internal/wire"
)

// Operator is the signer recorded in the original terms and receiving
// addresses. Only renewed escrow coins can name a later signer. Both halves
// must be on the same contract and advance together.
func (d TradeDetails) EscrowSigner() string {
	if len(d.Locks) == 0 {
		return d.Operator
	}
	signer := d.Locks[0].Signer
	for _, l := range d.Locks[1:] {
		if l.Signer != signer {
			return ""
		}
	}
	if signer == "" {
		return d.Operator
	}
	if !d.MakerBondPaired || !deployment.SignerSuccessor(d.Operator, signer) {
		return ""
	}
	return signer
}

func (d TradeDetails) NeedsSignerRotation() bool {
	return d.MakerBondPaired && len(d.Locks) == EscrowLockCount && deployment.RetiredSigner(d.EscrowSigner())
}

// RenewalLocks derives both outputs from the source trade. A new signer may
// change only the operator slot of the compiled contract. No script is
// accepted from the coordinator, the provider or the renewal request.
func RenewalLocks(t wire.Trade, d TradeDetails, nextSigner string) ([]Lock, error) {
	if !d.MakerBondPaired || !validEscrows(t, d, d.Locks) {
		return nil, errors.New("renewal needs a paired escrow")
	}
	next := slices.Clone(d.Locks)
	if nextSigner == "" {
		return next, nil
	}
	if !deployment.SignerSuccessor(d.EscrowSigner(), nextSigner) {
		return nil, errors.New("unapproved escrow signer transition")
	}
	for i := range next {
		next[i].Signer = nextSigner
	}
	d.Locks = next
	for _, role := range []string{"buyer", "seller", "coordinator"} {
		if _, err := payoutScript(t, d, role); err != nil {
			return nil, err
		}
	}
	pk, err := ContractScript(t, d, next[0].Role)
	if err != nil {
		return nil, err
	}
	script := hex.EncodeToString(pk)
	for i := range next {
		next[i].Script = script
	}
	return next, nil
}

// An Ark address commits to the operator too. Before changing that one key,
// reconstruct the original receiving contract from its signed owner public
// key. A different beneficiary or a different exit policy cannot match.
func payoutScript(t wire.Trade, d TradeDetails, role string) ([]byte, error) {
	address, owner, delegate := d.FeeAddress, d.FeeKey, ""
	if role == "coordinator" {
		if d.FeeIndex == nil {
			owner = d.Arbiter
		}
	} else {
		person := Person(t, d, role)
		address, owner, delegate = person.Address, person.PayoutKey, person.PayoutDelegate
	}
	signer := d.EscrowSigner()
	if signer != d.Operator {
		original, err := ReceivingAddress(owner, d.Operator, delegate)
		if err != nil || original != address || !deployment.SignerSuccessor(d.Operator, signer) {
			return nil, errors.New("cannot verify original Ark payout owner")
		}
		address, err = ReceivingAddress(owner, signer, delegate)
		if err != nil {
			return nil, err
		}
	}
	return AddressScript(address, signer)
}
