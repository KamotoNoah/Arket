package market

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"slices"
	"testing"
	"time"

	"arket/server/internal/wire"
	"arket/server/test/walletfixture"
	"github.com/btcsuite/btcd/btcutil/psbt"
)

func TestJointFunding(t *testing.T) {
	walletfixture.RequireNode(t)
	t.Run("buyer maker", func(t *testing.T) { testPublicationPairing(t, true, false) })
	t.Run("seller maker", func(t *testing.T) { testPublicationPairing(t, true, true) })
}

type jointFixture struct {
	Lock                     Lock
	Request, Payout, Penalty Submission
	Joint                    wire.JointContribution
	Refresh                  DisputeRefresh
	BuyerPayout              Submission
	SplitReturn              Submission
}

// Use the browser SDK to construct and sign the candidate independently of
// the coordinator. This exercises both PSBT encodings, including multi-key
// wallet inputs, the shared escrow tree and an exact seller change output.
func testJointTake(t *testing.T, a *Authority, trade wire.Trade, d TradeDetails, g OfflineGrant, p TradePayload, maker, taker ed25519.PrivateKey) {
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	ctx := t.Context()
	trade.Revision, trade.State = "4", "listed"
	d.Locks = d.Locks[:1]
	d.MatchProof, d.MatchedAt, d.FundingDeadline = nil, 0, 0
	d.Rate, d.PublicDuration = *d.AcceptedRate, 86400
	p.PublicDuration = d.PublicDuration
	PutDetails(&trade, d)
	data, err := json.Marshal(trade)
	check(err)
	cmd := walletfixture.Command(ctx, `
import {ArkAddress,CSVMultisigTapscript,DefaultVtxo,SingleKey} from "@arkade-os/sdk";
import {binding,details,disputeRefreshTemplate,fundingTarget,jointMakerBond,jointRefundTemplate,pairedPenaltyTemplate,payoutTemplate,settlementPlan,takeReturnTemplate} from "./web/src/trade/model.ts";
import {signRenewalQueue} from "./web/src/trade/renewal-queue.ts";
import {hex,unhex} from "./web/src/protocol.ts";
import {escrowContract} from "./web/src/wallet/contracts.ts";
import {jointFunding,pairingTree} from "./web/src/wallet/offline-pairing-contract.ts";
import {psbtString} from "./web/src/wallet/psbt.ts";
const trade=JSON.parse(process.argv[1]),d=details(trade),maker=binding(trade,"maker_bond",d);
const wallet={serverUnrollScript:CSVMultisigTapscript.decode(unhex(process.argv[2]))};
const sale=trade.maker_role==="seller",start=sale?2:1;
const target=fundingTarget(trade,trade.taker,d),escrow=escrowContract(target.binding);
async function candidate(change){
const signers=Array.from({length:change?2:1},()=>SingleKey.fromRandomBytes());
const inputs=await Promise.all(signers.map(async(signer,i)=>{
 const tree=new DefaultVtxo.Script({pubKey:await signer.xOnlyPublicKey(),serverPubKey:unhex(d.operator),csvTimelock:{type:"seconds",value:BigInt(d.delay)}});
 const value=!change?target.value:i?target.value-1000+change:1000;
 return {txid:"dc".repeat(32),vout:i,value,tapTree:tree.encode(),tapLeafScript:tree.forfeit()};
}));
const deposit=pairingTree(d.maker.payoutKey,d.arbiter,d.operator,d.delay,true,sale);
const {arkTx,checkpoints}=jointFunding(wallet,maker.pairing,deposit,escrowContract(maker),escrow,d.locks[0].txid,
 d.taker.key,sale?d.salePermit:d.buyerPermit,inputs,target.value,ArkAddress.decode(d.taker.address).pkScript,change,sale?trade.principal_sats:"0");
let tx=arkTx;const cps=checkpoints.slice(0,start).map(cp=>psbtString(cp));
for(const [i,signer] of signers.entries()){
 tx=await signer.sign(tx,[i+start]);
 cps.push(psbtString(await signer.sign(checkpoints[i+start])));
}
const taker=SingleKey.fromPrivateKey(new Uint8Array(32).fill(5));
const sign=async({arkTx,checkpoints,proof},key=taker)=>({signedArkTx:psbtString(await key.sign(arkTx)),
 checkpointTxs:await Promise.all(checkpoints.map(async cp=>psbtString(await key.sign(cp)))),pendingProof:psbtString(await key.sign(proof))});
const lock={role:"taker_bond",txid:tx.id,vout:1,value:target.value,script:hex(escrow.pkScript)};
const bond=jointMakerBond(trade,lock);
const paired={...d,makerBondPaired:true,locks:[bond,lock]};
const {proof,message,forfeits}=disputeRefreshTemplate(trade,trade.taker,paired);
Date.now=()=>Date.parse(d.rate.as_of);
const refresh={message,proof:psbtString(await taker.sign(proof)),
 forfeits:await Promise.all(forfeits.map(async f=>psbtString(await taker.sign(f)))),
 queue:await signRenewalQueue(proof,taker)};
const buyer=sale?taker:SingleKey.fromPrivateKey(new Uint8Array(32).fill(1));
const buyerPayout=await sign(payoutTemplate(wallet,settlementPlan(trade,{parsed:paired})),buyer);
return {lock,refresh,buyerPayout,request:{signedArkTx:psbtString(tx),checkpointTxs:cps},
 joint:{checkpoints:checkpoints.slice(start).map(tx=>tx.id),change,refund:await sign(jointRefundTemplate(wallet,trade,[lock]))},
 payout:await sign(takeReturnTemplate(wallet,trade,trade.taker,[lock])),
 splitReturn:await sign(takeReturnTemplate(wallet,trade,trade.taker,[{...lock,vout:0}])),
 penalty:sale?undefined:await sign(pairedPenaltyTemplate(wallet,trade,d,bond).template)};
}
process.stdout.write(JSON.stringify({exact:await candidate(0),change:await candidate(330)}));
`, string(data), a.CheckpointScript)
	raw, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("wallet fixture: %v: %.1500s", err, raw)
	}
	var cases struct{ Exact, Change jointFixture }
	check(json.Unmarshal(raw, &cases))
	t.Run("ready on joint", func(t *testing.T) {
		checkJointReadiness(t, a, trade, d, g, p, maker, taker, cases.Change)
	})
	if trade.MakerRole == "seller" {
		t.Run("single exact buyer input", func(t *testing.T) { checkJointReadiness(t, a, trade, d, g, p, maker, taker, cases.Exact) })
		return
	}
	for name, f := range map[string]jointFixture{"single exact input": cases.Exact, "multiple inputs with change": cases.Change} {
		t.Run(name, func(t *testing.T) {
			checkJointTake(t, a, trade, d, g, p, taker, f)
		})
	}
}

