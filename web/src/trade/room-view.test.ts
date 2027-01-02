import assert from "node:assert/strict";
import {test} from "node:test";
import {CHAIN} from "../deployment";
import {labCommand,labFixture,LAB_TIME,type SceneID,type TraderRole} from "../dev/trade-scenes";
import type {TradeProgress} from "../wallet/types";
import {details,type TradeDetails} from "./model";
import {tradeRoomStatus,type RoomCommand,type RoomFailure} from "./room-view";
import {sellerBacking} from "./lifecycle";
import {fundingReviewState} from "./signing";
import {tradeProgressText} from "./view";

type Options={
  maker?:TraderRole;viewer?:TraderRole;command?:RoomCommand;failedAction?:RoomFailure;
  feedback?:Omit<TradeProgress,"id">;terms?:Partial<TradeDetails>;revision?:string;
  now?:number;offline?:boolean;connected?:boolean;visible?:boolean;chatReady?:boolean;failed?:boolean;
};

function project(scene:SceneID,{maker="seller",viewer="seller",feedback,terms:changes,revision="7",
  command,failedAction,offline,now=LAB_TIME,connected=true,visible=true,chatReady=true,failed=false}:Options={}){
  const {trade,actor}=labFixture({scene,maker,viewer});
  const terms={...details(trade),...changes};
  trade.revision=revision;
  trade.details=JSON.stringify(terms);
  const wallet={connected,tradeFeedback:feedback&&{[trade.id]:{...feedback,id:trade.id}}};
  const room=tradeRoomStatus({trade,terms,actor,wallet,now,command,failedAction,visible,offline});
  const funding=fundingReviewState(trade,actor,{terms,now,pending:!!(room.progress?.pending&&room.progress.funding)});
  const view=room.view({funding,chatReady,failed,checking:false});
  return {...room,...view,message:view.status?.message};
}

const lock={action:"lock",phase:"matched"} as const;
const securing={stage:tradeProgressText.secure,intent:"secure",pending:true} as const;

test("joint funding opens both chats and mutual cancellation before the buyer approves the payout",()=>{
  const {trade}=labFixture({scene:"funded",maker:"buyer",viewer:"seller"});
  const d=details(trade),operation=d.locks[0].txid;
  const terms={directFunding:{...d.directFunding,readyOnJoint:true},offlinePairing:{limitSats:"0",operation,joint:true},
    takerConsent:labCommand("match",trade.taker!,{take:{joint:{}}}),readinessRenewal:labCommand("renew_escrow",trade.taker!)};
  const setup={maker:"buyer",terms} as const;
  const seller=project("funded",setup),buyer=project("funded",{...setup,viewer:"buyer"});
  for(const view of [seller,buyer]){
    assert.equal(view.canChat,true);
    assert.equal(view.guide.canCancel,true);
    assert.equal(view.guide.cancelEarly,false);
    assert.equal(view.guide.closure,false);
    assert.equal(view.guide.dispute,"waiting");
  }
  assert.equal(seller.guide.next,"share-instructions");
  assert.equal(buyer.guide.next,"await-payout");
  assert.match(buyer.message!,/Don’t pay yet/);
  assert.doesNotMatch(buyer.emptyChat!,/where to send/);
  assert.deepEqual(buyer.control,{action:"paid",disabled:false});
  const after=project("funded",{...setup,now:d.fundingDeadline!*1000});
  assert.equal(after.guide.dispute,"open");
  assert.equal(after.guide.closure,false);
  assert.equal(project("cancel-received",setup).control?.action,"refund");
  assert.equal(project("cancel-requested",setup).control?.action,"retract");
  const reported=project("payment_sent",setup);
  assert.equal(reported.guide.next,"await-release-approval");
  assert.equal(reported.control,undefined);
  assert.match(project("payment_sent",{...setup,viewer:"buyer"}).message!,/Don’t pay again/);
  const payout={signedArkTx:"lab-only",checkpointTxs:[],pendingProof:"lab-only"};
  const approved={...setup,terms:{...terms,payout}};
  assert.equal(project("funded",{...approved,viewer:"buyer"}).guide.next,"review-payment");
  assert.equal(project("payment_sent",approved).control?.action,"release");
  const renewed={...setup,terms:{...terms,readinessProof:{locks:d.locks,refreshedAt:1,signature:"lab",commitmentTxid:"lab"}}};
  assert.equal(project("funded",{...renewed,viewer:"buyer"}).guide.next,"await-payout");
  assert.equal(project("payment_sent",renewed).control?.action,"release");
});

