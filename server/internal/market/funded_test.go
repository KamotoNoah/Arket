package market

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"

	"arket/server/internal/wire"
	"arket/server/test/walletfixture"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"github.com/btcsuite/btcd/txscript"
)

func TestSDKMakerBondCompletionPreservesBothRolesAndExactPayout(t *testing.T) {
	walletfixture.RequireNode(t)
	authority, e := NewAuthority("")
	if e != nil {
		t.Fatal(e)
	}
	for _, role := range []string{"buyer", "seller"} {
		t.Run(role, func(t *testing.T) {
			// Cross-language fixture uses the pinned browser SDK. Output contains public
			// transaction/signature bytes only; all generated private keys stay in RAM.
			cmd := walletfixture.Command(t.Context(), `
import {paidTradeFixture} from './web/test/trade-fixture.ts';
import {escrowSigner} from './web/src/wallet/trade.ts';
import {psbtString} from './web/src/wallet/psbt.ts';
const f=await paidTradeFixture(process.argv[1],process.argv[2]);
const {raw,signer}=escrowSigner(f.buyer,f.buyerMember);
try {
  const wrong=f.template.arkTx.clone(),delayed=f.template.arkTx.clone();
  wrong.updateOutput(0,{script:wrong.getOutput(1).script});
  delayed.updateInput(1,{sequence:10});
  const approve=async tx=>({...f.early,signedArkTx:psbtString(await signer.sign(tx))});
  process.stdout.write(JSON.stringify({trade:f.trade,payout:f.early,wrongRecipient:await approve(wrong),
    delayed:await approve(delayed),checkpoint:f.checkpointTapscript}));
} finally {raw.fill(0);f.close();}`, role, authority.PublicKey)
			raw, e := cmd.Output()
			if e != nil {
				t.Fatal("public SDK fixture failed")
			}
			var fixture struct {
				Trade                           wire.Trade
				Payout, WrongRecipient, Delayed Submission
				Checkpoint                      string
			}
			if json.Unmarshal(raw, &fixture) != nil {
				t.Fatal("invalid public SDK fixture")
			}
			d, e := ReadDetails(fixture.Trade)
			if e != nil {
				t.Fatal(e)
			}
			approval, err := ReleaseApproval(fixture.Payout)
			var seller TradePayload
			if err != nil || d.ReleaseConsent == nil || json.Unmarshal([]byte(d.ReleaseConsent.Command.Payload), &seller) != nil ||
				seller.Payout != nil || seller.Operation != approval.Operation || seller.PayoutDigest != approval.PayoutDigest {
				t.Fatal("browser and coordinator disagree on the compact release approval")
			}
			authority.CheckpointScript = fixture.Checkpoint
			if e = ValidatePayout(fixture.Trade, d, fixture.Payout, fixture.Checkpoint, Person(fixture.Trade, d, "buyer").Key); e != nil {
				t.Fatal(e)
			}
			for name, changed := range map[string]Submission{"wrong recipient": fixture.WrongRecipient, "delayed input": fixture.Delayed} {
				tx, err := ParsePSBT(changed.SignedArkTx)
				if err != nil {
					t.Fatal(err)
				}
				if err = VerifySignatures(tx, d.Operator, Person(fixture.Trade, d, "seller").Key); err != nil {
					t.Fatalf("%s must have a valid buyer signature: %v", name, err)
				}
				if err = ValidatePayout(fixture.Trade, d, changed, fixture.Checkpoint, Person(fixture.Trade, d, "buyer").Key); err != errReleasePolicy {
					t.Fatalf("expected compiled release policy to refuse %s, got %v", name, err)
				}
			}
			if e = ValidatePayout(fixture.Trade, d, fixture.Payout, fixture.Checkpoint+"00", Person(fixture.Trade, d, "buyer").Key); e == nil {
				t.Fatal("different checkpoint policy accepted")
			}
			if d.PaymentReport == nil || d.ReadinessRenewal == nil {
				t.Fatal("missing signed payment fixture")
			}
			forged := *d.PaymentReport
			forged.Signature = strings.Repeat("00", 64)
			for name, report := range map[string]*wire.SignedTradeCommand{
				"missing": nil, "forged": &forged, "payout approval": d.ReadinessRenewal, "seller command": d.ReleaseConsent,
			} {
				bad := d
				bad.PaymentReport = report
				if _, err := authority.Release(t.Context(), fixture.Trade, bad, fixture.Payout); err == nil {
					t.Fatalf("accepted %s in place of a signed buyer payment report", name)
				}
			}
			changed := d
			changed.PaymentReadyAt++
			if _, err := authority.Release(t.Context(), fixture.Trade, changed, fixture.Payout); err == nil {
				t.Fatal("accepted a report for different payment terms")
			}
			released, e := authority.Release(context.Background(), fixture.Trade, d, fixture.Payout)
			if e != nil {
				t.Fatal(e)
			}
			tx, _ := ParsePSBT(released.SignedArkTx)
			if e = VerifySignatures(tx, d.Operator, Person(fixture.Trade, d, "seller").Key); e != nil {
				t.Fatal(e)
			}
			for _, encoded := range released.CheckpointTxs {
				cp, _ := ParsePSBT(encoded)
				if e = VerifySignatures(cp, d.Operator, Person(fixture.Trade, d, "seller").Key); e != nil {
					t.Fatal(e)
				}
			}
			if e = ValidatePayout(fixture.Trade, d, released, fixture.Checkpoint, Person(fixture.Trade, d, "buyer").Key, Person(fixture.Trade, d, "seller").Key); e == nil {
				t.Fatal("arbiter must not supply the seller's principal authorization")
			}
			altered := fixture.Payout
			p, _ := ParsePSBT(altered.SignedArkTx)
			p.UnsignedTx.TxOut[0].Value--
			p.UnsignedTx.TxOut[2].Value++
			altered.SignedArkTx, _ = p.B64Encode()
			if _, e = authority.Release(context.Background(), fixture.Trade, d, altered); e == nil {
				t.Fatal("changed fees/payout accepted")
			}
			fixture.Trade.State = "funded"
			if _, e = authority.Release(context.Background(), fixture.Trade, d, fixture.Payout); e == nil {
				t.Fatal("unpaid maker bond completion accepted")
			}
		})
	}
}

