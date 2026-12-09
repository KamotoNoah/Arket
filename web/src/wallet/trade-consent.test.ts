import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {ed25519} from "@noble/curves/ed25519.js";
import {sha256} from "@noble/hashes/sha2.js";
import {COORDINATOR, NETWORK, POLICY, hex, type Trade} from "../protocol";
import {binding, bondPairingTrade, checkpointTrade, details, payoutTemplate, timingProofBytes, tradeCommandBytes, verifyTradeConsent, type SignedTradeCommand, type TradeCommand} from "../trade/model";
import {digest} from "../service";
import {writeMember} from "../trade/storage";
import {earlyCancelFixture} from "../../test/early-cancel-fixture";
import {serviceUnit} from "../../test/service-unit";
import {tradeCryptoFixture} from "../../test/trade-fixture";
import {walletNetwork} from "./ark";
import {escrowContract} from "./contracts";
import {coordinatorRecoveryBytes} from "./coordinator-recovery";
import {FinancialJournal} from "./financial";
import {signTrade} from "./keys";
import {psbtString} from "./psbt";
import {tradeSession} from "./trade-runtime";

test("draft and match consent accept reordered fields and reject changed trade terms",async()=>{
 const f=await tradeCryptoFixture();try{
  for(const [person,action,keys] of [[f.data.maker,"draft",f.buyer],[f.data.taker!,"match",f.seller]] as const){
   const command:TradeCommand={command_id:crypto.randomUUID(),actor:person.actor,trade_id:f.trade.id,expected_revision:"0",network:NETWORK,coordinator:COORDINATOR,action,
    payload:JSON.stringify({person,policy:POLICY,currency:"USD",paymentMethods:["ach"],paymentOptions:[{method:"ach",class:"regular",seconds:86400}],publicDuration:86400,paymentMethod:"ach",window:86400,principal:"100000",fiat:"10000",rate:f.data.rate,...(action==="draft"?{minimum:"100000",minimumFiat:"10000",generation:f.data.generation,makerRole:"buyer"}:{})})};
   const signed={command,signature:signTrade(tradeCommandBytes(command),keys,f.trade.id)};
   if(action==="draft")f.data.makerConsent=signed;else f.data.takerConsent=signed;
  }
  f.trade.details=JSON.stringify(f.data);verifyTradeConsent(f.trade);
  const reverseFields=(value:object)=>Object.fromEntries(Object.entries(value).reverse());
  const reordered={...f.data,maker:reverseFields(f.data.maker),taker:reverseFields(f.data.taker!),
   rate:reverseFields(f.data.rate!),acceptedRate:reverseFields(f.data.acceptedRate!)};
  verifyTradeConsent({...f.trade,details:JSON.stringify(reordered)});
  for(const role of ["maker","taker"] as const){
   const person=reordered[role];
   const {bitcoinAddress,...missingAddress}=person;
   const otherAddress=reordered[role==="maker"?"taker":"maker"].bitcoinAddress;
   assert.notEqual(bitcoinAddress,otherAddress);
   for(const changed of [missingAddress,{...person,bitcoinAddress:otherAddress},{...person,extra:"unsigned"}]){
    assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify({...reordered,[role]:changed})}),/signed participant consent/);
   }
  }
  const match=f.data.matchProof!;
  for(const [coordinator,network] of [[COORDINATOR,"mainnet"],["another-market",NETWORK]]){
    const bytes=new TextEncoder().encode(`arket.match.v4|${coordinator}|${network}|${POLICY}|${f.trade.id}|${f.data.generation}|${match.window}|${match.matchedAt}|ach|86400|367200||`);
    const signature=hex(await f.arbiter.signMessage(sha256(bytes)));
    assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify({...f.data,matchProof:{...match,signature}})}));
  }
  assert.ok(details(checkpointTrade(f.trade)).matchProof); // The authenticated stamp survives essential recovery.
  assert.throws(()=>verifyTradeConsent({...f.trade,fiat_currency:"EUR"}));
  assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify({...f.data,paymentMethods:["wise"],publicDuration:86400,paymentMethod:"wise"})}));
  assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify({...f.data,acceptedRate:{...f.data.acceptedRate,as_of:new Date().toISOString()}})}));
  // Arithmetic is not authentication: moving the readiness clock together
  // keeps deadline == readyAt + window, yet only the coordinator's signature
  // separates the true clock from the forged one.
  const moved={...f.data,paymentReadyAt:f.data.paymentReadyAt!+3600,deadline:f.data.deadline!+3600};
  assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify(moved)}));
  assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify({...f.data,matchProof:undefined})}));
  assert.throws(()=>verifyTradeConsent({...f.trade,trade_window:undefined,details:JSON.stringify(f.data)}));
  assert.throws(()=>verifyTradeConsent({...f.trade,trade_window:43200,details:JSON.stringify(f.data)}));
  // Re-stamping by the very authority gates the check: the identical moved
  // fields verify once the coordinator signs them, proving the signature—
  // not the arithmetic—decides.
  const restamped={...f.data,paymentReadyAt:f.data.paymentReadyAt!+3600,deadline:f.data.deadline!+3600};
  const clock={method:f.data.paymentMethod,window:restamped.window!,readyAt:restamped.paymentReadyAt!,deadline:restamped.deadline!};
  restamped.timingProof={...clock,
    signature:hex(await f.arbiter.signMessage(sha256(timingProofBytes(f.trade.id,f.data.generation,clock))))};
  verifyTradeConsent({...f.trade,details:JSON.stringify(restamped)});
 }finally{f.close();}
});

