package ark

import (
	"context"
	"encoding/hex"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"arket/server/internal/deployment"
	"github.com/arkade-os/arkd/pkg/client-lib/client"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"github.com/btcsuite/btcd/wire"
)

func TestSignerRotationWindow(t *testing.T) {
	now := time.Unix(1800000000, 0)
	keys := deployment.RetiredSignerKeys()
	source := keys[len(keys)-1]
	plan := SignerRotation{From: source}
	info := &client.Info{Network: deployment.SDKNetwork, SignerPubKey: deployment.Signer, SessionDuration: 60}
	if err := plan.check(info, now); err == nil {
		t.Fatal("a pin alone cannot establish provider acceptance")
	}
	for _, c := range []struct {
		deadline int64
		allowed  bool
	}{
		{0, true}, {now.Unix() + 61, true}, {now.Unix() + 60, false}, {now.Unix() - 1, false}, {-1, false},
	} {
		info.DeprecatedSignerPubKeys = []client.DeprecatedSigner{{PubKey: "02" + source, CutoffDate: c.deadline}}
		if err := plan.check(info, now); (err == nil) != c.allowed {
			t.Fatalf("cutoff %d: %v", c.deadline, err)
		}
	}
	info.DeprecatedSignerPubKeys = []client.DeprecatedSigner{{PubKey: source}}
	if err := plan.check(info, now); err != nil {
		t.Fatal(err)
	}
	for _, duplicate := range []string{"03" + source, strings.ToUpper(source), "04" + source} {
		info.DeprecatedSignerPubKeys = append(info.DeprecatedSignerPubKeys[:1], client.DeprecatedSigner{PubKey: duplicate, CutoffDate: now.Unix() - 1})
		if err := plan.check(info, now); err == nil {
			t.Fatal("ambiguous signer cutoffs")
		}
	}
	info.DeprecatedSignerPubKeys = info.DeprecatedSignerPubKeys[:1]
	info.SessionDuration = 0
	if err := plan.check(info, now); err == nil {
		t.Fatal("missing session duration")
	}
	info.SessionDuration = 60
	info.SignerPubKey = "02" + strings.Repeat("11", 32)
	if err := plan.check(info, now); err == nil {
		t.Fatal("untrusted successor")
	}
	info.SignerPubKey = deployment.Signer
	info.Network = "foreign"
	if err := plan.check(info, now); err == nil {
		t.Fatal("foreign network")
	}
	info.Network = deployment.SDKNetwork
	plan.From = strings.Repeat("22", 32)
	info.DeprecatedSignerPubKeys = []client.DeprecatedSigner{{PubKey: plan.From}}
	if err := plan.check(info, now); err == nil {
		t.Fatal("provider cannot introduce a retired signer")
	}
}

func TestSignerRotationPreservesEscrowAndSponsor(t *testing.T) {
	for _, paid := range []bool{false, true} {
		tx := wire.NewMsgTx(2)
		tx.AddTxIn(wire.NewTxIn(&wire.OutPoint{}, nil, nil))
		var coins []types.Vtxo
		old, next, change := []byte{0x51, 1}, []byte{0x51, 2}, []byte{0x51, 3}
		fee := int64(0)
		for i, value := range []int64{5000, 105000, 2500} {
			src, dst := old, next
			if i == 2 {
				if !paid {
					break
				}
				src, dst, fee = change, change, 3
			}
			point := wire.OutPoint{Index: uint32(i + 1)}
			tx.AddTxIn(wire.NewTxIn(&point, nil, nil))
			tx.AddTxOut(wire.NewTxOut(value-fee, dst))
			coins = append(coins, types.Vtxo{Outpoint: types.Outpoint{Txid: point.Hash.String(), VOut: point.Index},
				Amount: uint64(value), Script: hex.EncodeToString(src)})
		}
		p, err := psbt.NewFromUnsignedTx(tx)
		if err != nil {
			t.Fatal(err)
		}
		for i, c := range coins {
			src, _ := hex.DecodeString(c.Script)
			p.Inputs[i+1].WitnessUtxo = wire.NewTxOut(int64(c.Amount), src)
		}
		r := &SignerRotation{From: deployment.RetiredSignerKeys()[0], Script: hex.EncodeToString(next)}
		if err := checkEscrowBatch(p, coins, fee, r); err != nil {
			t.Fatal(err)
		}
		if err := checkEscrowBatch(p, coins, fee, nil); err == nil {
			t.Fatal("unapproved signer change")
		}
		if !paid {
			synctest.Test(t, func(t *testing.T) {
				proof, err := p.B64Encode()
				if err != nil {
					t.Fatal(err)
				}
				key, err := btcec.NewPrivateKey()
				if err != nil {
					t.Fatal(err)
				}
				defer key.Zero()
				mock := &mockBatchClient{info: &client.Info{
					Network: deployment.SDKNetwork, SignerPubKey: deployment.Signer, SessionDuration: 60,
					ForfeitPubKey:           deployment.Signer,
					DeprecatedSignerPubKeys: []client.DeprecatedSigner{{PubKey: r.From, CutoffDate: time.Now().Unix() + 65}},
				}}
				_, _, err = RefreshEscrowBatch(t.Context(), mock, key, proof, "", []string{"", ""}, coins, RefreshCheckpoints{
					Rotation:           r,
					BeforeRegistration: func(context.Context) error { time.Sleep(5 * time.Second); return nil },
					Registered:         func(context.Context, string) error { return nil },
					BeforeSigning:      func(context.Context, string, string) error { return nil },
					BeforeSignatures:   func(context.Context) error { return nil },
				})
				if err == nil || !strings.Contains(err.Error(), "migration window has closed") || mock.registrations != 0 {
					t.Fatalf("a cleanup delay consumed the cutoff margin: %v, registrations %d", err, mock.registrations)
				}
			})
		}
		for i, out := range tx.TxOut {
			saved := out.PkScript
			out.PkScript = old
			if err := checkEscrowBatch(p, coins, fee, r); err == nil {
				t.Fatal("partial or redirected replacement", i)
			}
			out.PkScript = saved
			out.Value--
			if err := checkEscrowBatch(p, coins, fee, r); err == nil {
				t.Fatal("reduced output", i)
			}
			out.Value++
		}
	}
}