func TestPairBondRejectsValidMakerSignatureForDifferentDestination(t *testing.T) {
	walletfixture.RequireNode(t)
	authority, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	const role = "buyer"
	cmd := walletfixture.Command(t.Context(), `
import {SingleKey} from '@arkade-os/sdk';
import {tradeCryptoFixture} from './web/test/trade-fixture.ts';
import {binding,bondPairingTrade,details,rolloverTemplate} from './web/src/trade/model.ts';
import {escrowContract} from './web/src/wallet/contracts.ts';
import {escrowSigner} from './web/src/wallet/trade.ts';import {payoutTemplate} from './web/src/trade/model.ts';import {psbtString} from './web/src/wallet/psbt.ts';
import {hex} from './web/src/protocol.ts';
const role=process.argv[1], f=await tradeCryptoFixture(role,process.argv[2],undefined,undefined,false);
const {raw,signer}=escrowSigner(f[role],role==='buyer'?f.buyerMember:f.sellerMember);
try {
 f.trade.state='matched';
 const trade=bondPairingTrade(f.trade), template=payoutTemplate(f.wallet,trade), d=details(trade);
 const paired={...d,makerBondPaired:true,taker:{...d.taker,key:hex(await SingleKey.fromRandomBytes().xOnlyPublicKey())}};
 const other=escrowContract(binding({...trade,details:JSON.stringify(paired)},'maker_bond')).pkScript;
 const checkpointTxs=await Promise.all(template.checkpoints.map(async cp=>psbtString(await signer.sign(cp))));
 const pendingProof=psbtString(await signer.sign(template.proof));
 const wrong=template.arkTx.clone(); wrong.updateOutput(0,{script:other});
 const short=template.arkTx.clone(); short.updateOutput(0,{amount:short.getOutput(0).amount-1n});
 const [exact,wrongTaker,shortBond]=await Promise.all([template.arkTx,wrong,short].map(async tx=>({signedArkTx:psbtString(await signer.sign(tx)),checkpointTxs,pendingProof})));
 const otherLock={...d,locks:d.locks.map(lock=>({...lock,txid:lock.txid==='01'.repeat(32)?'02'.repeat(32):'01'.repeat(32)}))};
 const alternative=payoutTemplate(f.wallet,{...trade,details:JSON.stringify(otherLock)});
 const wrongBond={signedArkTx:psbtString(await signer.sign(alternative.arkTx)),checkpointTxs:await Promise.all(alternative.checkpoints.map(async cp=>psbtString(await signer.sign(cp)))),pendingProof:psbtString(await signer.sign(alternative.proof))};
 const previous={...d,outcome:undefined,taker:undefined,fundingDeadline:undefined}, listing={...trade,state:'listed',taker:undefined,details:JSON.stringify(previous)};
 const fresh={...previous,generation:crypto.randomUUID(),maker:{...previous.maker,key:hex(await SingleKey.fromRandomBytes().xOnlyPublicKey())}};
 const renewal=rolloverTemplate(f.wallet,listing,fresh);
 const rollover={signedArkTx:psbtString(await signer.sign(renewal.arkTx)),checkpointTxs:await Promise.all(renewal.checkpoints.map(async cp=>psbtString(await signer.sign(cp)))),pendingProof:psbtString(await signer.sign(renewal.proof))};
 process.stdout.write(JSON.stringify({trade,checkpoint:f.checkpointTapscript,exact,wrongTaker,shortBond,wrongBond,listing,fresh,rollover}));
} finally {raw.fill(0);f.close();}`, role, authority.PublicKey)
	raw, err := cmd.Output()
	if err != nil {
		t.Fatal("public SDK pairing fixture failed:", err)
	}
	var f struct {
		Trade                                             wire.Trade
		Checkpoint                                        string
		Exact, WrongTaker, ShortBond, WrongBond, Rollover Submission
		Listing                                           wire.Trade
		Fresh                                             TradeDetails
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	d, err := ReadDetails(f.Trade)
	if err != nil {
		t.Fatal(err)
	}
	authority.CheckpointScript = f.Checkpoint
	previous, err := ReadDetails(f.Listing)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = authority.PrepareRollover(t.Context(), f.Listing, previous, f.Listing, f.Fresh, f.Rollover); err != nil {
		t.Fatal("valid rollover:", err)
	}
	if _, err = authority.PrepareRollover(t.Context(), f.Listing, previous, f.Listing, f.Fresh, f.Exact); err == nil {
		t.Fatal("renewal accepted a pairing destination")
	}

	if err := ValidatePayout(f.Trade, d, f.Exact, f.Checkpoint, d.Maker.Key); err != nil {
		t.Fatal(err)
	}
	if _, err := authority.PairBond(context.Background(), f.Trade, d, f.Exact); err != nil {
		t.Fatal(err)
	}
	for _, candidate := range []struct {
		name, reason string
		spend        Submission
	}{{"wrong taker", "payout allocation differs", f.WrongTaker}, {"one sat short", "payout allocation differs", f.ShortBond}, {"other same-value bond", "payout inputs differ", f.WrongBond}} {
		tx, err := ParsePSBT(candidate.spend.SignedArkTx)
		if err != nil {
			t.Fatal(err)
		}
		if err = VerifySignatures(tx, d.Arbiter, d.Operator); err != nil {
			t.Fatalf("%s: invalid maker signature: %v", candidate.name, err)
		}
		got, err := authority.PairBond(context.Background(), f.Trade, d, candidate.spend)
		if err == nil || err.Error() != candidate.reason || got.SignedArkTx != candidate.spend.SignedArkTx {
			t.Fatalf("%s: expected refusal without arbiter signature, got %v", candidate.name, err)
		}
	}
}

func TestFinalCheckpointsMatchByIdentityAndRetainEverySignature(t *testing.T) {
	walletfixture.RequireNode(t)
	cmd := walletfixture.Command(t.Context(), `import {paidTradeFixture} from './web/test/trade-fixture.ts';import {signPayout} from './web/src/wallet/trade.ts';import {psbtString} from './web/src/wallet/psbt.ts';import {financialPSBT} from './web/src/wallet/psbt.ts';const f=await paidTradeFixture();try{const s=await signPayout(f.wallet,f.seller,f.sellerMember,f.trade,f.early);const signed=await Promise.all(s.checkpointTxs.map(async cp=>psbtString(await f.operator.sign(await f.arbiter.sign(financialPSBT(cp))))));process.stdout.write(JSON.stringify({expected:f.early.checkpointTxs,signed:[signed[1],signed[0]]}));}finally{f.close();}`)
	raw, err := cmd.Output()
	if err != nil {
		t.Fatal("public SDK checkpoint fixture failed")
	}
	var fixture struct{ Expected, Signed []string }
	if json.Unmarshal(raw, &fixture) != nil {
		t.Fatal("invalid fixture")
	}
	if err := VerifyFinalCheckpoints(fixture.Signed, fixture.Expected); err != nil {
		t.Fatal(err)
	}
	if VerifyFinalCheckpoints(fixture.Signed[:1], fixture.Expected) == nil {
		t.Fatal("missing checkpoint accepted")
	}
	duplicate := []string{fixture.Signed[0], fixture.Signed[0]}
	if VerifyFinalCheckpoints(duplicate, fixture.Expected) == nil {
		t.Fatal("duplicate checkpoint accepted")
	}
	if VerifyFinalCheckpoints(append(append([]string{}, fixture.Signed...), fixture.Signed[0]), fixture.Expected) == nil {
		t.Fatal("unexpected extra checkpoint accepted")
	}
	if VerifyFinalCheckpoints(fixture.Signed, []string{fixture.Expected[0], fixture.Expected[0]}) == nil {
		t.Fatal("duplicate expected checkpoint accepted")
	}
	changed := append([]string{}, fixture.Signed...)
	tx, _ := ParsePSBT(changed[0])
	tx.UnsignedTx.TxOut[0].Value++
	changed[0], _ = tx.B64Encode()
	if VerifyFinalCheckpoints(changed, fixture.Expected) == nil {
		t.Fatal("unexpected transaction replacing an expected checkpoint accepted")
	}
	tx, _ = ParsePSBT(fixture.Signed[0])
	tx.Inputs[0].TaprootScriptSpendSig[0].Signature[0] ^= 1
	changed[0], _ = tx.B64Encode()
	if VerifyFinalCheckpoints(changed, fixture.Expected) == nil {
		t.Fatal("changed signature accepted")
	}
	tx, _ = ParsePSBT(fixture.Signed[0])
	tx.Inputs[0].TaprootLeafScript = nil
	tx.Inputs[0].TaprootScriptSpendSig = nil
	changed[0], _ = tx.B64Encode()
	if VerifyFinalCheckpoints(changed, fixture.Expected) == nil {
		t.Fatal("missing signing leaf accepted as verified preparation")
	}
}

func TestEarlyCancellationReturnsSellerPrincipalWithOnlyBondAtRisk(t *testing.T) {
	walletfixture.RequireNode(t)
	a, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	for _, maker := range []string{"buyer", "seller"} {
		t.Run(maker, func(t *testing.T) {
			cmd := walletfixture.Command(t.Context(), `
import {tradeCryptoFixture} from './web/test/trade-fixture.ts';
import {psbtString} from './web/src/wallet/psbt.ts';
import {payoutTemplate,settlementPlan,tradeCommandBytes} from './web/src/trade/model.ts';
import {signTrade} from './web/src/wallet/keys.ts';
import {NETWORK,COORDINATOR} from './web/src/protocol.ts';
const f=await tradeCryptoFixture(process.argv[1],process.argv[2]);
try{
 const {trade,data}=f;
 for(const field of ["paymentReadyAt","deadline","timingProof","payout","releaseConsent"])delete data[field];
 trade.state="matched";
 trade.maximum_sats="110000";
 trade.maximum_fiat_minor="11000";
 trade.maker_bond_sats="5500";
 data.locks[0].value+=500;
 trade.details=JSON.stringify(data);
 const leg=async(role,action)=>{
   const member=f[role+"Member"], actor=member.actor;
   const template=payoutTemplate(f.wallet,settlementPlan(trade,{outcome:"early_refund",actor,parsed:data}));
   const payout={signedArkTx:psbtString(template.arkTx),checkpointTxs:template.checkpoints.map(psbtString),pendingProof:psbtString(template.proof)};
   const command={actor,action,command_id:crypto.randomUUID(),trade_id:trade.id,expected_revision:trade.revision,
      network:NETWORK,coordinator:COORDINATOR,payload:JSON.stringify({previousState:"matched",generation:data.generation,locks:data.locks,payout})};
   return {payout,consent:{command,signature:signTrade(tradeCommandBytes(command),f[role],trade.id)}};
 };
 const seller=await leg("seller","cancel_early");
 data.earlyCancellation={consent:seller.consent,returns:{}};
 const buyer=await leg("buyer","return_cancelled");
 process.stdout.write(JSON.stringify({trade,seller,buyer,checkpoint:f.checkpointTapscript}));
} finally { f.close(); }`, maker, a.PublicKey)
			raw, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("return fixture: %v %s", err, raw)
			}
			var f struct {
				Trade         wire.Trade
				Seller, Buyer EarlyReturn
				Checkpoint    string
			}
			if err := json.Unmarshal(raw, &f); err != nil {
				t.Fatal(err)
			}
			d, err := ReadDetails(f.Trade)
			if err != nil {
				t.Fatal(err)
			}
			a.CheckpointScript = f.Checkpoint
			seller, buyer := f.Seller.Consent.Command.Actor, f.Buyer.Consent.Command.Actor
			if !FullySecuredMatch(f.Trade, d) || !CanCancelEarly(f.Trade, d, seller) {
				t.Fatal("paired match is not ready")
			}
			d.Outcome = "early_refund"
			d.EarlyCancellation = &EarlyCancellation{Consent: f.Seller.Consent, Returns: map[string]EarlyReturn{seller: f.Seller, buyer: f.Buyer}}
			f.Trade.State = "refunding"
			for _, actor := range []string{seller, buyer} {
				plan, err := EarlyReturnPlan(f.Trade, d, actor)
				if err != nil || len(plan.Locks) != 1 || plan.Released == nil || len(plan.Released.CheckpointTxs) != 1 {
					t.Fatalf("wrong independent return: %v", err)
				}
				if _, err := a.ReturnEarly(t.Context(), f.Trade, plan, *plan.Released); err != nil {
					t.Fatal(err)
				}
				outputs, err := PayoutOutputs(f.Trade, plan)
				if err != nil {
					t.Fatal(err)
				}
				if actor == seller {
					want := int64(100000)
					if maker == "seller" {
						want += 500
					}
					if len(outputs) != 3 || outputs[0].Value != 2500 || outputs[1].Value != want || outputs[2].Value != 2500 {
						t.Fatal("seller principal or partial-fill bond changed")
					}
					ObserveEarlyReturn(&f.Trade, &d, actor, "seller-return")
					if f.Trade.State != "refunding" {
						t.Fatal("seller observation closed the buyer's return")
					}
				} else {
					if len(outputs) != 1 || outputs[0].Value != plan.Locks[0].Value {
						t.Fatal("independent buyer refund was penalized")
					}
					ObserveEarlyReturn(&f.Trade, &d, actor, "buyer-return")
					if f.Trade.State != "refunded" {
						t.Fatal("both independent returns failed to close trade")
					}
				}
			}
		})
	}
}