test("a paired seller can queue for an offline buyer until the deposit becomes recoverable",()=>{
  const terms={offlinePairing:{limitSats:"0",operation:"ab".repeat(32)},buyerPermit:"ab".repeat(64)};
  const setup={maker:"buyer",viewer:"seller",terms} as const;
  const waiting=project("seller-funded",setup).guide;
  assert.equal(waiting.next,"securing");
  assert.equal(waiting.chat,"queue");
  assert.equal(waiting.dispute,undefined);
  const {trade}=labFixture({scene:"seller-funded",maker:"buyer",viewer:"seller"});
  const now=details(trade).fundingDeadline!*1000;
  const expired=project("seller-funded",{...setup,now}).guide;
  assert.equal(expired.next,"recover");
  assert.equal(expired.chat,"locked");
  assert.equal(expired.closure,true);
  assert.equal(expired.dispute,undefined);
  assert.equal(expired.cancelEarly,false);
  assert.equal(project("seller-funded",{...setup,viewer:"buyer",now}).guide.next,"funding-ended");
});

test("publication progress follows the reservation, checked submission and observed deposit, then yields to the listing",()=>{
  const command={action:"publish",phase:"draft"} as const;
  assert.equal(project("draft").stage,0);
  const starting=project("draft",{command});
  assert.equal(starting.publishing,true);
  assert.equal(starting.stage,1);
  assert.equal(starting.status?.step?.current,1);
  assert.equal(starting.message,tradeProgressText.publish);
  assert.equal(starting.control,undefined);
  for(const [milestone,stage,step] of [[undefined,"Renewing your Ark funds…",1],["prepared","Locking your deposit…",2],["submitted","Confirming your deposit…",3]] as const){
    const waiting=project("draft",{command,feedback:{stage,milestone,pending:true,intent:"publish",funding:true}});
    assert.equal(waiting.status?.step?.current,step);
    assert.equal(waiting.message,stage);
    assert.equal(waiting.control,undefined);
  }
  const feedback={stage:"Deposit locked. Publishing…",pending:true,intent:"publish",milestone:"deposit"} as const;
  for(const local of [command,undefined]){
    const sending=project("draft",{command:local,feedback});
    assert.equal(sending.publishing,true);
    assert.equal(sending.status?.step?.current,4);
    assert.equal(sending.message,feedback.stage);
    assert.equal(sending.status?.working,true);
    assert.equal(sending.control,undefined);
  }
  const listed=project("listed",{command,feedback});
  assert.equal(listed.publishing,false);
  assert.equal(listed.status?.step?.current,undefined);
  assert.equal(listed.busy,false);
  assert.equal(listed.status,undefined);
});

test("a draft reservation arriving before its writer reply keeps the exact deposit's progress",()=>{
  const {trade}=labFixture({scene:"draft",maker:"seller",viewer:"seller"});
  const depositID="ab".repeat(32),terms={funding:{[trade.maker]:{operation:depositID,locks:null}}};
  const feedback={intent:"publish",phase:"draft",revision:"6",stage:"Locking your deposit…",
    milestone:"prepared",funding:true,pending:true,depositID} as const;
  for(const command of [{action:"publish",phase:"draft"} as const,undefined]){
    const room=project("draft",{terms,feedback,command});
    assert.equal(room.status?.step?.current,2);
    assert.equal(room.message,feedback.stage);
    assert.equal(room.control,undefined);
  }
  assert.equal(project("draft",{terms,feedback:{...feedback,depositID:"cd".repeat(32)}}).progress,undefined);
  assert.equal(project("draft",{terms,feedback:{...feedback,pending:false}}).progress,undefined);
  assert.equal(project("listed",{feedback}).progress,undefined);
});

