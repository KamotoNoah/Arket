package market

import (
	"arket/server/internal/wire"
	"context"
	"encoding/base64"
	"fmt"

	"encoding/json"
	"os/exec"
	"slices"
	"strings"
	"testing"
)

// Set the browser build constants before importing the SDK fixture. Fixtures
// use synthetic outpoints and fresh keys even when the Go tests target mainnet.
func marketSDKFixture(script string, args ...string) *exec.Cmd {
	release := fmt.Sprintf(`globalThis.__ARKET_WEB_RELEASE__={network:%q,coordinator:%q}`, Network, Coordinator)
	preload := "data:text/javascript;base64," + base64.StdEncoding.EncodeToString([]byte(release))
	cmd := exec.Command("node", append([]string{"--import", "tsx", "--import", preload, "--input-type=module", "-e", script}, args...)...)
	cmd.Dir = "../../.."
	return cmd
}

func TestSDKMakerBondCompletionPreservesBothRolesAndExactPayout(t *testing.T) {
	authority, e := NewAuthority("")
	if e != nil {
		t.Fatal(e)
	}
	for _, role := range []string{"buyer", "seller"} {
		t.Run(role, func(t *testing.T) {
			// Cross-language fixture uses the pinned browser SDK. Output contains public
			// transaction/signature bytes only; all generated private keys stay in RAM.
			cmd := marketSDKFixture(`import {tradeCryptoFixture} from './web/test/trade-fixture.ts';import {escrowSigner} from './web/src/wallet/trade.ts';import {psbtString} from './web/src/wallet/psbt.ts';const f=await tradeCryptoFixture(process.argv[1],process.argv[2]);const {raw,signer}=escrowSigner(f.buyer,f.buyerMember);try{const wrong=f.template.arkTx.clone();wrong.updateOutput(0,{script:wrong.getOutput(1).script});const wrongRecipient={...f.early,signedArkTx:psbtString(await signer.sign(wrong))};process.stdout.write(JSON.stringify({trade:f.trade,payout:f.early,wrongRecipient,checkpoint:f.checkpointTapscript}));}finally{raw.fill(0);f.close();}`, role, authority.PublicKey)
			raw, e := cmd.Output()
			if e != nil {
				t.Fatal("public SDK fixture failed")
			}
			var fixture struct {
				Trade                  wire.Trade
				Payout, WrongRecipient Submission
				Checkpoint             string
			}
			if json.Unmarshal(raw, &fixture) != nil {
				t.Fatal("invalid public SDK fixture")
			}
			d, e := ReadDetails(fixture.Trade)
			if e != nil {
				t.Fatal(e)
			}
			authority.CheckpointScript = fixture.Checkpoint
			if e = ValidatePayout(fixture.Trade, d, fixture.Payout, fixture.Checkpoint, Person(fixture.Trade, d, "buyer").Key); e != nil {
				t.Fatal(e)
			}
			wrong, err := ParsePSBT(fixture.WrongRecipient.SignedArkTx)
			if err != nil {
				t.Fatal(err)
			}
			if err = VerifySignatures(wrong, d.Operator, Person(fixture.Trade, d, "seller").Key); err != nil {
				t.Fatalf("wrong-recipient spend must have a valid buyer signature: %v", err)
			}
			if err = ValidatePayout(fixture.Trade, d, fixture.WrongRecipient, fixture.Checkpoint, Person(fixture.Trade, d, "buyer").Key); err == nil || err.Error() != "payout allocation differs" {
				t.Fatalf("expected refusal of same-total wrong recipient, got %v", err)
			}
			if e = ValidatePayout(fixture.Trade, d, fixture.Payout, fixture.Checkpoint+"00", Person(fixture.Trade, d, "buyer").Key); e == nil {
				t.Fatal("different checkpoint policy accepted")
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
	authority, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	for _, role := range []string{"buyer", "seller"} {
		t.Run(role, func(t *testing.T) {
			cmd := marketSDKFixture(`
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
 const previous={...d,outcome:undefined,taker:undefined}, listing={...trade,state:'listed',taker:undefined,details:JSON.stringify(previous)};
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
		})
	}
}

func TestFinalCheckpointsMatchByIdentityAndRetainEverySignature(t *testing.T) {
	cmd := marketSDKFixture(`import {tradeCryptoFixture} from './web/test/trade-fixture.ts';import {signPayout} from './web/src/wallet/trade.ts';import {psbtString} from './web/src/wallet/psbt.ts';import {financialPSBT} from './web/src/wallet/psbt.ts';const f=await tradeCryptoFixture();try{const s=await signPayout(f.wallet,f.seller,f.sellerMember,f.trade,f.early);const signed=await Promise.all(s.checkpointTxs.map(async cp=>psbtString(await f.operator.sign(await f.arbiter.sign(financialPSBT(cp))))));process.stdout.write(JSON.stringify({expected:f.early.checkpointTxs,signed:[signed[2],signed[0],signed[1]]}));}finally{f.close();}`)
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
	if VerifyFinalCheckpoints(fixture.Signed[:2], fixture.Expected) == nil {
		t.Fatal("missing checkpoint accepted")
	}
	duplicate := []string{fixture.Signed[0], fixture.Signed[0], fixture.Signed[1]}
	if VerifyFinalCheckpoints(duplicate, fixture.Expected) == nil {
		t.Fatal("duplicate checkpoint accepted")
	}
	if VerifyFinalCheckpoints(append(append([]string{}, fixture.Signed...), fixture.Signed[0]), fixture.Expected) == nil {
		t.Fatal("unexpected extra checkpoint accepted")
	}
	if VerifyFinalCheckpoints(fixture.Signed, []string{fixture.Expected[0], fixture.Expected[0], fixture.Expected[2]}) == nil {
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

func TestPairedSellerDefaultExactBuyerReturn(t *testing.T) {
	authority, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	cmd := marketSDKFixture(`
		import {tradeCryptoFixture} from './web/test/trade-fixture.ts';
		import {signPayout} from './web/src/wallet/trade.ts';
		import {settlementPlan,tradeCommandBytes} from './web/src/trade/model.ts';
		import {signTrade} from './web/src/wallet/keys.ts';
		import {NETWORK,COORDINATOR} from './web/src/protocol.ts';
		const f=await tradeCryptoFixture("seller",process.argv[1]);
		try {
		  const {trade,data,buyer,buyerMember}=f;
		  data.locks=data.locks.filter(lock=>lock.role!=="principal");
		  data.locks.find(lock=>lock.role==="maker_bond").value=5500;
		  trade.maker_bond_sats="5500";
		  trade.maximum_sats="110000";
		  trade.maximum_fiat_minor="11000";
		  for(const field of ["paymentReadyAt","deadline","timingProof","payout","releaseConsent"])delete data[field];
		  data.directFunding={bitcoinTakes:false,fundingWindow:3600};
		  data.fundingDeadline=data.matchedAt+3600;
		  data.takerConsent={};
		  trade.state="matched";
		  trade.details=JSON.stringify(data);
		  const plan=settlementPlan(trade,{outcome:"early_refund",actor:buyerMember.actor,parsed:{...data,sellerDefault:true}});
		  const payout=await signPayout(f.wallet,buyer,buyerMember,plan);
		  const command={actor:buyerMember.actor,action:"cancel_early",command_id:crypto.randomUUID(),
		    trade_id:trade.id,expected_revision:trade.revision,network:NETWORK,coordinator:COORDINATOR,
		    payload:JSON.stringify({sellerDefault:true,previousState:"matched",generation:data.generation,locks:data.locks,payout})};
		  const consent={command,signature:signTrade(tradeCommandBytes(command),buyer,trade.id)};
		  process.stdout.write(JSON.stringify({trade,payout,consent,checkpoint:f.checkpointTapscript}));
		}finally{f.close();}`, authority.PublicKey)
	raw, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("construct exact closure with pinned SDK: %v %s", err, raw)
	}
	var f struct {
		Trade      wire.Trade
		Payout     Submission
		Consent    wire.SignedTradeCommand
		Checkpoint string
	}
	if err = json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	d, err := ReadDetails(f.Trade)
	if err != nil {
		t.Fatal(err)
	}
	buyer := f.Consent.Command.Actor
	proof, err := authority.SignMatch(t.Context(), f.Trade.Id, d)
	if err != nil {
		t.Fatal(err)
	}
	d.MatchProof = &proof
	if !CanCloseSellerDefault(f.Trade, d, buyer, d.FundingDeadline) ||
		CanCloseSellerDefault(f.Trade, d, buyer, d.FundingDeadline-1) ||
		CanCloseSellerDefault(f.Trade, d, f.Trade.Maker, d.FundingDeadline) {
		t.Fatal("incorrect closure clock or authority")
	}
	pending := d
	pending.Funding = map[string]Funding{f.Trade.Maker: {AdmittedAt: d.FundingDeadline - 1}}
	if CanCloseSellerDefault(f.Trade, pending, buyer, d.FundingDeadline+1) {
		t.Fatal("timely unresolved principal must prevent closure")
	}
	pending = d
	pending.MakerBondPaired = false
	if CanCloseSellerDefault(f.Trade, pending, buyer, d.FundingDeadline) {
		t.Fatal("original bond cannot be returned using the paired authority")
	}
	f.Trade.State = "refunding"
	d.Outcome = "early_refund"
	d.EarlyCancellation = &EarlyCancellation{SellerDefault: true, Consent: f.Consent,
		Returns: map[string]EarlyReturn{buyer: {Consent: f.Consent, Payout: f.Payout}}}
	plan, err := EarlyReturnPlan(f.Trade, d, buyer)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = EarlyReturnPlan(f.Trade, d, f.Trade.Maker); err == nil {
		t.Fatal("the seller has no independent return for this allocation")
	}
	authority.CheckpointScript = f.Checkpoint
	approved, err := authority.ReturnEarly(t.Context(), f.Trade, plan, f.Payout)
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidatePayout(f.Trade, plan, approved, f.Checkpoint, Person(f.Trade, d, "buyer").Key, d.Arbiter); err != nil {
		t.Fatal(err)
	}
	out, err := PayoutOutputs(f.Trade, plan)
	if err != nil || len(out) != 3 || out[0].Value != 7500 || out[1].Value != 500 || out[2].Value != 2500 {
		t.Fatalf("incorrect buyer return or odd-sat allocation: %v %v", out, err)
	}
}

func TestRecipientRecoveryLocatorsFollowRecipientsAndIndependentReturns(t *testing.T) {
	operation := strings.Repeat("c", 64)
	prep := &PayoutPreparation{Response: json.RawMessage(`{"arkTxid":"` + operation + `"}`)}
	for _, maker := range []wire.TradeMakerRole{"buyer", "seller"} {
		peer := strings.Repeat("b", 64)
		trade := wire.Trade{MakerRole: maker, Maker: strings.Repeat("a", 64), Taker: &peer}
		locks := []Lock{{Role: "principal", Value: 100000}, {Role: "maker_bond", Value: 5000}, {Role: "taker_bond", Value: 5000}}
		for _, executor := range []string{"buyer", "seller"} {
			allocation := Allocation{{Role: "principal", Shares: Shares{BuyerBps: 4500, SellerBps: 5000, ArbiterBps: 500}}, {Role: "maker_bond", Shares: Shares{BuyerBps: 4500, SellerBps: 5000, ArbiterBps: 500}}, {Role: "taker_bond", Shares: Shares{BuyerBps: 4500, SellerBps: 5000, ArbiterBps: 500}}}
			d := TradeDetails{Generation: "generation", Outcome: "dispute", Executor: executor, Locks: locks, Allocation: &allocation, Preparation: prep}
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

func TestUnmatchedWithdrawalReturnsOnlyFullMakerBond(t *testing.T) {
	authority, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	for _, role := range []string{"buyer", "seller"} {
		t.Run(role, func(t *testing.T) {
			cmd := marketSDKFixture(`import {withdrawalCryptoFixture} from './web/test/trade-fixture.ts';const f=await withdrawalCryptoFixture(process.argv[1],process.argv[2]);try{process.stdout.write(JSON.stringify({trade:f.trade,payout:f.unsigned,checkpoint:f.checkpointTapscript}));}finally{f.close();}`, role, authority.PublicKey)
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
			altered := f.Payout
			packet, _ = ParsePSBT(altered.SignedArkTx)
			packet.UnsignedTx.TxOut[0].Value--
			altered.SignedArkTx, _ = packet.B64Encode()
			if _, err = authority.Withdraw(context.Background(), f.Trade, d, altered); err == nil {
				t.Fatal("withdrawal fee accepted")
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

func TestPartialRefundUsesExactObservedSubsetAndBothConsents(t *testing.T) {
	authority, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range []struct {
		role  string
		locks string
	}{
		{"buyer", `["maker_bond"]`}, {"seller", `["maker_bond"]`},
		{"seller", `["maker_bond","taker_bond"]`}, {"seller", `["maker_bond","principal"]`},
	} {
		t.Run(item.role+"/"+item.locks, func(t *testing.T) {
			cmd := marketSDKFixture(`import {refundCryptoFixture} from './web/test/trade-fixture.ts';const f=await refundCryptoFixture(process.argv[1],process.argv[2],JSON.parse(process.argv[3]));try{process.stdout.write(JSON.stringify({trade:f.trade,payout:f.early,checkpoint:f.checkpointTapscript}));}finally{f.close();}`, item.role, authority.PublicKey, item.locks)
			raw, err := cmd.Output()
			if err != nil {
				t.Fatal("SDK partial refund fixture failed")
			}
			var f struct {
				Trade      wire.Trade
				Payout     Submission
				Checkpoint string
			}
			if json.Unmarshal(raw, &f) != nil {
				t.Fatal("invalid partial fixture")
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
				t.Fatal("unilateral partial refund accepted")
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
	for _, maker := range []string{"buyer", "seller"} {
		for _, winner := range []string{"buyer", "seller"} {
			t.Run(maker+"/"+winner, func(t *testing.T) {
				cmd := marketSDKFixture(`import {disputeCryptoFixture} from './web/test/trade-fixture.ts';import {signPayout} from './web/src/wallet/trade.ts';const f=await disputeCryptoFixture(process.argv[1],process.argv[2]);try{const winner=process.argv[2],loser=winner==='buyer'?'seller':'buyer';delete f.data.rulingConsents[f[loser+'Member'].actor];f.trade.details=JSON.stringify(f.data);const payout=await signPayout(f.wallet,f[winner],f[winner+'Member'],f.trade,f.approved);process.stdout.write(JSON.stringify({trade:f.trade,payout,arbiterOnly:f.approved,checkpoint:f.checkpointTapscript}));}finally{f.close();}`, maker, winner)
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

				d.Executor = PayoutPeer(d)
				if RulingApproved(f.Trade, d, f.Payout) == nil {
					t.Fatal("changed executor accepted")
				}
			})
		}
	}
}

func TestSponsoredDisputeRefreshBindsTheWalletInput(t *testing.T) {
	authority, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	cmd := marketSDKFixture(`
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
	if key, err := authority.DisputeBatchSigner(t.Context(), fixture.Trade, d, d.Locks, fixture.Actor, fixture.Refresh); err == nil {
		key.Zero()
		t.Fatal("resumed a participant-only authorization as a co-signed batch")
	}
	cosigned, key, err := authority.SignDisputeRefresh(t.Context(), fixture.Trade, d, d.Locks, fixture.Actor, fixture.Refresh)
	if err != nil {
		t.Fatal(err)
	}
	defer key.Zero()
	if cosigned.Forfeits[3] != fixture.Refresh.Forfeits[3] {
		t.Fatal("coordinator changed the signed sponsor forfeit")
	}
	if ValidateDisputeRefresh(fixture.Trade, d, d.Locks, fixture.Actor, fixture.Refresh) == nil {
		t.Fatal("free authorization accepted a sponsor")
	}
	changedFee := fixture.Refresh
	changedFee.FeeSats++
	missingSponsor := fixture.Refresh
	missingSponsor.Forfeits = append([]string(nil), missingSponsor.Forfeits...)
	missingSponsor.Forfeits[3] = missingSponsor.Forfeits[0]
	if !fixture.RedirectedRejected {
		t.Fatal("wallet signed a redirected sponsor output")
	}
	for _, refresh := range []DisputeRefresh{changedFee, missingSponsor} {
		if ValidateSponsoredDisputeRefresh(fixture.Trade, d, d.Locks, fixture.Actor, refresh) == nil {
			t.Fatal("invalid sponsorship accepted")
		}
	}
}