func TestRecipientRecoveryLocatorsFollowRecipientsAndIndependentReturns(t *testing.T) {
	operation := strings.Repeat("c", 64)
	prep := &PayoutPreparation{Response: json.RawMessage(`{"arkTxid":"` + operation + `"}`)}
	for _, maker := range []wire.TradeMakerRole{"buyer", "seller"} {
		peer := strings.Repeat("b", 64)
		max := "100000"
		trade := wire.Trade{MakerRole: maker, Maker: strings.Repeat("a", 64), Taker: &peer, PrincipalSats: max, MaximumSats: &max}
		locks := []Lock{{Role: "maker_bond"}, {Role: "taker_bond"}}
		for i := range locks {
			locks[i].Value = LockValue(trade, TradeDetails{MakerBondPaired: true}, locks[i].Role)
		}
		for _, executor := range []string{"buyer", "seller"} {
			allocation := Allocation{{Role: "principal", Shares: Shares{BuyerBps: 4500, SellerBps: 5000, ArbiterBps: 500}}, {Role: "maker_bond", Shares: Shares{BuyerBps: 4500, SellerBps: 5000, ArbiterBps: 500}}, {Role: "taker_bond", Shares: Shares{BuyerBps: 4500, SellerBps: 5000, ArbiterBps: 500}}}
			d := TradeDetails{Generation: "generation", Outcome: "dispute", Executor: executor, MakerBondPaired: true, Locks: locks, Allocation: &allocation, Preparation: prep}
			recipient := "buyer"
			if executor == "buyer" {
				recipient = "seller"
			}
			actor := trade.Maker
			if recipient != string(maker) {
				actor = peer
			}
			got, err := RecipientRecovery(trade, d)
			if err != nil || !slices.Equal(got.Recipients[actor], []string{operation}) || len(got.Recipients) != 1 {
				t.Fatal("wrong ruling recovery recipient", err)
			}
			for i := range allocation {
				allocation[i].Shares = Shares{ArbiterBps: 10000}
			}
			got, err = RecipientRecovery(trade, d)
			if err != nil || len(got.Recipients) != 0 {
				t.Fatal("zero award created recovery work", err)
			}
			d.Outcome = "early_refund"
			cancelActor := trade.Maker
			if executor != string(maker) {
				cancelActor = peer
			}
			d.EarlyCancellation = &EarlyCancellation{Consent: wire.SignedTradeCommand{Command: wire.TradeCommand{Actor: cancelActor}}, Returns: map[string]EarlyReturn{trade.Maker: {Preparation: prep}, peer: {Preparation: prep}}}
			got, err = RecipientRecovery(trade, d)
			if err != nil || len(got.Recipients) != 1 || !slices.Equal(got.Recipients[actor], []string{operation}) {
				t.Fatal("independent return created an unrelated recipient obligation", err)
			}
		}
	}
}