func checkJointTake(t *testing.T, a *Authority, trade wire.Trade, d TradeDetails, g OfflineGrant, p TradePayload, seller ed25519.PrivateKey, f jointFixture) {
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	ctx := t.Context()
	p.Take = &wire.TakeTerms{Role: "seller", ReturnAddress: d.Taker.Address, Rail: "ark", AccountBinding: d.Taker.Actor, Joint: &f.Joint}
	p.TimeoutReturn = &TimeoutReturnApproval{ID: p.TimeoutReturn.ID}
	p.Locks, p.Operation, p.Payout, p.PairedPenalty = []Lock{f.Lock}, f.Lock.Txid, &f.Payout, &f.Penalty
	d.Locks = append(slices.Clip(d.Locks), f.Lock)
	take := func(p TradePayload) wire.SignedTradeCommand {
		b, e := json.Marshal(p)
		check(e)
		c := wire.TradeCommand{Network: Network, Coordinator: Coordinator, Action: "match", Actor: d.Taker.Actor, TradeId: trade.Id, ExpectedRevision: trade.Revision, CommandId: "43290525-1caf-4b2c-aac7-53d3dcd53576", Payload: string(b)}
		return wire.SignedTradeCommand{Command: c, Signature: hex.EncodeToString(ed25519.Sign(seller, TradeCommandBytes(c)))}
	}
	signed := take(p)
	d.TakerConsent = &signed
	bond, err := JointBond(trade, f.Lock)
	check(err)
	paired := d
	RecordPairing(&paired, bond)
	paired.PairingConsent = &g.Consent
	paired.OfflinePairing = &OfflinePairing{Joint: true, LimitSats: "0", Operation: p.Operation}
	claim, _ := timeoutConsents(trade, paired, paired.Locks)
	if claim.Command.ExpectedRevision != "5" {
		t.Fatal("joint pairing must need one match revision")
	}
	p.TimeoutReturn.Signature = hex.EncodeToString(ed25519.Sign(seller, TradeCommandBytes(claim.Command)))
	signed = take(p)
	_, _, _, err = a.ValidateTakeReturn(trade, signed)
	check(err)
	coins, err := JointFundingInputs(f.Request)
	check(err)
	var total int64
	for i, coin := range coins {
		if coin.Vout != uint32(i) {
			t.Fatal("seller input order differs")
		}
		total += coin.Value
	}
	if len(coins) != len(f.Joint.Checkpoints) || total != f.Lock.Value+f.Joint.Change {
		t.Fatal("seller inputs differ")
	}
	approved, err := a.PrepareJointFunding(ctx, trade, d, g, f.Request)
	check(err)
	check(a.VerifyJointFunding(trade, d, g, approved))
	refund, err := a.SignJointRefund(ctx, trade, paired)
	check(err)
	check(a.CheckJointRefund(trade, paired, refund))
	if a.CheckJointRefund(trade, paired, f.Payout) == nil {
		t.Fatal("one-sided refund accepted")
	}
	if len(coins) == 1 {
		return // Run the mutation cases against the larger packet.
	}
	expired := trade
	expired.Revision, expired.Taker = "6", nil
	r := TakeReview{Candidate: trade, Terms: d, ActiveSigner: d.Operator}
	if r.losingTake(expired, d, signed, p, takeFunding{swept: true}, time.Now()) {
		t.Fatal("joint take used losing-taker authorization")
	}
	badGrant := g
	badGrant.Consent.Signature = ""
	if _, err = a.PrepareJointFunding(ctx, trade, d, badGrant, f.Request); err == nil {
		t.Fatal("unsigned grant accepted")
	}
	bad := approved
	bad.PendingProof = g.PendingProof
	if a.VerifyJointFunding(trade, d, g, bad) == nil {
		t.Fatal("unsigned lookup resumed")
	}
	for name, change := range map[string]func(*TradePayload){
		"independent refund": func(p *TradePayload) {
			p.Take.Joint.Refund = wire.TakeReturnPayout{SignedArkTx: p.Payout.SignedArkTx, PendingProof: p.Payout.PendingProof, CheckpointTxs: p.Payout.CheckpointTxs}
		},
		"altered penalty":         func(p *TradePayload) { p.PairedPenalty = p.Payout },
		"second timeout revision": func(p *TradePayload) { p.TimeoutReturn.ConflictSignature = p.TimeoutReturn.Signature },
		"outbid return":           func(p *TradePayload) { p.ReturnIfOutbid = true },
		"duplicate checkpoint":    func(p *TradePayload) { p.Take.Joint.Checkpoints[0] = p.Take.Joint.Checkpoints[1] },
	} {
		t.Run(name, func(t *testing.T) {
			copy, err := DecodeTradePayload(signed.Command.Payload)
			if err != nil {
				t.Fatal(err)
			}
			change(&copy)
			if _, _, _, err = a.ValidateTakeReturn(trade, take(copy)); err == nil {
				t.Fatal("invalid joint return authorized")
			}
		})
	}
	for _, change := range []func(*wire.JointContribution){
		func(j *wire.JointContribution) { j.Change++ },
		func(j *wire.JointContribution) { slices.Reverse(j.Checkpoints) },
	} {
		copy, e := DecodeTradePayload(signed.Command.Payload)
		check(e)
		change(copy.Take.Joint)
		c := take(copy)
		revised := d
		revised.TakerConsent = &c
		if _, e = a.PrepareJointFunding(ctx, trade, revised, g, f.Request); e == nil {
			t.Fatal("signed take differs from funding")
		}
	}
	paired.MatchedAt = 1800000000
	paired.FundingDeadline = paired.MatchedAt + paired.DirectFunding.FundingWindow
	match, err := a.SignMatch(ctx, trade.Id, paired)
	check(err)
	paired.MatchProof = &match
	trade.State, trade.Revision = "matched", "5"
	if _, err = a.SignJointRefund(ctx, trade, paired); err == nil {
		t.Fatal("matched escrow used neutral return")
	}
	if _, ok := AutomaticTimeout(trade, paired, paired.FundingDeadline); !ok {
		t.Fatal("joint take lost its exact timeout")
	}
	check(a.ValidatePairedTimeout(trade, paired, bond))
	trade.State, trade.Revision = "listed", "4"
	mutate := func(encoded string, change func(*psbt.Packet)) string {
		tx, e := ParsePSBT(encoded)
		check(e)
		change(tx)
		s, e := tx.B64Encode()
		check(e)
		return s
	}
	for name, change := range map[string]func(*Submission){
		"missing seller checkpoint": func(s *Submission) {
			s.CheckpointTxs[1] = mutate(s.CheckpointTxs[1], func(cp *psbt.Packet) { cp.Inputs[0].TaprootScriptSpendSig = nil })
		},
		"missing seller signature": func(s *Submission) {
			s.SignedArkTx = mutate(s.SignedArkTx, func(tx *psbt.Packet) { tx.Inputs[1].TaprootScriptSpendSig = nil })
		},
		"changed leaf version": func(s *Submission) {
			s.CheckpointTxs[0] = mutate(s.CheckpointTxs[0], func(cp *psbt.Packet) { cp.Inputs[0].Unknowns[0].Value[1] ^= 2 })
		},
		"extra metadata": func(s *Submission) {
			s.SignedArkTx = mutate(s.SignedArkTx, func(tx *psbt.Packet) {
				tx.Inputs[1].Unknowns = append(tx.Inputs[1].Unknowns, &psbt.Unknown{Key: []byte{252, 0}, Value: []byte{1}})
			})
		},
		"duplicate input": func(s *Submission) { s.CheckpointTxs[2] = s.CheckpointTxs[1] },
		"wrong output": func(s *Submission) {
			s.SignedArkTx = mutate(s.SignedArkTx, func(tx *psbt.Packet) { tx.UnsignedTx.TxOut[0].Value-- })
		},
		"injected lookup": func(s *Submission) { s.PendingProof = g.PendingProof },
	} {
		t.Run(name, func(t *testing.T) {
			s := f.Request
			s.CheckpointTxs = slices.Clone(s.CheckpointTxs)
			change(&s)
			if _, e := a.PrepareJointFunding(ctx, trade, d, g, s); e == nil {
				t.Fatal("signed invalid joint funding")
			}
		})
	}
}
