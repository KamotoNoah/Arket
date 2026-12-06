package market

import (
	"context"
	"encoding/hex"
	"errors"

	"arket/server/internal/wire"
	"github.com/arkade-os/arkd/pkg/ark-lib/intent"
	"github.com/arkade-os/arkd/pkg/ark-lib/offchain"
	"github.com/btcsuite/btcd/chaincfg/chainhash"
	"github.com/btcsuite/btcd/txscript"
	btcwire "github.com/btcsuite/btcd/wire"
	"github.com/btcsuite/btcwallet/waddrmgr"
)

// The timeout return and penalty spend distinct outpoints. Freeze the penalty
// transaction when the taker's claim commits, before any operator request.
type MakerPenalty struct {
	At              int64  `json:"at"`
	Operation       string `json:"operation"`
	ArkTx           string `json:"arkTx"`
	Checkpoint      string `json:"checkpoint"`
	Proof           string `json:"proof"`
	FinalCheckpoint string `json:"finalCheckpoint,omitempty"`
	Observed        bool   `json:"observed,omitempty"`
}

func (a *Authority) PrepareMakerPenalty(ctx context.Context, t wire.Trade, d TradeDetails) (*MakerPenalty, error) {
	if d.Arbiter != a.PublicKey || t.State != "refunding" || d.Outcome != "early_refund" || d.EarlyCancellation == nil || !d.EarlyCancellation.MakerTimeout || t.Taker == nil || d.Taker == nil || d.Taker.Actor != *t.Taker || d.EarlyCancellation.Consent.Command.Actor != *t.Taker || d.DirectFunding == nil || d.MakerBondPaired || d.MatchedAt > d.LatestMatchAt || d.LatestMatchAt == 0 || VerifyMatch(t.Id, d, a.PublicKey) != nil {
		return nil, errors.New("no authorized maker timeout")
	}
	var bond *Lock
	for i := range d.Locks {
		if d.Locks[i].Role == "maker_bond" {
			if bond != nil {
				return nil, errors.New("duplicate maker bond")
			}
			bond = &d.Locks[i]
		}
	}
	contract, err := Contract(t, d, "maker_bond")
	if err != nil {
		return nil, err
	}
	pk, err := ContractScript(t, d, "maker_bond")
	if err != nil || bond == nil || bond.Value != Bond(t, "maker_bond") || hex.EncodeToString(pk) != bond.Script {
		return nil, errors.New("maker bond differs from the signed offer")
	}
	compensation, platform, change, err := makerPenaltyAmounts(bond.Value, Bond(t, "taker_bond"))
	if err != nil {
		return nil, err
	}
	var outs []*btcwire.TxOut
	for _, part := range []struct {
		address string
		amount  int64
	}{{d.Taker.Address, compensation}, {d.FeeAddress, platform}, {d.Maker.Address, change}} {
		if part.amount == 0 {
			continue
		}
		script, err := AddressScript(part.address, d.Operator)
		if err != nil {
			return nil, err
		}
		outs = append(outs, btcwire.NewTxOut(part.amount, script))
	}
	scripts, err := contract.Encode()
	if err != nil {
		return nil, err
	}
	_, tree, err := contract.TapTree()
	if err != nil {
		return nil, err
	}
	leaf, err := contract.Closures[len(contract.Closures)-1].Script()
	if err != nil {
		return nil, err
	}
	proof, err := tree.GetTaprootMerkleProof(txscript.NewBaseTapLeaf(leaf).TapHash())
	if err != nil {
		return nil, err
	}
	ctrl, err := txscript.ParseControlBlock(proof.ControlBlock)
	if err != nil {
		return nil, err
	}
	hash, err := chainhash.NewHashFromStr(bond.Txid)
	if err != nil {
		return nil, err
	}
	point := btcwire.NewOutPoint(hash, bond.Vout)
	checkpointScript, err := hex.DecodeString(a.CheckpointScript)
	if err != nil {
		return nil, err
	}
	tx, cps, err := offchain.BuildTxs([]offchain.VtxoInput{{Outpoint: point, Amount: bond.Value, Tapscript: &waddrmgr.Tapscript{ControlBlock: ctrl, RevealedScript: leaf}, RevealedTapscripts: scripts}}, outs, checkpointScript)
	if err != nil {
		return nil, err
	}
	arkTx, err := tx.B64Encode()
	if err != nil {
		return nil, err
	}
	cp, err := cps[0].B64Encode()
	if err != nil {
		return nil, err
	}
	query, err := intent.New(`{"type":"get-pending-tx","expire_at":0}`, []intent.Input{{OutPoint: point, WitnessUtxo: cps[0].Inputs[0].WitnessUtxo, Sequence: btcwire.MaxTxInSequenceNum - 1}}, nil)
	if err != nil {
		return nil, err
	}
	for i := range query.Inputs {
		query.Inputs[i].TaprootLeafScript = cps[0].Inputs[0].TaprootLeafScript
	}
	query.Inputs[1].Unknowns = cps[0].Inputs[0].Unknowns
	encoded, err := query.B64Encode()
	if err != nil {
		return nil, err
	}
	querySig, err := a.Identity.SignTransaction(ctx, encoded, nil)
	if err != nil {
		return nil, err
	}
	signed, err := a.Identity.SignTransaction(ctx, arkTx, nil)
	if err != nil {
		return nil, err
	}
	return &MakerPenalty{At: d.LatestMatchAt + d.DirectFunding.FundingWindow, Operation: tx.UnsignedTx.TxID(), ArkTx: signed, Checkpoint: cp, Proof: querySig}, nil
}

// Only release the checkpoint signature after binding the operator reply to
// the frozen input, destinations and signing leaves.
func (a *Authority) FinishMakerPenalty(ctx context.Context, p MakerPenalty, final string, checkpoints []string) (string, error) {
	expected, err := ParsePSBT(p.ArkTx)
	if err != nil {
		return "", err
	}
	actual, err := ParsePSBT(final)
	if err != nil {
		return "", err
	}
	if err = VerifyPreparedTransaction(actual, expected); err != nil {
		return "", err
	}
	if len(checkpoints) != 1 {
		return "", errors.New("expected one maker checkpoint")
	}
	cp, err := ParsePSBT(checkpoints[0])
	if err != nil {
		return "", err
	}
	original, err := ParsePSBT(p.Checkpoint)
	if err != nil {
		return "", err
	}
	if err = VerifyPreparedTransaction(cp, original, a.PublicKey); err != nil {
		return "", err
	}
	// Sign our original packet with only the verified operator signatures added.
	original.Inputs[0].TaprootScriptSpendSig = cp.Inputs[0].TaprootScriptSpendSig

	encoded, err := original.B64Encode()
	if err != nil {
		return "", err
	}
	signed, err := a.Identity.SignTransaction(ctx, encoded, nil)
	if err != nil {
		return "", err
	}
	return signed, VerifyFinalCheckpoints([]string{signed}, []string{p.Checkpoint})
}
