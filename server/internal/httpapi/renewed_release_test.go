package httpapi

import (
	"bytes"
	"encoding/json"
	"os/exec"
	"slices"
	"strings"
	"testing"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
)

func paymentApproval(t *testing.T, trade wire.Trade) market.TradePayload {
	t.Helper()
	d, err := market.ReadDetails(trade)
	if err != nil {
		t.Fatal(err)
	}
	digest, err := market.RenewedReleaseDigest(trade, d)
	if err != nil {
		t.Fatal(err)
	}
	return market.TradePayload{RenewedRelease: digest}
}

func TestQuietRenewalSellerRelease(t *testing.T) {
	t.Run("buyer offline", func(t *testing.T) { quietRenewalSellerRelease(t, "buyer", false) })
	t.Run("after declined cancellation", func(t *testing.T) { quietRenewalSellerRelease(t, "seller", true) })
}

func quietRenewalSellerRelease(t *testing.T, maker string, cancel bool) {
	f := fundedCancellation(t, maker, "matched")
	d, _ := market.ReadDetails(f.trade)
	var ready, sent, accepted wire.Receipt
	f.buyer.call(t, "command", tradeSigned(f.buyer, f.trade, "payout", market.TradePayload{Generation: d.Generation, Locks: d.Locks, Payout: &f.release, Refresh: f.refresh}), 200, &ready)
	approval := paymentApproval(t, ready.Trade)
	f.buyer.call(t, "command", tradeSigned(f.buyer, ready.Trade, "paid", struct{}{}), 409, nil)
	f.buyer.call(t, "command", tradeSigned(f.buyer, ready.Trade, "paid", market.TradePayload{RenewedRelease: strings.Repeat("ab", 32)}), 409, nil)
	paid := tradeSigned(f.buyer, ready.Trade, "paid", approval)
	paidReceipt := f.buyer.call(t, "command", paid, 200, &sent)

	// The buyer goes offline. Only the previously signed readiness consent
	// is available for the batch that replaces both expiring inputs.
	before, _ := market.ReadDetails(sent.Trade)
	for i := range f.reader.coins {
		f.reader.coins[i].ExpiresAt = time.Now().Add(time.Hour)
	}
	batch := &mockDisputeRefresher{reader: f.reader, locks: before.Locks, commitmentTxid: strings.Repeat("c1", 32), leafTxid: strings.Repeat("e2", 32)}
	f.reader.filterPoints = true
	api := f.buyer.api
	api.Offchain = batch
	_, status, err := api.reviewEscrowFunding(t.Context(), sent.Trade, before)
	api.WaitDisputeRenewals()
	if err == nil && status == escrowAwaitingArk {
		_, status, err = api.reviewEscrowFunding(t.Context(), sent.Trade, before)
	}
	if err != nil || status != "" {
		t.Fatalf("quiet renewal: %s %v", status, err)
	}
	current := f.current()
	renewed, err := market.ReadDetails(current)
	if err != nil || batch.calls != 1 || renewed.ReadinessProof == nil || renewed.Payout != nil || renewed.Deadline != before.Deadline ||
		renewed.PaymentReport == nil || renewed.PaymentReport.Signature != paid.Signature || renewed.PaymentReport.Recovery != nil {
		t.Fatalf("quiet renewal did not preserve signed payment and deadline: %v", err)
	}
	replayed, err := f.db.FinishEscrowBatch(t.Context(), current.Id, before, batch.commitmentTxid, batch.leafTxid,
		renewed.Locks, renewed.ReadinessProof, renewed.EscrowExpiresAt)
	if err != nil || replayed.Revision != current.Revision {
		t.Fatalf("duplicate observation did not recover the same renewal: %v", err)
	}

	// Build the proposal from the persisted trade using the seller's wallet
	// code, including signature and continuity checks on the buyer's report.
	cmd := exec.Command("node", "--import", "tsx", "--input-type=module", "-e", `
import {readFileSync} from "node:fs";
import {CSVMultisigTapscript} from "@arkade-os/sdk";
import {unhex} from "./web/src/protocol.ts";
import {verifyRenewedRelease,payoutTemplate,settlementPlan,details} from "./web/src/trade/model.ts";
import {psbtString} from "./web/src/wallet/psbt.ts";
const trade=JSON.parse(readFileSync(0,"utf8")),d=details(trade);
const wallet={serverUnrollScript:CSVMultisigTapscript.decode(unhex(process.argv[1]))};
function unsigned(options) {
  const {arkTx,checkpoints,proof}=payoutTemplate(wallet,settlementPlan(trade,options));
  return {signedArkTx:psbtString(arkTx),checkpointTxs:checkpoints.map(psbtString),pendingProof:psbtString(proof)};
}
console.log(JSON.stringify({
  release:{renewedRelease:verifyRenewedRelease(trade,d),payout:unsigned({parsed:{...d,renewedRelease:true}})},
  cancel:{previousState:trade.state,payout:unsigned({outcome:"refund"})}
}));`, f.authority.CheckpointScript)
	cmd.Dir = "../../.."
	raw, err := json.Marshal(current)
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stdin = bytes.NewReader(raw)
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("seller wallet: %v\n%.1000s", err, output)
	}
	var wallet struct{ Release, Cancel market.TradePayload }
	if err := json.Unmarshal(output, &wallet); err != nil || wallet.Release.RenewedRelease != approval.RenewedRelease {
		t.Fatalf("wallet proposal differs from payment: %v", err)
	}

	if cancel {
		var pending, restored wire.Receipt
		f.seller.call(t, "command", tradeSigned(f.seller, current, "cancel", wallet.Cancel), 200, &pending)
		f.buyer.call(t, "command", tradeSigned(f.buyer, pending.Trade, "decline", struct{}{}), 200, &restored)
		current = restored.Trade
		after, err := market.ReadDetails(current)
		if err != nil || current.State != "payment_sent" || after.Cancellation != nil || after.Payout != nil ||
			after.PaymentReport == nil || after.PaymentReport.Signature != paid.Signature || after.Deadline != before.Deadline {
			t.Fatalf("decline did not restore the renewed payment: %v", err)
		}
	}
	proposal := wallet.Release
	f.seller.call(t, "command", tradeSigned(f.seller, sent.Trade, "release", proposal), 409, nil)
	changed := proposal
	changed.RenewedRelease = strings.Repeat("ab", 32)
	f.seller.call(t, "command", tradeSigned(f.seller, current, "release", changed), 409, nil)
	release := tradeSigned(f.seller, current, "release", proposal)
	releaseReceipt := f.seller.call(t, "command", release, 200, &accepted)
	saved, err := market.ReadDetails(accepted.Trade)
	if err != nil || accepted.Trade.State != "releasing" || !saved.RenewedRelease || saved.Payout != nil || saved.Released == nil || saved.ReleaseConsent == nil || saved.ReleaseConsent.Signature != release.Signature {
		t.Fatalf("seller release was not persisted: %v", err)
	}
	for _, encoded := range append([]string{saved.Released.SignedArkTx}, saved.Released.CheckpointTxs...) {
		tx, err := market.ParsePSBT(encoded)
		if err != nil {
			t.Fatal(err)
		}
		if err = market.VerifySignatures(tx, saved.Operator, market.Person(accepted.Trade, saved, "seller").Key); err != nil {
			t.Fatal(err)
		}
		if market.VerifySignatures(tx, saved.Operator) == nil {
			t.Fatal("missing seller signature accepted")
		}
	}

	// Recover both receipts after a restart, without another approval.
	restarted := &API{Store: f.db, Hub: &Hub{}, Fixture: true, TradeAuthority: f.authority, WalletNetwork: api.WalletNetwork}
	f.seller.api, f.buyer.api = restarted, restarted
	if !bytes.Equal(f.buyer.call(t, "receipt", paid, 200, nil), paidReceipt) ||
		!bytes.Equal(f.seller.call(t, "receipt", release, 200, nil), releaseReceipt) ||
		!bytes.Equal(f.seller.call(t, "command", release, 200, nil), releaseReceipt) ||
		f.current().Revision != accepted.Trade.Revision {
		t.Fatal("recovered receipt or retry changed a committed result")
	}

	// Exercise writer admission only. The fake provider echoes the arbiter's
	// partial bundle and cannot sign or finalize the payout.
	transport := &executionTransport{}
	restarted.Offchain = transport
	claim := func(b *browser) writerDevice {
		writer := newWriter(t, b.key)
		writer.scope = scopedCommand(wire.WriterCommand{Key: b.actor}, current.Id).Scope
		writer.scope.Generation, writer.authority = saved.Generation, f.authority.PublicKey
		b.call(t, "writer", writer.sign("claim", "0", "", "", ""), 200, nil)
		return writer
	}
	submit := func(writer writerDevice, payout market.Submission) wire.WriterExecution {
		raw, _ := json.Marshal(struct {
			SignedArkTx   string   `json:"signedArkTx"`
			CheckpointTxs []string `json:"checkpointTxs"`
		}{payout.SignedArkTx, payout.CheckpointTxs})
		tx, err := market.ParsePSBT(payout.SignedArkTx)
		if err != nil {
			t.Fatal(err)
		}
		return executionCommand(writer, "1", tx.UnsignedTx.TxID(), "submit", string(raw))
	}
	writer := claim(f.seller)
	reordered := *saved.Released
	reordered.CheckpointTxs = slices.Clone(reordered.CheckpointTxs)
	slices.Reverse(reordered.CheckpointTxs)
	f.buyer.call(t, "execute", submit(claim(f.buyer), *saved.Released), 409, nil)
	f.seller.call(t, "execute", submit(writer, f.release), 409, nil)
	f.seller.call(t, "execute", submit(writer, reordered), 409, nil)
	if transport.submits != 0 {
		t.Fatal("unauthorized release reached the provider")
	}
	dispatch := submit(writer, *saved.Released)
	first := f.seller.call(t, "execute", dispatch, 200, nil)
	retry := f.seller.call(t, "execute", dispatch, 200, nil)
	if !bytes.Equal(first, retry) || transport.submits != 1 || transport.finalizes != 0 {
		t.Fatal("seller's exact retry changed or repeated the dispatch")
	}
}