test("an approval advances on funding or execution, never on passive chat work",()=>{
  const first={current:1,total:2},second={current:2,total:2};
  const take={viewer:"buyer",command:{action:"match",phase:"listed"}} as const;
  assert.deepEqual(project("listed",take).status?.step,{current:1,total:3});
  for(const [milestone,stage,step] of [[undefined,"Renewing your Ark funds…",2],["submitted","Confirming your lock…",3]] as const){
    const waiting=project("listed",{...take,feedback:{intent:"match",pending:true,funding:true,milestone,stage}});
    assert.deepEqual(waiting.status?.step,{current:step,total:3});
    assert.equal(waiting.message,stage);
  }
  assert.deepEqual(project("buyer-funded",{command:lock}).status?.step,first);
  const funding={...securing,funding:true};
  assert.deepEqual(project("buyer-funded",{command:lock,feedback:funding}).status?.step,second);
  assert.equal(project("buyer-funded",{feedback:funding}).status?.working,false);
  assert.equal(project("buyer-funded",{command:lock,feedback:funding,terms:{outcome:"pairing"}}).status?.step,undefined);
  assert.deepEqual(project("payment_sent",{command:{action:"release",phase:"payment_sent"}}).status?.step,first);
  assert.deepEqual(project("cancel-received",{command:{action:"refund",phase:"cancelling"}}).status?.step,first);
  for(const scene of ["releasing","refunding"] as const){
    assert.deepEqual(project(scene).status?.step,second);
    assert.equal(project(scene,{viewer:"buyer"}).status?.step,undefined);
    assert.equal(project(scene,{failed:true}).status?.step,undefined);
  }
});

test("a funded take awaits its own winning receipt without a second action or premature chat",()=>{
  const feedback={intent:"match",milestone:"contribution",stage:"Funds locked. Confirming the match…",pending:true} as const;
  const room=project("listed",{viewer:"buyer",command:{action:"match",phase:"listed"},feedback});
  assert.equal(room.message,feedback.stage);
  assert.equal(room.status?.working,false);
  assert.equal(room.status?.step,undefined);
  assert.equal(room.control,undefined);
  assert.equal(room.canChat,false);
  assert.equal(room.conversation,false);
  const accepted=project("buyer-funded",{viewer:"buyer",feedback});
  assert.equal(accepted.busy,false);
  assert.equal(accepted.conversation,true);
  assert.equal(accepted.canChat,true);
});

test("only committed batch approvals make an interactive return passive",()=>{
  const {actor}=labFixture({scene:"withdrawing",maker:"seller",viewer:"seller"});
  const approval=labCommand("withdraw",actor);
  const approved=project("withdrawing",{terms:{releaseConsent:approval}});
  assert.equal(approved.message,"Deposit return approved.");
  assert.equal(approved.status?.working,false);
  const {trade}=labFixture({scene:"early-cancelled",maker:"seller",viewer:"seller"});
  const earlyCancellation=details(trade).earlyCancellation!;
  const leg=earlyCancellation.returns[actor];
  delete leg.observed;
  const command={action:"cancel_early",phase:"refunding"} as const;
  assert.equal(project("early-cancelled",{terms:{earlyCancellation},command}).status?.working,true);
  leg.batch=true;
  const pending=project("early-cancelled",{terms:{earlyCancellation},command});
  assert.equal(pending.message,"Return approved.");
  assert.equal(pending.status?.working,false);
  assert.notEqual(project("early-cancelled",{terms:{earlyCancellation},viewer:"buyer"}).message,pending.message);
});

test("a taker sees an automatic return after the maker cancels, until a sweep needs approval",()=>{
  const {trade,actor}=labFixture({scene:"early-cancelled",maker:"seller",viewer:"buyer"});
  const earlyCancellation=details(trade).earlyCancellation!;
  earlyCancellation.returns[actor]={automatic:true,consent:labCommand("match",actor),payout:earlyCancellation.returns[trade.maker].payout};
  const taker=()=>project("early-cancelled",{terms:{earlyCancellation},viewer:"buyer"});
  assert.equal(taker().message,"Your funds will return automatically.");
  assert.equal(taker().status?.working,false);
  assert.equal(project("early-cancelled",{terms:{earlyCancellation}}).message,undefined);
  earlyCancellation.returns[actor].swept=true;
  assert.equal(taker().message,undefined);
});