func checkIntentProofBinding(t *testing.T, encoded string, pending bool, validate func(string) error) {
	t.Helper()
	reject := func(name string, change func(*psbt.Packet)) {
		t.Helper()
		p, err := ParsePSBT(encoded)
		if err != nil {
			t.Fatal(err)
		}
		change(p)
		altered, err := p.B64Encode()
		if err != nil {
			t.Fatal(err)
		}
		if validate(altered) == nil {
			t.Errorf("accepted proof with changed %s", name)
		}
	}
	reject("version", func(p *psbt.Packet) { p.UnsignedTx.Version++ })
	reject("locktime", func(p *psbt.Packet) { p.UnsignedTx.LockTime++ })
	if pending {
		reject("lookup amount", func(p *psbt.Packet) { p.UnsignedTx.TxOut[0].Value++ })
		reject("lookup script", func(p *psbt.Packet) { p.UnsignedTx.TxOut[0].PkScript = []byte{txscript.OP_TRUE} })
	}
	base, err := ParsePSBT(encoded)
	if err != nil {
		t.Fatal(err)
	}
	for i, in := range base.Inputs {
		input := fmt.Sprintf("input %d ", i)
		reject(input+"sequence", func(p *psbt.Packet) { p.UnsignedTx.TxIn[i].Sequence-- })
		reject(input+"amount", func(p *psbt.Packet) { p.Inputs[i].WitnessUtxo.Value++ })
		reject(input+"script", func(p *psbt.Packet) { p.Inputs[i].WitnessUtxo.PkScript[2] ^= 1 })
		reject(input+"leaf", func(p *psbt.Packet) { p.Inputs[i].TaprootLeafScript = nil })
		reject(input+"leaf version", func(p *psbt.Packet) { p.Inputs[i].TaprootLeafScript[0].LeafVersion += 2 })
		reject(input+"sighash", func(p *psbt.Packet) { p.Inputs[i].SighashType = txscript.SigHashNone })
		if len(in.TaprootScriptSpendSig) > 0 {
			reject(input+"signature flags", func(p *psbt.Packet) {
				p.Inputs[i].TaprootScriptSpendSig[0].SigHash = txscript.SigHashDefault
				if matchesIntentProof(p, len(p.Inputs)-1, len(p.Outputs)) {
					t.Errorf("template accepted a non-ALL signature on input %d", i)
				}
			})
		}
	}
}

