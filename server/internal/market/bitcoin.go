package market

import (
	"arket/server/internal/bitcoin"
	"arket/server/internal/deployment"
	"arket/server/internal/wire"
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	arklib "github.com/arkade-os/arkd/pkg/ark-lib"
	"github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/btcutil"
	"github.com/btcsuite/btcd/txscript"
	btcwire "github.com/btcsuite/btcd/wire"
	"math"
)

// One authorization in the existing trade row/command receipt, never a second
// financial journal. Graphs and private recovery stay in encrypted recovery.
type BitcoinProgress struct {
	Stage string `json:"stage"`
	Txid  string `json:"txid,omitempty"`
	Step  int    `json:"step"`
	Total int    `json:"total"`
}
type BitcoinSettlement struct {
	Progress    *BitcoinProgress         `json:"progress,omitempty"`
	Handoff     string                   `json:"handoff,omitempty"`
	Ancestors   *BitcoinAncestorFees     `json:"ancestors,omitempty"`
	Operation   string                   `json:"operation"`
	Digest      string                   `json:"digest"`
	Generation  string                   `json:"generation"`
	Ruling      string                   `json:"ruling"`
	Preparation string                   `json:"preparation"`
	Parent      string                   `json:"parent"`
	Child       string                   `json:"child"`
	FeeSats     int64                    `json:"feeSats"`
	FeeRate     float64                  `json:"feeRate"`
	FeeAddress  string                   `json:"feeAddress"`
	FeeRoots    map[string]string        `json:"feeRoots"`
	Consent     *wire.SignedTradeCommand `json:"consent,omitempty"`
	Observed    []BitcoinConfirmation    `json:"observed,omitempty"`
}
type BitcoinAncestorFees struct {
	FeeSats  int64    `json:"feeSats"`
	Children []string `json:"children"`
	Budget   struct {
		ID    string `json:"id"`
		Limit int64  `json:"limit"`
	} `json:"budget"`
}

// The ancestor subtotal includes fixed root fees. Budget.Limit is the
// remaining allowance after those roots.
func (p *BitcoinSettlement) withinFeeLimit() bool {
	const maxFee = 100_000
	return p != nil && p.Ancestors != nil && p.Ancestors.FeeSats >= 0 &&
		p.FeeSats > 0 && p.FeeSats <= maxFee-p.Ancestors.FeeSats &&
		p.Ancestors.Budget.Limit > 0 && p.Ancestors.Budget.Limit <= maxFee
}

type BitcoinConfirmation struct {
	Txid      string `json:"txid"`
	BlockHash string `json:"blockHash"`
	Height    uint32 `json:"height"`
}

func BitcoinTransaction(encoded string) (*btcwire.MsgTx, error) {
	data, err := hex.DecodeString(encoded)
	if err != nil || len(data) > 100000 {
		return nil, errors.New("invalid Bitcoin transaction")
	}
	reader := bytes.NewReader(data)
	tx := btcwire.NewMsgTx(3)
	if tx.Deserialize(reader) != nil || reader.Len() != 0 {
		return nil, errors.New("invalid Bitcoin transaction")
	}
	return tx, nil
}

func bitcoinAwardScript(address string) ([]byte, error) {
	params, _ := deployment.BitcoinNetwork(Network)
	decoded, err := btcutil.DecodeAddress(address, params)
	taproot, ok := decoded.(*btcutil.AddressTaproot)
	if err != nil || !ok || !taproot.IsForNet(params) {
		return nil, errors.New("invalid Bitcoin award address")
	}
	return txscript.PayToAddrScript(taproot)
}

func bitcoinAwardOutputs(t wire.Trade, d TradeDetails) ([]*btcwire.TxOut, error) {
	if d.Outcome != "dispute" || d.Allocation == nil {
		return nil, errors.New("missing dispute allocation")
	}
	outputs, err := PayoutOutputs(t, d)
	if err != nil {
		return nil, err
	}
	amounts, err := AllocateContributions(t, *d.Allocation)
	if err != nil {
		return nil, err
	}
	index := 0
	for i, role := range []string{"buyer", "seller"} {
		person := Person(t, d, role)
		consent := d.TakerConsent
		action := wire.TradeCommandAction("match")
		if role == string(t.MakerRole) {
			consent = &d.MakerConsent
			action = "draft"
		}
		var terms TradePayload
		if consent == nil || consent.Command.TradeId != t.Id || consent.Command.Action != action || consent.Command.Actor != person.Actor || consent.Command.Network != Network || consent.Command.Coordinator != Coordinator || !Verify(person.Actor, consent.Signature, TradeCommandBytes(consent.Command)) || json.Unmarshal([]byte(consent.Command.Payload), &terms) != nil || terms.Person == nil || *terms.Person != person {
			return nil, errors.New("Bitcoin award differs from participant consent")
		}
		if amounts[i] == 0 {
			continue
		}
		script, err := bitcoinAwardScript(person.BitcoinAddress)
		if err != nil {
			return nil, err
		}
		outputs[index].PkScript = script
		index++
	}
	return outputs, nil
}

