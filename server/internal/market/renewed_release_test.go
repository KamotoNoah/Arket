package market

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	"arket/server/internal/deployment"
	"arket/server/internal/wire"
	"arket/server/test/walletfixture"
)

func TestRenewedRelease(t *testing.T) {
	walletfixture.RequireNode(t)
	a, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	for _, scenario := range []string{"buyer", "seller", "buyer-rotate", "seller-rotate"} {
		maker, _, rotate := strings.Cut(scenario, "-rotate")
		t.Run(scenario, func(t *testing.T) {
			// The buyer goes offline after reporting payment. The seller authorizes
			// a second renewal and signs alternative release commands for rejection tests.
			raw, err := walletfixture.Command(t.Context(), `
import {tradeCryptoFixture} from "./web/test/trade-fixture.ts";
import {signTrade} from "./web/src/wallet/keys.ts";
import {signDisputeRefresh} from "./web/src/wallet/trade.ts";
import {psbtString} from "./web/src/wallet/psbt.ts";
import {NETWORK,COORDINATOR,unhex} from "./web/src/protocol.ts";
import {CHAIN} from "./web/src/deployment.ts";
import {renewalLocks,renewedReleaseDigest,tradeCommandBytes,payoutTemplate,settlementPlan} from "./web/src/trade/model.ts";

const retired=process.argv[3].endsWith("-rotate")?{async xOnlyPublicKey(){return unhex(CHAIN.retiredSigners.at(-1).slice(2))}}:undefined;
const f=await tradeCryptoFixture(process.argv[1],process.argv[2],undefined,undefined,true,retired);
try {
  const {trade,data:d}=f;
  const sign=(role,action,payload)=>{
    const command={command_id:crypto.randomUUID(),action,actor:f[role+"Member"].actor,trade_id:trade.id,
      expected_revision:trade.revision,network:NETWORK,coordinator:COORDINATOR,payload:JSON.stringify(payload)};
    return {command,signature:signTrade(tradeCommandBytes(command),f[role],trade.id)};
  };
  delete d.releaseConsent;
  const refresh=async(role,locks)=>sign(role,role==="buyer"?"payout":"renew_escrow",{
    generation:d.generation,locks,refresh:await signDisputeRefresh(f[role],f[role+"Member"],settlementPlan(trade,{locks})),
    ...(role==="buyer"?{payout:f.early}:{})
  });
  d.readinessRenewal=await refresh("buyer",d.locks);
  trade.state="funded";
  trade.details=JSON.stringify(d);
  const renewedRelease=renewedReleaseDigest(trade,d);
  const paid=sign("buyer","paid",{renewedRelease});
  const missing=sign("buyer","paid",{});
  const mismatch=sign("buyer","paid",{renewedRelease:"ff".repeat(32)});
  const replace=byte=>renewalLocks(trade,d,retired?CHAIN.signer.slice(2):undefined).map((l,vout)=>({...l,txid:byte.repeat(32),vout}));
  const first=replace("ab"),second=replace("cd");
  const renewal=await refresh("seller",first);
  const release=(locks,renewed=true,change=()=>{})=>{
    const plan=settlementPlan(trade,{parsed:{...d,locks,renewedRelease:renewed,payout:undefined}});
    const {arkTx,checkpoints,proof}=payoutTemplate(f.wallet,plan);
    change(arkTx);
    return sign("seller","release",{renewedRelease,payout:{signedArkTx:psbtString(arkTx),
      checkpointTxs:checkpoints.map(psbtString),pendingProof:psbtString(proof)}});
  };
  console.log(JSON.stringify({trade,checkpoint:f.checkpointTapscript,paid,missing,mismatch,first,second,renewal,
    prior:release(first),exact:release(second),wrongLeaf:release(second,false),
    redirect:release(second,true,tx=>tx.updateOutput(0,{script:tx.getOutput(1).script})),
    changedFee:release(second,true,tx=>{
      tx.updateOutput(0,{amount:tx.getOutput(0).amount-1n});
      tx.updateOutput(2,{amount:tx.getOutput(2).amount+1n});
    }),
    delayed:release(second,true,tx=>tx.updateInput(1,{sequence:10})),
    changedAnchor:release(second,true,tx=>tx.updateOutput(3,{script:tx.getOutput(1).script}))}));
} finally {f.close();}`, maker, a.PublicKey, scenario).CombinedOutput()
			if err != nil {
				t.Fatalf("wallet fixture: %v\n%s", err, raw)
			}
			var f struct {
				Trade                                                               wire.Trade
				Checkpoint                                                          string
				First, Second                                                       []Lock
				Paid, Missing, Mismatch, Renewal, Prior, Exact, Redirect, WrongLeaf wire.SignedTradeCommand
				ChangedFee, Delayed, ChangedAnchor                                  wire.SignedTradeCommand
			}
			if err := json.Unmarshal(raw, &f); err != nil {
				t.Fatal(err)
			}
			a.CheckpointScript = f.Checkpoint
			d, err := ReadDetails(f.Trade)
			if err != nil {
				t.Fatal(err)
			}
			if rotate {
				approval, current := CurrentEscrowRenewal(d)
				if !current || !d.NeedsSignerRotation() || approval.Refresh.NextSigner != deployment.Signer[2:] || f.First[0].Signer != approval.Refresh.NextSigner || f.First[1].Signer != approval.Refresh.NextSigner ||
					f.First[0].Script == d.Locks[0].Script || f.First[1].Script != f.First[0].Script {
					t.Fatal("wallet did not rotate both outputs to the active key")
				}
				_, signer, err := a.SignDisputeRefresh(t.Context(), f.Trade, d, d.Locks, approval.Consent.Command.Actor, *approval.Refresh)
				if err != nil {
					t.Fatal("could not co-sign exact rotation:", err)
				}
				signer.Zero()
				for _, target := range []string{"", d.Operator, d.Arbiter, strings.Repeat("90", 32)} {
					bad := *approval.Refresh
					bad.NextSigner = target
					if ValidateDisputeRefresh(f.Trade, d, d.Locks, approval.Consent.Command.Actor, bad) == nil {
						t.Fatal("accepted a substituted target signer")
					}
				}
			}
			digest, err := RenewedReleaseDigest(f.Trade, d)
			if err != nil {
				t.Fatal(err)
			}
			duplicate := d
			duplicate.Locks = slices.Clone(d.Locks)
			duplicate.Locks[1].Txid = duplicate.Locks[0].Txid
			duplicate.Locks[1].Vout = duplicate.Locks[0].Vout
			if _, err := RenewedReleaseDigest(f.Trade, duplicate); err == nil {
				t.Fatal("same outpoint counted as both deposits")
			}
			deadline := d.Deadline
			paid := func(s wire.SignedTradeCommand) error {
				var p TradePayload
				if err := json.Unmarshal([]byte(s.Command.Payload), &p); err != nil {
					t.Fatal(err)
				}
				return ApplyRecordedCommand(&f.Trade, &d, s, p, deadline+1)
			}
			if paid(f.Missing) == nil || paid(f.Mismatch) == nil || d.PaymentReport != nil || f.Trade.State != "funded" {
				t.Fatal("payment report accepted missing or different terms")
			}
			if err := paid(f.Paid); err != nil {
				t.Fatal(err)
			}
			if d.PaymentReport == nil || d.PaymentReport.Signature != f.Paid.Signature || f.Trade.State != "payment_sent" || d.Deadline != deadline {
				t.Fatal("late payment report lost consent or changed the agreed deadline")
			}
			if _, err := a.ReleaseRenewed(t.Context(), f.Trade, d, f.Prior); err == nil {
				t.Fatal("renewed release before an observed renewal")
			}
			proof := func(locks []Lock, consent *wire.SignedTradeCommand, id string) *DisputeRefreshProof {
				step := d
				step.ReadinessRenewal = consent
				p, err := a.SignDisputeRefreshProof(t.Context(), f.Trade, step, strings.Repeat(id, 32), locks, d.PaymentReadyAt+10)
				if err != nil {
					t.Fatal(err)
				}
				return p
			}
			original := d.Payout
			d.Payout, d.Locks = nil, f.First
			d.ReadinessProof = proof(f.First, d.ReadinessRenewal, "11")
			if _, err := a.ReleaseRenewed(t.Context(), f.Trade, d, f.Prior); err != nil {
				t.Fatal("first renewal:", err)
			}
			d.Locks = f.Second
			d.RenewalHistory = []EscrowRenewalRecord{{Consent: f.Renewal, Proof: *proof(f.Second, &f.Renewal, "22")}}
			if next, err := RenewedReleaseDigest(f.Trade, d); err != nil || next != digest {
				t.Fatalf("verified renewals must preserve the original approval: %v", err)
			}
			released, err := a.ReleaseRenewed(t.Context(), f.Trade, d, f.Exact)
			if err != nil {
				t.Fatal("second renewal:", err)
			}
			stored := d
			stored.RenewedRelease, stored.Released = true, &released
			if err := ValidatePayout(f.Trade, stored, released, f.Checkpoint, d.Arbiter); err != nil {
				t.Fatal("authority must sign the exact seller branch, checkpoints and proof:", err)
			}
			if ValidatePayout(f.Trade, stored, released, f.Checkpoint, d.Arbiter, Person(f.Trade, d, "seller").Key) == nil {
				t.Fatal("seller spending signatures must still be required")
			}
			if ValidatePayout(f.Trade, d, released, f.Checkpoint) == nil {
				t.Fatal("ordinary payout accepted a renewed release branch")
			}
			stale := f.Trade
			stale.Revision = "99"
			if _, err := a.ReleaseRenewed(t.Context(), stale, d, f.Exact); err == nil {
				t.Fatal("release authorized for a different revision")
			}
			forged := f.Exact
			forged.Signature = strings.Repeat("00", 64)
			for name, command := range map[string]wire.SignedTradeCommand{
				"old inputs": f.Prior, "other branch": f.WrongLeaf, "forged seller": forged, "changed anchor": f.ChangedAnchor,
			} {
				if _, err := a.ReleaseRenewed(t.Context(), f.Trade, d, command); err == nil {
					t.Errorf("signed %s", name)
				}
			}
			for name, command := range map[string]wire.SignedTradeCommand{
				"changed recipient": f.Redirect, "changed fee": f.ChangedFee, "delayed input": f.Delayed,
			} {
				if _, err := a.ReleaseRenewed(t.Context(), f.Trade, d, command); !errors.Is(err, errReleasePolicy) {
					t.Errorf("expected the compiled settlement policy to reject %s, got %v", name, err)
				}
			}
			for name, change := range map[string]func(*TradeDetails){
				"missing payment report":     func(v *TradeDetails) { v.PaymentReport = nil },
				"unapproved terms":           func(v *TradeDetails) { v.PaymentReport = &f.Mismatch },
				"original payout still live": func(v *TradeDetails) { v.Payout = original },
				"replaced destination":       func(v *TradeDetails) { v.FeeAddress = v.Maker.Address },
				"changed timing":             func(v *TradeDetails) { v.PaymentReadyAt++ },
				"missing renewal":            func(v *TradeDetails) { v.RenewalHistory = nil },
				"forged continuation":        func(v *TradeDetails) { v.RenewalHistory[0].Proof.Signature = strings.Repeat("00", 64) },
				"edited authorization":       func(v *TradeDetails) { v.RenewalHistory[0].Consent.Command.ExpectedRevision = "999" },
				"cancellation":               func(v *TradeDetails) { v.Cancellation = &f.Paid },
				"dispute":                    func(v *TradeDetails) { v.Dispute = &f.Paid },
			} {
				bad := d
				bad.RenewalHistory = slices.Clone(d.RenewalHistory)
				change(&bad)
				if _, err := a.ReleaseRenewed(t.Context(), f.Trade, bad, f.Exact); err == nil {
					t.Errorf("signed with %s", name)
				}
			}
		})
	}
}