func TestUnmatchedWithdrawalReturnsOnlyFullMakerBond(t *testing.T) {
	walletfixture.RequireNode(t)
	authority, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	for _, role := range []string{"buyer", "seller"} {
		t.Run(role, func(t *testing.T) {
			cmd := walletfixture.Command(t.Context(), `import {withdrawalCryptoFixture} from './web/test/trade-fixture.ts';const f=await withdrawalCryptoFixture(process.argv[1],process.argv[2]);try{process.stdout.write(JSON.stringify({trade:f.trade,payout:f.unsigned,checkpoint:f.checkpointTapscript}));}finally{f.close();}`, role, authority.PublicKey)
			raw, err := cmd.Output()
			if err != nil {
				t.Fatal("public SDK withdrawal fixture failed")
			}
			var f struct {
				Trade      wire.Trade
				Payout     Submission
				Checkpoint string
			}
			if json.Unmarshal(raw, &f) != nil {
				t.Fatal("invalid public SDK fixture")
			}
			d, _ := ReadDetails(f.Trade)
			authority.CheckpointScript = f.Checkpoint
			refunded, err := authority.Withdraw(context.Background(), f.Trade, d, f.Payout)
			if err != nil {
				t.Fatal(err)
			}
			packet, _ := ParsePSBT(refunded.SignedArkTx)
			if len(packet.UnsignedTx.TxOut) != 2 || packet.UnsignedTx.TxOut[0].Value != Bond(f.Trade, "maker_bond") {
				t.Fatal("withdrawal changed the full maker bond")
			}
			if err = VerifySignatures(packet, d.Operator, d.Maker.Key); err != nil {
				t.Fatal(err)
			}
			if err = VerifySignatures(packet, d.Operator); err == nil {
				t.Fatal("arbiter supplied the maker's spending authority")
			}
			// No signatures yet, so template validation must catch each change.
			checkIntentProofBinding(t, f.Payout.PendingProof, true, func(proof string) error {
				candidate := f.Payout
				candidate.PendingProof = proof
				return ValidatePayout(f.Trade, d, candidate, f.Checkpoint)
			})
			altered := f.Payout
			packet, _ = ParsePSBT(altered.SignedArkTx)
			packet.UnsignedTx.TxOut[0].Value--
			altered.SignedArkTx, _ = packet.B64Encode()
			if _, err = authority.Withdraw(context.Background(), f.Trade, d, altered); err == nil {
				t.Fatal("withdrawal fee accepted")
			}
			for _, part := range []string{"checkpoint", "withdrawal"} {
				for _, change := range []string{"version", "locktime", "sequence"} {
					candidate := f.Payout
					tx, _ := ParsePSBT(candidate.SignedArkTx)
					cp, _ := ParsePSBT(candidate.CheckpointTxs[0])
					target := tx.UnsignedTx
					if part == "checkpoint" {
						target = cp.UnsignedTx
					}
					switch change {
					case "version":
						target.Version--
					case "locktime":
						target.LockTime++
					case "sequence":
						target.TxIn[0].Sequence = 10
					}
					// Preserve the exact amount and the link to the modified checkpoint.
					tx.UnsignedTx.TxIn[0].PreviousOutPoint.Hash = cp.UnsignedTx.TxHash()
					checkpoint, _ := cp.B64Encode()
					candidate.CheckpointTxs = []string{checkpoint}
					candidate.SignedArkTx, _ = tx.B64Encode()
					if err := ValidatePayout(f.Trade, d, candidate, f.Checkpoint); err == nil {
						t.Errorf("accepted altered %s %s", part, change)
					}
				}
			}
			changed := d
			changed.Locks = append([]Lock{}, d.Locks...)
			changed.Locks[0].Role = "principal"
			if _, err = authority.Withdraw(context.Background(), f.Trade, changed, f.Payout); err == nil {
				t.Fatal("principal refund accepted")
			}
			f.Trade.State = "matched"
			if _, err = authority.Withdraw(context.Background(), f.Trade, d, f.Payout); err == nil {
				t.Fatal("matched listing withdrawal accepted")
			}
		})
	}
}