// Recompute the CSV leaf and every output before recording the parent ID.
func (p *BitcoinSettlement) prepare(t wire.Trade, d TradeDetails) error {
	invalid := errors.New("Bitcoin settlement differs from the exact ruling, inputs or approved fee")
	if p.Progress != nil || p.Handoff != "" || !p.withinFeeLimit() || !ValidKey(p.Ancestors.Budget.ID) || len(p.Ancestors.Children) > 128 {
		return invalid
	}
	seenChildren := make(map[string]bool)
	for _, id := range p.Ancestors.Children {
		if !ValidKey(id) || seenChildren[id] {
			return invalid
		}
		seenChildren[id] = true
	}
	if d.Ruling == nil || d.BitcoinRecoveryRuling != d.Ruling.Command.CommandId || !RulingUsesBitcoin(t, d) || !d.MakerBondPaired || !validEscrows(t, d, d.Locks) ||
		p.Generation != d.Generation || p.Ruling != RulingDigest(*d.Ruling) || math.IsNaN(p.FeeRate) || math.IsInf(p.FeeRate, 0) || p.FeeRate < 1 || p.FeeRate > 1000 || len(p.FeeRoots) < 1 || len(p.FeeRoots) > 99 {
		return invalid
	}
	var ruling TradePayload
	if json.Unmarshal([]byte(d.Ruling.Command.Payload), &ruling) != nil || RulingApproved(t, d, ruling.Bundles[d.Executor]) != nil {
		return invalid
	}
	packet, err := ParsePSBT(p.Parent)
	if err != nil {
		return invalid
	}
	tx := packet.UnsignedTx
	expected, err := bitcoinAwardOutputs(t, d)
	if err != nil || tx.Version != 3 || tx.LockTime != 0 || len(tx.TxIn) != EscrowLockCount || len(tx.TxOut) != len(expected)+1 {
		return invalid
	}
	for i, out := range expected {
		if tx.TxOut[i].Value != out.Value || !bytes.Equal(tx.TxOut[i].PkScript, out.PkScript) {
			return invalid
		}
	}
	anchor := tx.TxOut[len(expected)]
	if anchor.Value != 0 || !bytes.Equal(anchor.PkScript, []byte{0x51, 0x02, 0x4e, 0x73}) {
		return invalid
	}
	peer, err := Key(Person(t, d, Executor(d)).Key)
	if err != nil {
		return invalid
	}
	arbiter, err := Key(d.Arbiter)
	if err != nil {
		return invalid
	}
	leaf := &script.CSVMultisigClosure{MultisigClosure: script.MultisigClosure{PubKeys: []*btcec.PublicKey{peer, arbiter}}, Locktime: arklib.RelativeLocktime{Type: arklib.LocktimeTypeSecond, Value: uint32(d.Delay)}}
	leafScript, err := leaf.Script()
	if err != nil {
		return invalid
	}
	for i, lock := range d.Locks {
		input, meta := tx.TxIn[i], packet.Inputs[i]
		contract, e := Contract(t, d, lock.Role)
		if e != nil {
			return invalid
		}
		if input.PreviousOutPoint.Hash.String() != lock.Txid || input.PreviousOutPoint.Index != lock.Vout || input.Sequence != uint32(d.Delay/512)|btcwire.SequenceLockTimeIsSeconds ||
			len(input.SignatureScript) != 0 || len(input.Witness) != 0 || meta.WitnessUtxo == nil || meta.WitnessUtxo.Value != lock.Value || hex.EncodeToString(meta.WitnessUtxo.PkScript) != lock.Script ||
			len(meta.TaprootLeafScript) != 1 || meta.TaprootLeafScript[0].LeafVersion != txscript.BaseLeafVersion ||
			!bytes.Equal(meta.TaprootLeafScript[0].Script, leafScript) {
			return invalid
		}
		treeKey, _, e := contract.TapTree()
		if e != nil {
			return invalid
		}
		control, e := txscript.ParseControlBlock(meta.TaprootLeafScript[0].ControlBlock)
		if e != nil || txscript.VerifyTaprootLeafCommitment(control, schnorr.SerializePubKey(treeKey), leafScript) != nil {
			return invalid
		}
	}
	if VerifySignatures(packet, d.Arbiter) != nil {
		return invalid
	}
	child, err := BitcoinTransaction(p.Child)
	if err != nil || child.Version != 3 || len(child.TxIn) < 2 || len(child.TxIn) > 100 || len(child.TxOut) != 1 || child.TxIn[0].PreviousOutPoint.Hash != tx.TxHash() || child.TxIn[0].PreviousOutPoint.Index != uint32(len(expected)) {
		return invalid
	}
	if len(child.TxIn[0].Witness) != 0 {
		return invalid
	}
	for _, input := range child.TxIn[1:] {
		if len(input.Witness) != 1 {
			return invalid
		}
		signature := input.Witness[0]
		if len(signature) != 64 && !(len(signature) == 65 && signature[64] == byte(txscript.SigHashAll)) {
			return invalid
		}
	}
	params, _ := deployment.BitcoinNetwork(Network)
	address, err := btcutil.DecodeAddress(p.FeeAddress, params)
	if err != nil || !address.IsForNet(params) {
		return invalid
	}
	destination, err := txscript.PayToAddrScript(address)
	if err != nil || len(destination) != 34 || !bytes.Equal(destination[:2], []byte{0x51, 0x20}) || !bytes.Equal(child.TxOut[0].PkScript, destination) || child.TxOut[0].Value < 330 {
		return invalid
	}
	roots := make(map[string]string)
	var parent bytes.Buffer
	_ = tx.Serialize(&parent)
	operation := tx.TxID()
	roots[operation] = hex.EncodeToString(parent.Bytes())
	var total int64
	used := make(map[string]bool)
	for _, input := range child.TxIn[1:] {
		id := input.PreviousOutPoint.Hash.String()
		source, e := BitcoinTransaction(p.FeeRoots[id])
		point := input.PreviousOutPoint.String()
		if e != nil || source.TxHash() != input.PreviousOutPoint.Hash || uint64(input.PreviousOutPoint.Index) >= uint64(len(source.TxOut)) || used[point] {
			return invalid
		}
		for _, lock := range d.Locks {
			if lock.Txid == id && lock.Vout == input.PreviousOutPoint.Index {
				return invalid
			}
		}
		out := source.TxOut[input.PreviousOutPoint.Index]
		if out.Value < 1 || out.Value > 2100000000000000-total || !bytes.Equal(out.PkScript, destination) {
			return invalid
		}
		total += out.Value
		used[point] = true
		roots[id] = p.FeeRoots[id]
	}
	if len(roots) != len(p.FeeRoots)+1 || total-child.TxOut[0].Value != p.FeeSats || bitcoin.VerifyTransaction(p.Child, roots) != nil {
		return invalid
	}
	// Reserve two full Schnorr shares and the exact script/control block for
	// every parent input, using the same witness shape as the SDK finalizer.
	for i := range tx.TxIn {
		tx.TxIn[i].Witness = btcwire.TxWitness{make([]byte, 64), make([]byte, 64), leafScript, packet.Inputs[i].TaprootLeafScript[0].ControlBlock}
	}
	vsize := func(tx *btcwire.MsgTx) int { return (tx.SerializeSizeStripped()*3 + tx.SerializeSize() + 3) / 4 }
	if vsize(child) > 1000 || p.FeeSats < int64(math.Ceil(p.FeeRate*float64(vsize(tx)+vsize(child)))) {
		return invalid
	}
	p.Operation = operation
	return nil
}

// PrepareBitcoinSettlement binds the deferred signature to the verified PSBT.
// The store invokes it only after locking the trade and reserving the inputs.
func (a *Authority) PrepareBitcoinSettlement(ctx context.Context, t wire.Trade, d TradeDetails, p *BitcoinSettlement) (func(*TradeDetails) error, error) {
	if p == nil || d.Arbiter != a.PublicKey {
		return nil, errors.New("missing Bitcoin settlement or wrong arbiter")
	}
	if err := p.prepare(t, d); err != nil {
		return nil, err
	}
	parent := p.Parent
	return func(next *TradeDetails) error {
		if next.Bitcoin == nil || next.Bitcoin.Parent != parent {
			return errors.New("Bitcoin settlement changed after approval")
		}
		signed, err := a.Identity.SignTransaction(ctx, parent, nil)
		if err == nil {
			next.Bitcoin.Parent = signed
		}
		return err
	}, nil
}
