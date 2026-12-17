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

	"arket/server/internal/ark"
	"arket/server/internal/wire"
	"arket/server/test/walletfixture"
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
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
	defer cancel()
	url := os.Getenv("ARKET_REGTEST_ARK_URL")
	container, dataDir := os.Getenv("ARKET_REGTEST_ARK_CONTAINER"), os.Getenv("ARKET_REGTEST_ARK_DATADIR")
	if url == "" || container == "" || dataDir == "" {
		t.Fatal("set the regtest target or run scripts/test-escrow-regtest.mjs")
	}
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
	observer := ark.Observer{Indexer: reader}
	cli := func(args ...string) []byte {
		cmd := exec.CommandContext(ctx, "docker", append([]string{"exec", container, "ark", "--datadir", dataDir}, args...)...)
		b, e := cmd.CombinedOutput()
		if e != nil {
			t.Fatal(e, string(b))
		}
		return b
	}
	var config struct {
		Network string `json:"network"`
		Signer  string `json:"signer_pubkey"`
	}
	if err := json.Unmarshal(cli("config"), &config); err != nil || config.Network != "regtest" || config.Signer != info.SignerPubKey {
		t.Fatal("local regtest provider and synthetic wallet must match")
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
	finish := func(arb *Authority, p *MakerPenalty) {
		t.Helper()
		retained, err := ParsePSBT(p.Checkpoint)
		if err != nil {
			t.Fatal(err)
		}
		unsigned, err := UnsignedCheckpoint(retained)
		if err != nil {
			t.Fatal(err)
		}
		id, _, _, err := client.SubmitTx(ctx, p.ArkTx, []string{unsigned})
		if err != nil || id != p.Operation {
			t.Fatalf("offer spend %s: %v", id, err)
		}
		// The provider indexes accepted submissions asynchronously. Recover only
		// through the saved proof, without resubmitting or using the lost reply.
		lookup, stop := context.WithTimeout(ctx, 10*time.Second)
		defer stop()
		const message = `{"type":"get-pending-tx","expire_at":0}`
		pending, err := client.GetPendingTx(lookup, p.Proof, message)
		for err == nil && len(pending) == 0 {
			select {
			case <-lookup.Done():
				t.Fatal("accepted offer spend never became visible to pending lookup")
			case <-time.After(250 * time.Millisecond):
				pending, err = client.GetPendingTx(lookup, p.Proof, message)
			}
		}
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
		// A finalize acknowledgement alone is insufficient for the coordinator.
		observe, cancelObserve := context.WithTimeout(ctx, 10*time.Second)
		defer cancelObserve()
		for {
			done, err := observer.Completed(observe, p.Operation)
			if err == nil && done {
				return
			}
			select {
			case <-observe.Done():
				t.Fatalf("final offer spend outputs not observed: %v", err)
			case <-time.After(250 * time.Millisecond):
			}
		}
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
		maxFiat := "10000"
		tr := wire.Trade{Id: "821f691a-3964-42f0-862e-f424d3f0b9ec", PolicyId: PolicyID, FiatCurrency: "USD", FiatMinor: maxFiat, MaximumFiatMinor: &maxFiat, State: "refunding", Maker: "maker", Taker: &taker.Actor, MakerRole: "seller", PrincipalSats: max, MaximumSats: &max}
		d := TradeDetails{Reserve: EscrowReserve, Generation: "421f691a-3964-42f0-862e-f424d3f0b9ec", MinimumFiat: maxFiat, Maker: Participant{Actor: "maker", Key: maker.PublicKey, Address: address()}, Taker: &taker, Operator: info.SignerPubKey[2:], Arbiter: arb.PublicKey, FeeAddress: address(), MatchedAt: bound - 3600, LatestMatchAt: bound, Delay: int64(info.UnilateralExitDelay), PaymentMethod: "ach", PaymentOptions: []PaymentOption{{Method: "ach", Class: SpeedStandard, Seconds: 86400}}, DirectFunding: wire.DirectFundingTerms{FundingWindow: 7200}, Outcome: "early_refund"}
		sign := penaltySigners(t, &tr, &d)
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
		pk, err := ContractScript(tr, d, "maker_bond")
		if err != nil {
			t.Fatal(err)
		}
		script := hex.EncodeToString(pk)
		for i := 0; i < 40; i++ {
			r, e := reader.GetVtxos(ctx, indexer.WithScripts([]string{script}))
			if e != nil {
				t.Fatal("read maker deposit:", e)
			}
			if len(r.Vtxos) != 0 {
				if len(r.Vtxos) != 1 || r.Vtxos[0].Script != script || r.Vtxos[0].Amount != 5000 {
					t.Fatal("unexpected regtest maker deposit")
				}
				coin := r.Vtxos[0]
				d.Locks = []Lock{{Role: "maker_bond", Script: script, Value: int64(coin.Amount), Txid: coin.Txid, Vout: coin.VOut}}
				break
			}
			time.Sleep(250 * time.Millisecond)
		}
		if len(d.Locks) == 0 {
			t.Fatal("regtest transfer returned but its maker deposit was never indexed")
		}
		sign(tr, &d)
		p, err := arb.PrepareMakerPenalty(ctx, tr, d)
		if err != nil {
			t.Fatal(err)
		}
		if !early {
			finish(arb, p)
			t.Log("recovered the mature penalty and verified its finalized outputs")
			continue
		}
		_, _, _, err = client.SubmitTx(ctx, p.ArkTx, []string{p.Checkpoint})
		if err == nil || !strings.Contains(err.Error(), "FORFEIT_CLOSURE_LOCKED") {
			t.Fatalf("expected timelock refusal: %v", err)
		}
		t.Log("provider rejected the premature penalty")

		// Only a synthetic publication deposit exists. With no admitted take,
		// move the deposit to a new deadline, then return it to its maker.
		tr.State, tr.Taker, tr.MinimumSats = "listed", nil, tr.MaximumSats
		tr.MakerBondSats, tr.TakerBondSats, tr.MakerFeeSats, tr.TakerFeeSats = "5000", "5000", "500", "1000"
		d.Outcome, d.Taker, d.EarlyCancellation = "", nil, nil
		d.PublicDuration = 86400
		d.Rate = wire.ExchangeRate{Currency: "USD", Rate: "100000"}
		fresh := d
		fresh.Generation, fresh.Locks = "521f691a-3964-42f0-862e-f424d3f0b9ec", nil
		fresh.LatestMatchAt += 3600
		rollover := regtestOfferSpend(t, ctx, tr, d, &fresh, maker, arb)
		finish(arb, rollover)
		target, err := ContractScript(tr, fresh, "maker_bond")
		if err != nil || hex.EncodeToString(target) == script {
			t.Fatal("rollover must change the deposit contract", err)
		}
		fresh.Locks = []Lock{{Role: "maker_bond", Script: hex.EncodeToString(target), Value: 5000, Txid: rollover.Operation}}
		fresh.Outcome = "withdrawal"
		finish(arb, regtestOfferSpend(t, ctx, tr, fresh, nil, maker, arb))
		t.Log("verified the replacement offer and cooperative return of its full deposit")
	}
}