func TestPrePairingRefundUsesBothObservedLocksAndBothConsents(t *testing.T) {
	walletfixture.RequireNode(t)
	authority, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	for _, role := range []string{"buyer", "seller"} {
		t.Run(role, func(t *testing.T) {
			cmd := walletfixture.Command(t.Context(), `import {refundCryptoFixture} from './web/test/trade-fixture.ts';const f=await refundCryptoFixture(process.argv[1],process.argv[2],["maker_bond","taker_bond"]);try{process.stdout.write(JSON.stringify({trade:f.trade,payout:f.early,checkpoint:f.checkpointTapscript}));}finally{f.close();}`, role, authority.PublicKey)
			raw, err := cmd.Output()
			if err != nil {
				t.Fatal("SDK pre-pairing refund fixture failed")
			}
			var f struct {
				Trade      wire.Trade
				Payout     Submission
				Checkpoint string
			}
			if json.Unmarshal(raw, &f) != nil {
				t.Fatal("invalid refund fixture")
			}
			d, _ := ReadDetails(f.Trade)
			authority.CheckpointScript = f.Checkpoint
			out, err := PayoutOutputs(f.Trade, d)
			if err != nil {
				t.Fatal(err)
			}
			var total int64
			for _, lock := range d.Locks {
				total += lock.Value
			}
			for _, value := range out {
				total -= value.Value
			}
			if total != 0 {
				t.Fatal("refund invented fees or absent deposits")
			}
			released, err := authority.Release(context.Background(), f.Trade, d, f.Payout)
			if err != nil {
				t.Fatal(err)
			}
			if err = ValidatePayout(f.Trade, d, released, f.Checkpoint, Person(f.Trade, d, "buyer").Key); err != nil {
				t.Fatal(err)
			}
			d.RefundConsent = nil
			if _, err = authority.Release(context.Background(), f.Trade, d, f.Payout); err == nil {
				t.Fatal("unilateral pre-pairing refund accepted")
			}
			d, _ = ReadDetails(f.Trade)
			d.Locks[0].Value--
			if _, err = PayoutOutputs(f.Trade, d); err == nil {
				t.Fatal("changed locked amount accepted")
			}
		})
	}
}