test("coordinator expiry is a passive wait even across the retry time, but a manual withdrawal still shows progress",()=>{
  const at=LAB_TIME/1000-3600;
  const claim={at,operation:"expiry",arkTx:"lab-only",checkpoint:"lab-only"};
  const feedback={stage:tradeProgressText.withdraw,pending:true,intent:"withdraw"} as const;
  const manual=project("withdrawing",{feedback});
  assert.equal(manual.status?.working,true);
  assert.equal(manual.message,tradeProgressText.withdraw);
  const automatic=project("withdrawing",{feedback,terms:{expiryReturn:claim}});
  assert.equal(automatic.status?.working,false);
  assert.match(automatic.message!,/automatically/);
  const expiryReturn={...claim,timelockRetryAt:LAB_TIME/1000+60};
  for(const now of [LAB_TIME,LAB_TIME+86400000]){
    const pending=project("withdrawing",{feedback,terms:{expiryReturn},now});
    assert.match(pending.message!,/Bitcoin block time/);
    assert.equal(pending.status?.working,false);
    assert.equal(pending.closed,false);
    assert.equal(pending.control,undefined);
  }
  const done=project("withdrawn",{terms:{expiryReturn:{...expiryReturn,observed:true}}});
  assert.equal(done.status,undefined);
  assert.equal(done.closed,true);
});

test("only live conversations suggest a payment step and closed trades have no chat",()=>{
  assert.match(project("funded",{viewer:"buyer"}).emptyChat!,/where to send/);
  assert.match(project("payment_sent",{viewer:"buyer"}).emptyChat!,/Don’t pay again/);
  assert.match(project("payment_sent").emptyChat!,/Check your account/);
  const cancelling=project("cancel-requested");
  assert.equal(cancelling.canChat,true);
  assert.equal(cancelling.emptyChat,"No messages were exchanged.");
  for(const scene of ["draft","listed","paused","releasing","completed","refunding","refunded","resolved"] as const){
    const room=project(scene);
    assert.equal(room.chatView,undefined,scene);
    assert.equal(room.canChat,false,scene);
  }
});

test("a Bitcoin conflict stops payment advice only for that seller output, not reporting",()=>{
  for(const maker of ["buyer","seller"] as const){
    const {trade,actor}=labFixture({scene:"funded",maker,viewer:"buyer"});
    const terms=details(trade),{key,lock}=sellerBacking(trade,terms)!;
    const wallet={connected:true,escrowConflicts:{[trade.id]:key}};
    const view=()=>tradeRoomStatus({trade,terms,actor,wallet,visible:true,now:LAB_TIME}).view({
      funding:fundingReviewState(trade,actor,{terms,now:LAB_TIME}),chatReady:true,failed:false,checking:false,
    });
    assert.match(String(view().conflict),/Don’t pay/);
    assert.equal(view().emptyChat,undefined);
    assert.deepEqual(view().control,{action:"paid",disabled:false});
    lock.vout++;
    assert.equal(view().conflict,undefined);
    assert.match(view().emptyChat!,/where to send/);
  }
});

test("the payment deadline changes advice without blocking an already sent payment",()=>{
  const options={viewer:"buyer" as const,terms:{deadline:LAB_TIME/1000}};
  for(const now of [LAB_TIME-1,LAB_TIME,LAB_TIME+1000]){
    const room=project("funded",{...options,now});
    assert.equal(room.guide.paymentEnded,now>=LAB_TIME);
    assert.deepEqual(room.control,{action:"paid",disabled:false});
  }
  for(const deadline of [undefined,null,0,-1,"1000",1000.5]){
    const terms=JSON.parse(JSON.stringify({deadline}));
    assert.equal(project("funded",{terms}).guide.paymentEnded,false);
  }
});

