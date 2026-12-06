package market

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"arket/server/internal/wire"
	arklib "github.com/arkade-os/arkd/pkg/ark-lib"
	grpcclient "github.com/arkade-os/arkd/pkg/client-lib/client/grpc"
	"github.com/arkade-os/arkd/pkg/client-lib/indexer"
	grpcindex "github.com/arkade-os/arkd/pkg/client-lib/indexer/grpc"
)

// Run against the local renewal regtest stack and its funded synthetic wallet.
func TestMakerPenaltyRegtest(t *testing.T) {
	if os.Getenv("ARKET_TEST_LOCAL_PENALTY") != "1" {
		t.Skip("local regtest not requested")
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	const url = "http://127.0.0.1:7070"
	client, err := grpcclient.NewClient(url, "arket/0.1.0")
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	info, err := client.GetInfo(ctx)
	if err != nil || info.Network != "regtest" {
		t.Fatal("requires a running local regtest", err)
	}
	reader, err := grpcindex.NewClient(url)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	cli := func(args ...string) []byte {
		cmd := exec.CommandContext(ctx, "docker", append([]string{"exec", "arkd", "ark", "--datadir", "/tmp/arket-renew-e2e"}, args...)...)
		b, e := cmd.CombinedOutput()
		if e != nil {
			t.Fatal(e, string(b))
		}
		return b
	}
	address := func() string {
		var r struct {
			Address string `json:"offchain_address"`
		}
		if err := json.Unmarshal(cli("receive"), &r); err != nil {
			t.Fatal(err)
		}
		return r.Address
	}
	for _, early := range []bool{true, false} {
		arb, err := NewAuthority("")
		if err != nil {
			t.Fatal(err)
		}
		arb.CheckpointScript = info.CheckpointTapscript
		maker, err := NewAuthority("")
		if err != nil {
			t.Fatal(err)
		}
		bound := time.Now().Add(-48 * time.Hour).Unix()
		if early {
			bound = time.Now().Add(48 * time.Hour).Unix()
		}
		taker := Participant{Actor: "taker", Address: address()}
		max := "100000"
		tr := wire.Trade{Id: "regtest", State: "refunding", Maker: "maker", Taker: &taker.Actor, MakerRole: "seller", PrincipalSats: max, MaximumSats: &max}
		d := TradeDetails{Maker: Participant{Actor: "maker", Key: maker.PublicKey, Address: address()}, Taker: &taker, Operator: info.SignerPubKey[2:], Arbiter: arb.PublicKey, FeeAddress: address(), MatchedAt: bound - 3600, LatestMatchAt: bound, Delay: 512, Window: 86400, DirectFunding: &wire.DirectFundingTerms{FundingWindow: 7200}, Outcome: "early_refund", EarlyCancellation: &EarlyCancellation{MakerTimeout: true}}
		d.EarlyCancellation.Consent.Command.Actor = taker.Actor
		stamp, err := arb.SignMatch(ctx, tr.Id, d)
		if err != nil {
			t.Fatal(err)
		}
		d.MatchProof = &stamp
		tree, err := Contract(tr, d, "maker_bond")
		if err != nil {
			t.Fatal(err)
		}
		key, _, err := tree.TapTree()
		if err != nil {
			t.Fatal(err)
		}
		op, _ := Key(d.Operator)
		dest, err := (&arklib.Address{Signer: op, VtxoTapKey: key, HRP: "tark"}).EncodeV0()
		if err != nil {
			t.Fatal(err)
		}
		cli("send", "--to", dest, "--amount", "5000", "--password", "secret")
		pk, _ := ContractScript(tr, d, "maker_bond")
		script := hex.EncodeToString(pk)
		for i := 0; i < 40; i++ {
			r, e := reader.GetVtxos(ctx, indexer.WithScripts([]string{script}))
			if e == nil && len(r.Vtxos) == 1 {
				coin := r.Vtxos[0]
				d.Locks = []Lock{{Role: "maker_bond", Script: script, Value: int64(coin.Amount), Txid: coin.Txid, Vout: coin.VOut}}
				break
			}
			time.Sleep(250 * time.Millisecond)
		}
		p, err := arb.PrepareMakerPenalty(ctx, tr, d)
		if err != nil {
			t.Fatal(err)
		}
		id, _, _, err := client.SubmitTx(ctx, p.ArkTx, []string{p.Checkpoint})
		if early {
			if err == nil || !strings.Contains(err.Error(), "FORFEIT_CLOSURE_LOCKED") {
				t.Fatalf("expected timelock refusal: %v", err)
			}
			continue
		}
		if err != nil || id != p.Operation {
			t.Fatalf("mature submit %s: %v", id, err)
		}
		// Drop the submission response. Resume from the durable claim alone.
		pending, err := client.GetPendingTx(ctx, p.Proof, `{"type":"get-pending-tx","expire_at":0}`)
		if err != nil || len(pending) != 1 || pending[0].Txid != id {
			t.Fatalf("recover pending %v: %v", len(pending), err)
		}
		signed, err := arb.FinishMakerPenalty(ctx, *p, pending[0].FinalArkTx, pending[0].SignedCheckpointTxs)
		if err != nil {
			t.Fatal(err)
		}
		if err = client.FinalizeTx(ctx, id, []string{signed}); err != nil {
			t.Fatal(err)
		}
	}
}