func TestSDKPairedDisputeNeedsOnlyOneParticipantAndArbiter(t *testing.T) {
	walletfixture.RequireNode(t)
	for _, maker := range []string{"buyer", "seller"} {
		for _, winner := range []string{"buyer", "seller"} {
			t.Run(maker+"/"+winner, func(t *testing.T) {
				cmd := walletfixture.Command(t.Context(), `import {disputeCryptoFixture} from './web/test/trade-fixture.ts';import {signPayout} from './web/src/wallet/trade.ts';const f=await disputeCryptoFixture(process.argv[1],process.argv[2]);try{const winner=process.argv[2],loser=winner==='buyer'?'seller':'buyer';delete f.data.rulingConsents[f[loser+'Member'].actor];f.trade.details=JSON.stringify(f.data);const payout=await signPayout(f.wallet,f[winner],f[winner+'Member'],f.trade,f.approved);process.stdout.write(JSON.stringify({trade:f.trade,payout,arbiterOnly:f.approved,checkpoint:f.checkpointTapscript}));}finally{f.close();}`, maker, winner)
				raw, e := cmd.Output()
				if e != nil {
					t.Fatal("paired SDK fixture failed")
				}
				var f struct {
					Trade               wire.Trade
					Payout, ArbiterOnly Submission
					Checkpoint          string
				}
				if json.Unmarshal(raw, &f) != nil {
					t.Fatal("paired fixture decode")
				}
				d, _ := ReadDetails(f.Trade)
				if e := RulingApproved(f.Trade, d, f.Payout); e != nil {
					t.Fatal(e)
				}
				if e := ValidatePayout(f.Trade, d, f.Payout, f.Checkpoint, d.Arbiter, Person(f.Trade, d, winner).Key); e != nil {
					t.Fatal(e)
				}
				if e := ValidatePayout(f.Trade, d, f.ArbiterOnly, f.Checkpoint, Person(f.Trade, d, winner).Key); e == nil {
					t.Fatal("arbiter alone can spend")
				}
				if len(d.RulingConsents) != 1 {
					t.Fatal("absent participant unexpectedly consented")
				}
				branch := false
				for _, tx := range InspectTrade(f.Trade).Transactions {
					if tx.Stage == "Ruling signed · "+winner+" branch" && tx.Decoded && tx.SignatureFields > 0 {
						branch = true
					}
				}
				if !branch {
					t.Fatal("inspection lost the signed role-specific bundle")
				}

				if d.Executor != winner {
					t.Fatal("ruling did not name the winning executor")
				}
				d.Executor = "seller"
				if winner == "seller" {
					d.Executor = "buyer"
				}
				if RulingApproved(f.Trade, d, f.Payout) == nil {
					t.Fatal("changed executor accepted")
				}
			})
		}
	}
}

func TestRenewalQueueAdmission(t *testing.T) {
	const now = int64(1800000000)
	const expiry = now + (6+102)*3600
	q := &RenewalQueue{ExpiresAt: now + queueMargin}
	if q.Expiring(now) || !q.Covers(now, now) || !q.Expiring(now+1) || q.Covers(now+1, now) {
		t.Fatal("renewal queue margin does not align with admission")
	}
	for _, tc := range []struct {
		until, coin int64
		want        bool
	}{
		{now + 86400, expiry, false},
		{expiry, expiry, false},
		{expiry + 48*3600, expiry, true},
		{now + 45*86400, expiry, true},
		{now + 46*86400, expiry, false},
		{now + 30, now - 1, false},
		{now + 48*3600, now - 1, true},
	} {
		if got := (&RenewalQueue{ExpiresAt: tc.until}).Covers(now, tc.coin); got != tc.want {
			t.Fatalf("queue until %d, escrow until %d: got %v", tc.until, tc.coin, got)
		}
	}
}