// Build both user-authorized spends with the browser SDK. Signing keys
// stay in the Go process.
func regtestOfferSpend(t *testing.T, ctx context.Context, trade wire.Trade, d TradeDetails, fresh *TradeDetails, maker, arb *Authority) *MakerPenalty {
	t.Helper()
	next, err := json.Marshal(fresh)
	if err != nil {
		t.Fatal(err)
	}
	PutDetails(&trade, d)
	row, err := json.Marshal(trade)
	if err != nil {
		t.Fatal(err)
	}
	cmd := walletfixture.Command(ctx, `
import {CSVMultisigTapscript} from "@arkade-os/sdk";
import {payoutTemplate,rolloverTemplate} from "./web/src/trade/model.ts";
import {psbtString} from "./web/src/wallet/psbt.ts";
const wallet={serverUnrollScript:CSVMultisigTapscript.decode(Buffer.from(process.argv[2],"hex"))};
const trade=JSON.parse(process.argv[1]),fresh=JSON.parse(process.argv[3]);
const {arkTx,checkpoints,proof}=fresh?rolloverTemplate(wallet,trade,fresh):payoutTemplate(wallet,trade);
process.stdout.write(JSON.stringify({signedArkTx:psbtString(arkTx),
  checkpointTxs:checkpoints.map(psbtString),pendingProof:psbtString(proof)}));`, string(row), arb.CheckpointScript, string(next))
	cmd.Stderr = os.Stderr
	raw, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	var request Submission
	if err = json.Unmarshal(raw, &request); err != nil {
		t.Fatal(err)
	}
	if fresh != nil {
		signed, err := maker.signPayout(ctx, request)
		if err != nil {
			t.Fatal(err)
		}
		rollover, err := arb.PrepareRollover(ctx, trade, d, trade, *fresh, signed)
		if err != nil {
			t.Fatal(err)
		}
		return rollover
	}
	approved, err := arb.Withdraw(ctx, trade, d, request)
	if err != nil {
		t.Fatal(err)
	}
	// Withhold the arbiter's checkpoint signature until the provider reply
	// is verified, exactly as on a rollover.
	approved.CheckpointTxs = request.CheckpointTxs
	signed, err := maker.signPayout(ctx, approved)
	if err != nil {
		t.Fatal(err)
	}
	tx, err := ParsePSBT(signed.SignedArkTx)
	if err != nil {
		t.Fatal(err)
	}
	return &MakerPenalty{Operation: tx.UnsignedTx.TxID(), ArkTx: signed.SignedArkTx, Checkpoint: signed.CheckpointTxs[0], Proof: signed.PendingProof}
}