test("a manual funding step explains a price above the automatic limit only to the seller",()=>{
  const terms={offlinePairing:{limitSats:"88000"}};
  const seller=project("matched",{terms});
  assert.deepEqual(seller.control,{action:"lock",disabled:false});
  assert.match(seller.message!,/exceeds your automatic limit.*before the deadline/);
  assert.equal(seller.canChat,true);
  assert.equal(seller.guide.chat,"queue");
  assert.equal(project("matched",{terms,viewer:"buyer"}).guide.lockReason,undefined);
  assert.equal(project("matched",{terms:{...terms,outcome:"pairing"}}).guide.lockReason,undefined);
  assert.equal(project("maker-absent",{terms}).guide.lockReason,undefined);
  const fallback=project("matched",{terms:{offlinePairing:{limitSats:"110000"}}});
  assert.match(fallback.message!,/sale is still unfunded/);
  assert.doesNotMatch(fallback.message!,/spent|exceeds/);
  assert.equal(project("matched").message,"Your offer was accepted.");
});

test("seller messages stay queued throughout locking and payout approval",()=>{
  const before=project("buyer-funded");
  assert.deepEqual(before.control,{action:"lock",disabled:false});
  assert.equal(before.chatView,"live");
  assert.equal(before.canChat,true);
  assert.equal(before.guide.chat,"queue");
  assert.equal(before.chatHint,undefined);

  const waiting=project("buyer-funded",{command:lock,feedback:securing});
  assert.equal(waiting.message,"Locking your Bitcoin…");
  assert.equal(waiting.status?.working,true);
  assert.equal(waiting.control,undefined);
  assert.equal(waiting.canChat,true);
  assert.equal(waiting.guide.chat,"queue");
  assert.equal(waiting.chatHint,undefined);

  const submitted=project("buyer-funded",{terms:{outcome:"pairing"},connected:false});
  assert.equal(submitted.message,"Lock approved. Arket will finish in the background.");
  assert.equal(submitted.status?.working,false);
  assert.equal(submitted.control,undefined);
  assert.equal(submitted.canChat,true);
  assert.equal(submitted.guide.chat,"queue");
  assert.equal(submitted.chatHint,undefined);

  for(const options of [{command:lock,feedback:securing},{feedback:securing},{connected:false},{}]){
    const paired=project("seller-funded",options);
    assert.equal(paired.status,undefined);
    assert.equal(paired.canChat,true);
    assert.equal(paired.guide.chat,"queue");
    assert.equal(paired.chatHint,undefined);
    assert.equal(paired.control,undefined);
  }
  const paused=project("seller-funded",{failed:true});
  assert.equal(paused.message,"Securing this trade is paused.");
  assert.equal(project("seller-funded",{visible:false}).status,undefined);
});

test("a pending prepayment cancellation prevents further seller messages",()=>{
  for(const scene of ["cancel-requested","cancel-received"] as const){
    const terms={cancellationState:"matched" as const,makerBondPaired:undefined};
    const seller=project(scene,{terms});
    assert.equal(seller.chatView,"live");
    assert.equal(seller.canChat,false);
    assert.equal(seller.chatHint,undefined);
    assert.equal(project(scene,{viewer:"buyer",terms}).canChat,true);
    assert.equal(project(scene,{maker:"buyer",terms}).canChat,false);
    assert.equal(project(scene,{terms:{...terms,makerBondPaired:true}}).canChat,false);
    assert.equal(project(scene,{maker:"buyer",terms:{...terms,locks:[]}}).canChat,false);
  }
});

test("a seller taker can queue messages quietly while the maker is away",()=>{
  for(const terms of [{},{outcome:"pairing" as const},{directFunding:undefined}]){
    const seller=project("matched",{maker:"buyer",terms});
    assert.equal(seller.status,undefined);
    assert.equal(seller.canChat,true);
    assert.equal(seller.guide.chat,"queue");
    assert.equal(seller.chatHint,undefined);
    assert.equal(seller.control,undefined);
  }
  const buyer=project("matched",{viewer:"buyer"});
  assert.equal(buyer.status,undefined);
  assert.equal(buyer.chatHint,undefined);
  assert.equal(buyer.control,undefined);
});

test("only the seller needs to stay for a release or an agreed return",()=>{
  for(const scene of ["releasing","refunding"] as const){
    assert.equal(project(scene).status?.working,true);
    const buyer=project(scene,{viewer:"buyer"});
    assert.equal(buyer.status?.working,false);
    assert.match(buyer.message!,/pending/);
  }
});

