package market

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"

	"arket/server/internal/wire"
	"github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/txscript"
	btcwire "github.com/btcsuite/btcd/wire"
)

// SellerPairing is the immutable spend checked before admission. Only its first
// input belongs to escrow. Wallet inputs must never become trade contributions.
type SellerPairing struct {
	inputs    []Lock
	bundle    Submission
	authority string
}

func (p SellerPairing) Inputs() []Lock { return slices.Clone(p.inputs) }

func (a *Authority) SignSellerPairing(ctx context.Context, p SellerPairing) (Submission, error) {
	if p.authority != a.PublicKey || len(p.inputs) < 2 {
		return Submission{}, errors.New("seller funding was not verified")
	}
	return a.signPayout(ctx, p.bundle)
}

// The peer gets a signed receipt for the replacement outpoint, never the
// wallet's source transactions, signing metadata or change.
func (a *Authority) SellerPairing(t wire.Trade, d TradeDetails, p TradePayload) (SellerPairing, error) {
	return a.verifySellerPairing(t, d, p, false)
}

func (a *Authority) verifySellerPairing(t wire.Trade, d TradeDetails, p TradePayload, coSigned bool) (SellerPairing, error) {
	var empty SellerPairing
	if t.MakerRole != "seller" || d.Arbiter != a.PublicKey || d.Outcome != "pairing" || !d.ValidFundingTerms() ||
		p.Payout == nil || p.SecurePrincipal != t.PrincipalSats || p.PairingConsent == nil || p.PairingConsent.Recovery != nil || p.PairingConsent.TakeObservation != nil ||
		len(p.Payout.CheckpointTxs) < 2 || len(p.Payout.CheckpointTxs) > 100 {
		return empty, errors.New("missing seller funding")
	}
	outputs, err := PayoutOutputs(t, d)
	if err != nil {
		return empty, err
	}
	c := p.PairingConsent.Command
	tx, err := ParsePSBT(p.Payout.SignedArkTx)
	if err != nil || !ValidateTradeCommand(c) || c.Actor != t.Maker || c.TradeId != t.Id || c.Action != "pair_bond" ||
		c.ExpectedRevision != t.Revision || !Verify(c.Actor, p.PairingConsent.Signature, TradeCommandBytes(c)) {
		return empty, errors.New("invalid seller funding consent")
	}
	var receipt struct {
		Generation      string `json:"generation"`
		Locks           []Lock `json:"locks"`
		Operation       string `json:"operation"`
		SecurePrincipal string `json:"securePrincipal"`
	}
	decoder := json.NewDecoder(strings.NewReader(c.Payload))
	decoder.DisallowUnknownFields()
	if len(c.Payload) > 1024 || decoder.Decode(&receipt) != nil || decoder.InputOffset() != int64(len(c.Payload)) || receipt.Generation != d.Generation ||
		!slices.Equal(receipt.Locks, d.Locks) || receipt.Operation != tx.UnsignedTx.TxID() || receipt.SecurePrincipal != t.PrincipalSats {
		return empty, errors.New("seller receipt differs from funding")
	}

	inputs := slices.Clone(d.Locks)
	remaining := outputs[0].Value - inputs[0].Value
	if remaining <= 0 {
		return empty, errors.New("sale amount missing")
	}
	for i, encoded := range p.Payout.CheckpointTxs[1:] {
		cp, err := ParsePSBT(encoded)
		if err != nil || len(cp.Inputs) != 1 || cp.Inputs[0].WitnessUtxo == nil {
			return empty, errors.New("invalid wallet checkpoint")
		}
		point := cp.UnsignedTx.TxIn[0].PreviousOutPoint
		out := cp.Inputs[0].WitnessUtxo
		if out.Value < dust || out.Value > 21e14 || !txscript.IsPayToTaproot(out.PkScript) {
			return empty, errors.New("invalid wallet input")
		}
		inputs = append(inputs, Lock{Role: "wallet:" + strconv.Itoa(i), Txid: point.Hash.String(), Vout: point.Index, Value: out.Value, Script: hex.EncodeToString(out.PkScript)})
		remaining -= out.Value
	}
	if remaining != 0 {
		change, err := AddressScript(d.Maker.Address, d.Operator)
		if err != nil || remaining > -dust {
			return empty, errors.New("incorrect funding or change")
		}
		outputs = append(outputs, btcwire.NewTxOut(-remaining, change))
	}
	d.Locks = inputs
	required := []string{d.Maker.Key}
	if coSigned {
		required = append(required, a.PublicKey)
	}
	if err := validatePayout(t, d, *p.Payout, a.CheckpointScript, outputs, "", required...); err != nil {
		return empty, err
	}
	bundle := *p.Payout
	bundle.CheckpointTxs = slices.Clone(bundle.CheckpointTxs)
	return SellerPairing{inputs, bundle, a.PublicKey}, nil
}

// The publication deposit is signed on the existing offer leaf. Each other
// input requires its own wallet key and the pinned provider. Bind the exact
// leaf to the observed output before the arbiter signs anything.
func pairingWalletLeaf(d TradeDetails, leaf, control, pkScript []byte) ([]byte, error) {
	var closure script.MultisigClosure
	ok, err := closure.Decode(leaf)
	if !ok || err != nil || len(closure.PubKeys) != 2 || !txscript.IsPayToTaproot(pkScript) {
		return nil, errors.New("invalid wallet leaf")
	}
	owner := hex.EncodeToString(schnorr.SerializePubKey(closure.PubKeys[0]))
	if owner == d.Operator || owner == d.Arbiter || strings.EqualFold(owner, d.Taker.Key) || !bytes.Equal(schnorr.SerializePubKey(closure.PubKeys[1]), mustKeyBytes(d.Operator)) {
		return nil, errors.New("wallet signing keys differ")
	}
	cb, err := txscript.ParseControlBlock(control)
	if err != nil || cb.LeafVersion != txscript.BaseLeafVersion || txscript.VerifyTaprootLeafCommitment(cb, pkScript[2:], leaf) != nil {
		return nil, errors.New("wallet leaf does not spend this output")
	}
	return leaf, nil
}