func TestSponsoredDisputeRefreshBindsTheWalletInput(t *testing.T) {
	walletfixture.RequireNode(t)
	authority, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	cmd := walletfixture.Command(t.Context(), `
import {DefaultVtxo, SingleKey} from '@arkade-os/sdk';
import {CHAIN} from './web/src/deployment.ts';
import {tradeCryptoFixture} from './web/test/trade-fixture.ts';
import {signDisputeRefresh} from './web/src/wallet/trade.ts';
const fixture = await tradeCryptoFixture("buyer",process.argv[1]);
try {
  const signer = SingleKey.fromRandomBytes();
  const contract = new DefaultVtxo.Script({pubKey: await signer.xOnlyPublicKey(), serverPubKey: await fixture.operator.xOnlyPublicKey(), csvTimelock:{type:'seconds',value:BigInt(CHAIN.exitDelay)}});
  const coin = {txid:'db'.repeat(32),vout:1,value:5000,tapTree:contract.encode(),proofTapLeafScript:contract.forfeit(),forfeitTapLeafScript:contract.forfeit(),status:{confirmed:true},createdAt:new Date()};
  const sponsor = {coin,signer,script:Buffer.from(contract.pkScript).toString('hex'),feeSats:17};
  const refresh = await signDisputeRefresh(fixture.buyer,fixture.buyerMember,fixture.trade,sponsor);
  const other = SingleKey.fromRandomBytes();
  const otherScript = new DefaultVtxo.Script({...contract.options,pubKey:await other.xOnlyPublicKey()}).pkScript;
  let redirectedRejected = false;
  try {
    await signDisputeRefresh(fixture.buyer,fixture.buyerMember,fixture.trade,{...sponsor,script:Buffer.from(otherScript).toString('hex')});
  } catch { redirectedRejected = true; }
  process.stdout.write(JSON.stringify({trade:fixture.trade,actor:fixture.buyerMember.actor,refresh,redirectedRejected}));
} finally {fixture.close();}
`, authority.PublicKey)
	raw, err := cmd.Output()
	if err != nil {
		t.Fatalf("sponsored SDK fixture failed: %v", err)
	}
	var fixture struct {
		Trade              wire.Trade
		Actor              string
		Refresh            DisputeRefresh
		RedirectedRejected bool
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	d, err := ReadDetails(fixture.Trade)
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateSponsoredDisputeRefresh(fixture.Trade, d, d.Locks, fixture.Actor, fixture.Refresh); err != nil {
		t.Fatal(err)
	}
	checkIntentProofBinding(t, fixture.Refresh.Proof, false, func(proof string) error {
		candidate := fixture.Refresh
		candidate.Proof = proof
		return ValidateSponsoredDisputeRefresh(fixture.Trade, d, d.Locks, fixture.Actor, candidate)
	})
	for i, encoded := range fixture.Refresh.Forfeits {
		forfeit, err := ParsePSBT(encoded)
		if err != nil {
			t.Fatal(err)
		}
		forfeit.Inputs[0].TaprootLeafScript[0].LeafVersion += 2
		candidate := fixture.Refresh
		candidate.Forfeits = slices.Clone(candidate.Forfeits)
		candidate.Forfeits[i], err = forfeit.B64Encode()
		if err != nil {
			t.Fatal(err)
		}
		if ValidateSponsoredDisputeRefresh(fixture.Trade, d, d.Locks, fixture.Actor, candidate) == nil {
			t.Errorf("accepted forfeit %d with altered leaf version", i)
		}
	}
	if key, err := authority.DisputeBatchSigner(t.Context(), fixture.Trade, d, d.Locks, fixture.Actor, fixture.Refresh); err == nil {
		key.Zero()
		t.Fatal("resumed a participant-only authorization as a co-signed batch")
	}
	cosigned, key, err := authority.SignDisputeRefresh(t.Context(), fixture.Trade, d, d.Locks, fixture.Actor, fixture.Refresh)
	if err != nil {
		t.Fatal(err)
	}
	defer key.Zero()
	proofs, err := authority.SignRenewalQueue(t.Context(), fixture.Trade, d, fixture.Actor, cosigned, nil)
	if err != nil {
		t.Fatal(err)
	}
	for typ, op := range map[string]QueueProof{"get-intent": proofs.Inspect, "delete": proofs.Cancel} {
		q, err := ParsePSBT(op.Proof)
		if err != nil || op.Message != fmt.Sprintf(`{"type":"%s","expire_at":%d}`, typ, cosigned.Queue.ExpiresAt) ||
			len(q.Inputs) != EscrowLockCount+1 || len(q.Outputs) != 1 || q.UnsignedTx.TxOut[0].Value != 0 ||
			string(q.UnsignedTx.TxOut[0].PkScript) != string([]byte{txscript.OP_RETURN}) {
			t.Fatalf("invalid non-spending %s proof: %v", typ, err)
		}
		for i, l := range d.Locks {
			op := q.UnsignedTx.TxIn[i+1].PreviousOutPoint
			if op.Hash.String() != l.Txid || op.Index != l.Vout || len(q.Inputs[i+1].TaprootScriptSpendSig) != 2 {
				t.Fatal("queue proof covers the wrong coins or signers")
			}
		}
	}
	for _, mutate := range []func(*RenewalQueue){
		func(q *RenewalQueue) { q.ExpiresAt++ },
		func(q *RenewalQueue) { q.Cancel = q.Inspect },
		func(q *RenewalQueue) { q.Inspect = q.Cancel },
		func(q *RenewalQueue) { q.Cancel = q.Cancel[:252] },
	} {
		changed := fixture.Refresh
		queue := *changed.Queue
		mutate(&queue)
		changed.Queue = &queue
		if ValidateSponsoredDisputeRefresh(fixture.Trade, d, d.Locks, fixture.Actor, changed) == nil {
			t.Fatal("accepted a modified queue authorization")
		}
	}
	if len(cosigned.Forfeits) != EscrowLockCount+1 || cosigned.Forfeits[EscrowLockCount] != fixture.Refresh.Forfeits[EscrowLockCount] {
		t.Fatal("coordinator changed the signed sponsor forfeit")
	}
	if ValidateDisputeRefresh(fixture.Trade, d, d.Locks, fixture.Actor, fixture.Refresh) == nil {
		t.Fatal("free authorization accepted a sponsor")
	}
	changedFee := fixture.Refresh
	changedFee.FeeSats++
	missingSponsor := fixture.Refresh
	missingSponsor.Forfeits = append([]string(nil), missingSponsor.Forfeits...)
	missingSponsor.Forfeits[EscrowLockCount] = missingSponsor.Forfeits[0]
	if !fixture.RedirectedRejected {
		t.Fatal("wallet signed a redirected sponsor output")
	}
	for _, refresh := range []DisputeRefresh{changedFee, missingSponsor} {
		if ValidateSponsoredDisputeRefresh(fixture.Trade, d, d.Locks, fixture.Actor, refresh) == nil {
			t.Fatal("invalid sponsorship accepted")
		}
	}
}