test("the payment report supersedes the pending lock and late securing text, never a real release",()=>{
  for(const feedback of [securing,{...securing,phase:"matched" as const},
    {...securing,phase:"matched" as const,revision:"7"},{...securing,revision:"6"}]){
    const reported=project("payment_sent",{command:lock,feedback});
    assert.equal(reported.busy,false);
    assert.match(reported.message!,/Check that you received it/);
    assert.deepEqual(reported.control,{action:"release",disabled:false});
  }
  const releasing=project("payment_sent",{feedback:{intent:"release",pending:true,stage:tradeProgressText.release}});
  assert.equal(releasing.control,undefined);
  assert.equal(releasing.message,tradeProgressText.release);
  const missing=project("payment_sent",{terms:{paymentReport:undefined}});
  assert.equal(missing.control,undefined);
  assert.match(missing.message!,/payment report is missing/);
  for(const options of [{offline:true},{connected:false},{terms:{operator:CHAIN.retiredSigners[0].slice(2)}}]){
    assert.deepEqual(project("payment_sent",options).control,{action:"release",disabled:true});
  }
});

for(const maker of ["seller","buyer"] as const){
  test(`the ${maker} maker's chat and payment deadlines govern different controls`,()=>{
    const {trade}=labFixture({scene:"funded",maker,viewer:"seller"});
    const terms=details(trade);
    const chatEnd=(terms.paymentReadyAt!+14400)*1000,paymentEnd=terms.deadline!*1000;
    terms.paymentOptions[0].chatSeconds=14400;
    assert.ok(chatEnd<paymentEnd);
    const before=project("funded",{maker,terms,now:chatEnd-1});
    assert.equal(before.canChat,true);
    assert.match(before.emptyChat!,/Agree with buyer/);
    for(const now of [chatEnd,paymentEnd]){
      const seller=project("funded",{maker,terms,now});
      assert.equal(seller.chatView,"live");
      assert.equal(seller.conversation,true);
      assert.equal(seller.chatReadOnly,true);
      assert.equal(seller.canChat,false);
      assert.equal(seller.emptyChat,"No messages were exchanged.");
      assert.equal(seller.control,undefined);
      assert.equal(seller.guide.paymentEnded,now===paymentEnd);
      const buyer=project("funded",{maker,terms,viewer:"buyer",now});
      assert.deepEqual(buyer.control,{action:"paid",disabled:false});
      assert.equal(buyer.canChat,false);
    }
    terms.paymentOptions[0].chatSeconds=172800;
    const late=project("funded",{maker,terms,now:paymentEnd});
    assert.equal(late.canChat,true);
    assert.equal(late.emptyChat,"No messages were exchanged.");
    assert.match(late.message!,/payment window has ended/);
    const reported=project("payment_sent",{maker,now:paymentEnd});
    assert.match(reported.message!,/report still counts/);
    assert.deepEqual(reported.control,{action:"release",disabled:false});
  });

  test(`seller messages wait for payment readiness with the ${maker} as maker`,()=>{
    const seller=project("seller-funded",{maker});
    assert.equal(seller.chatView,"live");
    assert.equal(seller.canChat,true);
    assert.equal(seller.guide.chat,"queue");
    assert.equal(project("funded",{maker}).guide.chat,"write");
    for(const terms of [{fundingDeadline:undefined},{fundingDeadline:LAB_TIME/1000},{generation:""}]){
      assert.equal(project("matched",{maker,terms}).canChat,false);
    }
    assert.equal(project("funded",{maker}).canChat,true);
    assert.equal(seller.securing,false);
    assert.equal(seller.status,undefined);
    assert.equal(project("seller-funded",{maker,chatReady:false}).securing,true);
    assert.equal(project("seller-funded",{maker,visible:false}).chatView,undefined);
    const buyer=project("seller-funded",{maker,viewer:"buyer"});
    assert.equal(buyer.canChat,true);
    assert.equal(buyer.guide.chat,"write");
    assert.equal(buyer.securing,true);
    assert.match(buyer.chatHint!,/Wait until escrow is ready/);
    assert.equal(buyer.control,undefined);
    const ready=project("funded",{maker,viewer:"buyer",feedback:securing});
    assert.equal(ready.securing,false);
    assert.equal(ready.chatView,"live");
    assert.deepEqual(ready.control,{action:"paid",disabled:false});
    assert.equal(project("funded",{maker,viewer:"buyer",terms:{paymentReadyAt:undefined}}).control,undefined);
    assert.equal(project("payment_sent",{maker,viewer:"buyer"}).control,undefined);
    assert.deepEqual(project("expired-payment-sent",{maker,chatReady:false}).control,{action:"release",disabled:false});
  });
}