test("a reordered maker record still permits wallet funding and renewal of a near-expiry writer lease",async()=>{
 const f=await earlyCancelFixture("seller","seller",false,["maker_bond","taker_bond"]);
 const prior={arbiter:walletNetwork.arbiter,signer:walletNetwork.signer,fee:walletNetwork.feeAddress};
 walletNetwork.arbiter=f.data.arbiter;
 walletNetwork.signer="02"+f.data.operator;
 walletNetwork.feeAddress=f.data.feeAddress;
 const {DefaultContractHandler,identityDescriptor}=await import("@arkade-os/sdk");
 const member={
  ...f.sellerMember,
  type:"default" as const,
  descriptor:await identityDescriptor(f.seller.bitcoin),
  params:DefaultContractHandler.serializeParams({pubKey:await f.seller.bitcoin.xOnlyPublicKey(),serverPubKey:await f.operator.xOnlyPublicKey(),csvTimelock:{type:"seconds",value:2048n}}),
 };
 await writeMember(member);
 f.trade=structuredClone(f.initial);
 f.data=details(f.trade);
 const plan=bondPairingTrade(f.trade),template=payoutTemplate(f.wallet,plan);
 const pairCommand: import("../trade/model").TradeCommand={
  command_id:crypto.randomUUID(),actor:f.data.maker.actor,trade_id:f.trade.id,expected_revision:"4",action:"pair_bond",
  network:NETWORK,coordinator:COORDINATOR,
  payload:JSON.stringify({generation:f.data.generation,locks:details(plan).locks,payout:{signedArkTx:psbtString(template.arkTx),checkpointTxs:template.checkpoints.map(psbtString),pendingProof:psbtString(template.proof)}}),
 };
 f.data.pairingConsent={command:pairCommand,signature:signTrade(tradeCommandBytes(pairCommand),f.seller,f.trade.id)};
 f.data.makerBondPaired=true;
 const pairedOut=template.arkTx.getOutput(0);
 f.data.locks=f.data.locks.map(l=>l.role==="maker_bond"?{role:"maker_bond" as const,txid:template.arkTx.id,vout:0,value:Number(pairedOut.amount),script:hex(pairedOut.script!)}:l);
 // The coordinator can re-encode the participant after the maker signs the draft.
 const makerFromCoordinator=Object.fromEntries(Object.entries(f.data.maker).reverse());
 f.trade.revision="6";f.trade.details=JSON.stringify({...f.data,maker:makerFromCoordinator});
 const principalScript=hex(escrowContract(binding(f.trade,"principal",f.data)).pkScript);
 const principalLock={role:"principal" as const,txid:hex(crypto.getRandomValues(new Uint8Array(32))),vout:0,value:100000,script:principalScript};

 const device=crypto.getRandomValues(new Uint8Array(32)),devicePub=hex(ed25519.getPublicKey(device));
 let fence="1",expiresAt=new Date(Date.now()+5_000).toISOString(); // Only 5s left on the 2-minute lease!
 let claims=0,fundTradeCalls=0;
 let currentTrade=structuredClone(f.trade);

 const channel=serviceUnit(async(operation,options)=>{
  if(operation==="challenge")return Response.json({nonce:"02".repeat(32)});
  if(operation==="authorize")return new Response(null,{status:204});
  if(operation==="receipt")return Response.json({code:"not_found"},{status:404});
  if(operation==="trade")return Response.json(currentTrade);
  if(operation==="writer"){
   const req=JSON.parse(options.body as string);
   if(req.command.action==="claim"){
    claims++;
    expiresAt=new Date(Date.now()+120_000).toISOString();
   }
   return Response.json({fence,device:devicePub,expires_at:expiresAt,active_operation:""});
  }
  const signed=JSON.parse(options.body as string) as SignedTradeCommand;
  const receiptSig=signed.recovery?hex(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(signed.recovery)))):undefined;
  const headers:Record<string,string>=receiptSig?{"Arket-Recovery-Receipt":receiptSig}:{};
  if(signed.command.action==="lock"){
   const d={...details(currentTrade),locks:[...details(currentTrade).locks,principalLock]};
   currentTrade={...currentTrade,revision:"7",details:JSON.stringify(d)};
   return Response.json({command_id:signed.command.command_id,trade:currentTrade},{headers});
  }
  throw new Error(`Unexpected command: ${signed.command.action}`);
 });
 const prepare=channel.prepare.bind(channel);
 channel.prepare=(op,payload)=>{const attempt=prepare(op,payload);attempt.request.digest=digest(JSON.stringify(payload));return attempt;};

 const journal=new FinancialJournal(f.seller.accountID,f.seller.recovery,undefined);
 const wallet={
  ...f.wallet,
  identity:f.seller.bitcoin,
  operatorPubkey:await f.operator.xOnlyPublicKey(),
  async signerForDescriptor(){return f.seller.bitcoin;},
  async advanceSigningDescriptorWatermark(){},
  async getContractManager(){return {async createContract(contract:unknown){return contract;}};},
  contractRepository:{async getContractsPage(){return {items:[], page:{current:1,total:1}};}},
 } as unknown as import("@arkade-os/sdk").Wallet;

 const session=tradeSession({
  keys:f.seller,
  device,
  sessionActor:"01".repeat(32),
  access:async()=>channel,
  connection:{
   wallet,
   async fundTrade(_m:unknown,snapshot:Trade,targets:import("./escrow-exit").EscrowFunding["targets"],action:"publish"|"lock"){
    fundTradeCalls++;
    assert.ok(Date.parse(expiresAt)>Date.now()+60_000,"writer lease must be renewed before fundTrade starts");
    const outScript=escrowContract(targets[0].binding).pkScript;
    const {buildOffchainTx,DefaultContractHandler,MultisigTapscript}=await import("@arkade-os/sdk");
    const inputContract=DefaultContractHandler.createScript(member.params);
    const coop=MultisigTapscript.encode({pubkeys:[await f.seller.bitcoin.xOnlyPublicKey(),await f.operator.xOnlyPublicKey()]});
    const built=buildOffchainTx(
     [{txid:hex(crypto.getRandomValues(new Uint8Array(32))),vout:0,value:100000,tapTree:inputContract.encode(),tapLeafScript:inputContract.findLeaf(hex(coop.script))}],
     [{script:outScript,amount:BigInt(targets[0].value)}],
     f.wallet.serverUnrollScript,
    );
    const signedArkTx=psbtString(built.arkTx),id=built.arkTx.id;
    principalLock.txid=id;principalLock.vout=0;principalLock.script=hex(outScript);
    await journal.prepareFunding(
     {signedArkTx,checkpointTxs:built.checkpoints.map(psbtString)},
     {destination:f.data.maker.address,targets,owned:[],trade:{member,snapshot:checkpointTrade(snapshot),action}},
    );
    const cps=built.checkpoints.map(psbtString);
    await journal.prepare(id,{
     stage:"finalize",
     protocol:"arket.market.v1",
     request:{arkTxid:id,finalCheckpointTxs:cps},
     response:{arkTxid:id,finalArkTx:signedArkTx,signedCheckpointTxs:cps},
    });
    await journal.prepare(id,{stage:"observed",arkTxid:id});
    return id;
   },
  } as unknown as Parameters<typeof tradeSession>[0]["connection"],
  journal,
  standing:{async admit(){return undefined;},async settle(){},async reject(){},async reconcile(){},async claim(){},async pendingTrades(){return [];}} as unknown as import("./standing-store").StandingOwner,
  outbox:{wake(){}} as unknown as import("./recovery-outbox").RecoveryOutbox,
  progress(){},
  chatResult(){},
  capture(){},
  beforeFunding(){},
  reservationsKnown:()=>true,
  refresh:async()=>{},
 } as unknown as Parameters<typeof tradeSession>[0]);

 try{
  const locked=await session.action({trade:currentTrade,action:"lock"});
  assert.equal(claims,1,"near-expiry lease must be renewed proactively before locking principal");
  assert.equal(fundTradeCalls,1);
  assert.equal(details(locked).locks.length,3);
 }finally{
  session.close();
  walletNetwork.arbiter=prior.arbiter;
  walletNetwork.signer=prior.signer;
  walletNetwork.feeAddress=prior.fee;
  f.close();
 }
});
