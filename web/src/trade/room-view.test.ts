import assert from "node:assert/strict";
import {test} from "node:test";
import {CHAIN} from "../deployment";
import {labFixture,LAB_TIME,type SceneID,type TraderRole} from "../dev/trade-scenes";
import type {TradeProgress} from "../wallet/types";
import {canCloseMakerTimeout,contributionTotal,details,type TradeDetails} from "./model";
import {tradeRoomStatus,type RoomCommand,type RoomFailure} from "./room-view";
import {fundingReviewState} from "./signing";
import {tradeProgressText} from "./view";

type Options={
  maker?:TraderRole;viewer?:TraderRole;command?:RoomCommand;failedAction?:RoomFailure;
  feedback?:Omit<TradeProgress,"id">;terms?:Partial<TradeDetails>;revision?:string;
  offline?:boolean;connected?:boolean;visible?:boolean;chatReady?:boolean;failed?:boolean;
};

function project(scene:SceneID,{maker="seller",viewer="seller",feedback,terms:changes,revision="7",
  command,failedAction,offline,connected=true,visible=true,chatReady=true,failed=false}:Options={}){
  const {trade,actor}=labFixture({scene,maker,viewer});
  const terms={...details(trade),...changes};
  trade.revision=revision;
  trade.details=JSON.stringify(terms);
  const wallet={connected,tradeFeedback:feedback&&{[trade.id]:{...feedback,id:trade.id}}};
  const room=tradeRoomStatus({trade,terms,actor,wallet,now:LAB_TIME,command,failedAction,visible,offline});
  const funding=fundingReviewState(trade,actor,{terms,now:LAB_TIME,pending:!!(room.progress?.pending&&room.progress.funding)});
  const makerTimeoutAvailable=canCloseMakerTimeout(trade,actor,LAB_TIME,terms);
  const view=room.view({funding,lockAmount:contributionTotal(funding.targets),makerTimeoutAvailable,
    chatReady,chatReadOnly:false,failed,checking:false});
  return {...room,...view,message:view.status?.kind==="message"?view.status.message:undefined};
}

const lock={action:"lock",phase:"matched"} as const;
const securing={stage:tradeProgressText.secure,intent:"secure",pending:true} as const;

test("the seller maker sees locking, then quiet chat while the same lock and worker calls are still pending",()=>{
  const before=project("buyer-funded");
  assert.deepEqual(before.control,{action:"lock",disabled:false});
  assert.equal(before.chatView,"live");
  assert.equal(before.canChat,false);
  assert.match(before.chatHint!,/Lock your Bitcoin to reply/);

  const waiting=project("buyer-funded",{command:lock,feedback:securing});
  assert.equal(waiting.message,"Locking your Bitcoin…");
  assert.equal(waiting.control,undefined);
  assert.equal(waiting.canChat,false);
  assert.doesNotMatch(waiting.chatHint!,/Lock your Bitcoin to reply/);

  for(const options of [{command:lock,feedback:securing},{feedback:securing},{}]){
    const paired=project("seller-funded",options);
    assert.deepEqual(paired.status,{kind:"buyerWallet"});
    assert.equal(paired.canChat,true);
    assert.equal(paired.chatHint,undefined);
    assert.equal(paired.control,undefined);
  }
  const paused=project("seller-funded",{failed:true});
  assert.equal(paused.message,"Securing this trade is paused.");
  assert.equal(project("seller-funded",{visible:false}).status,undefined);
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
  test(`chat can open before payment readiness with the ${maker} as maker`,()=>{
    const seller=project("seller-funded",{maker});
    assert.equal(seller.chatView,"live");
    assert.equal(seller.canChat,true);
    assert.equal(seller.securing,false);
    assert.equal(seller.status?.kind,maker==="seller"?"buyerWallet":"message");
    assert.equal(project("seller-funded",{maker,chatReady:false}).securing,true);
    assert.equal(project("seller-funded",{maker,visible:false}).chatView,undefined);
    const buyer=project("seller-funded",{maker,viewer:"buyer"});
    assert.equal(buyer.canChat,true);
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
  assert.equal(project("evidence-shared",{terms}).chatView,undefined);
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