test("a saved funding attempt takes precedence over the expired funding window",()=>{
  const expired=project("maker-absent",{viewer:"buyer"});
  assert.equal(expired.chatHint,"No payment is due.");
  assert.equal(expired.message,"The funding window has ended.");
  const pending={operation:"saved",locks:[]};
  for(const viewer of ["buyer","seller"] as const)for(const makerBondPaired of [undefined,true] as const){
    const waiting=project("maker-absent",{viewer,terms:{makerBondPaired,funding:{maker:pending}}});
    assert.equal(waiting.buyerApproval,false);
    assert.equal(waiting.control,undefined);
    assert.notEqual(waiting.chatHint,"No payment is due.");
    assert.match(waiting.message!,/Checking the saved attempt/);
  }
});

test("a frozen conversation is available for a statement until that trader submits it",()=>{
  const terms={disputeTranscriptDigest:"frozen"};
  const disputed=project("disputed",{terms});
  assert.equal(disputed.chatView,"frozen");
  assert.equal(disputed.canChat,false);
  assert.equal(disputed.guide.canSubmitStatement,true);
  const deadline=LAB_TIME/1000;
  const elapsed=project("disputed",{terms:{...terms,statementDeadline:deadline}});
  assert.equal(elapsed.guide.canSubmitStatement,false);
  assert.equal(elapsed.guide.caseOpen,true);
  assert.equal(project("evidence-shared",{terms}).chatView,undefined);
});

test("disputes and cancellation follow recorded terms independently of the payment clock",()=>{
  const terms={fundingDeadline:LAB_TIME/1000};
  assert.equal(project("funded",{terms,now:LAB_TIME-1}).guide.dispute,"waiting");
  const ready=project("funded",{terms});
  assert.equal(ready.guide.dispute,"open");
  assert.equal(ready.guide.canCancel,true);
  const pending=project("funded",{terms:{...terms,funding:{maker:{operation:"saved",locks:[]}}}});
  assert.equal(pending.guide.dispute,"pending");
  assert.equal(pending.guide.canCancel,false);
});

test("escrow updates cannot restart payment or offer blocked settlement actions",()=>{
  const rotating={operator:CHAIN.retiredSigners[0].slice(2)};
  const elapsed=project("expired",{viewer:"buyer",terms:rotating});
  assert.match(elapsed.message!,/window has ended/);
  assert.deepEqual(elapsed.control,{action:"paid",disabled:false});
  const reported=project("expired-payment-sent",{terms:rotating});
  assert.match(reported.message!,/Updating escrow before release/);
  assert.deepEqual(reported.control,{action:"release",disabled:true});
  assert.deepEqual(project("cancel-requested",{terms:rotating}).control,{action:"retract",disabled:false});
  const partner=project("cancel-received",{terms:rotating});
  assert.match(partner.message!,/decline/);
  assert.deepEqual(partner.control,{action:"refund",disabled:true});
});

test("public revision changes preserve an unresolved take and retire a previous refusal after return",()=>{
  const feedback={intent:"match",stage:"Checking take…",pending:true,revision:"6",takeRecovery:"checking"} as const;
  const options={viewer:"buyer" as const,feedback};
  const taking=project("listed",options);
  assert.equal(taking.busy,true);
  assert.equal(taking.message,feedback.stage);
  const matched=project("matched",options);
  assert.equal(matched.busy,false);
  assert.equal(matched.savedTake,false);
  const resumed=project("listed",{...options,feedback:{...feedback,pending:false,takeRecovery:"returned"},
    failedAction:{phase:"listed",action:"match",error:new Error("Unavailable"),revision:"6"}});
  assert.equal(resumed.actionError,undefined);
  assert.equal(resumed.message,undefined);
  assert.equal(resumed.busy,false);
});
