// Test-only bridge for TestSellerPairingRegtest. All funds originate from the
// local synthetic regtest wallet and the final outputs return there.
import {execFileSync} from "node:child_process";
import {createInterface} from "node:readline";
import {setTimeout as delay} from "node:timers/promises";
import {ArkAddress,CSVMultisigTapscript,DefaultVtxo,RestIndexerProvider,SingleKey,type ExtendedVirtualCoin} from "@arkade-os/sdk";
import {hex,unhex,type Trade} from "../src/protocol";
import {binding,details,fundingTarget,lockValue,payoutTemplate,payoutTransactions,receivingAddress,releaseApproval,settlementPlan,takeAccountBinding,verifyMixedPayment,verifyRenewedRelease,type TradeDetails} from "../src/trade/model";
import {escrowContract} from "../src/wallet/contracts";
import {financialPSBT,psbtString} from "../src/wallet/psbt";
import {buildSellerPairing,escrowSigner,signDisputeRefresh,signPayout,signTakeReturn} from "../src/wallet/trade";
import {selectedPayment} from "../src/trade/payment-timing";
import {sellerPairingConsent} from "./seller-pairing-fixture";
import {approveRefundFixture,renewalConsent,reportPaymentFixture,ruleFixture,tradeCryptoFixture} from "./trade-fixture";

async function localTrade(authority:string|undefined,makerRole:"buyer"|"seller"){
  const {ARKET_REGTEST_ARK_URL:url,ARKET_REGTEST_ARK_CONTAINER:container,ARKET_REGTEST_ARK_DATADIR:dataDir}=process.env;
  if(process.env.ARKET_TEST_LOCAL_PAIRING!=="1"||!url||!container||!dataDir)throw new Error("Local regtest required.");
  const indexer=new RestIndexerProvider(url);
  const info=await (await fetch(url+"/v1/info")).json();
  const ark=(...args:string[])=>execFileSync("docker",["exec",container,"ark","--datadir",dataDir,...args],{encoding:"utf8",timeout:120000});
  const config=JSON.parse(ark("config"));
  if(info.network!=="regtest"||config.network!=="regtest"||
    config.server_url!=="http://localhost:7070"||config.signer_pubkey!==info.signerPubkey)throw new Error("Local regtest required.");
  const operator=unhex(info.signerPubkey.slice(2)),address=()=>JSON.parse(ark("receive")).offchain_address;
  // Read only the disposable CLI's public key. Check the receiver before funding.
  const field=execFileSync("docker",["exec",container,"grep","-oE",'"pubkey"[[:space:]]*:[[:space:]]*"[a-f0-9]{66}"',
    dataDir+"/state.json"],{encoding:"utf8",timeout:15000});
  const payoutKey=JSON.parse("{"+field+"}").pubkey.slice(2),receiver=address();
  if(receivingAddress(payoutKey,hex(operator))!==receiver)throw new Error("Wrong local wallet or regtest exit delay.");
  async function fund(targets:{script:string;value:number;txid:string;vout:number}[]){
    const receivers=targets.map(({script,value})=>({to:new ArkAddress(operator,unhex(script).slice(2),"tark").encode(),amount:value}));
    ark("send","--receivers",JSON.stringify(receivers),"--password","secret");
    for(let attempt=0;attempt<120;attempt++){
      const {vtxos}=await indexer.getVtxos({scripts:targets.map(t=>t.script)});
      // Both paired contributions use one script and arrive separately.
      const found=targets.map(t=>vtxos.find(c=>c.script===t.script&&c.value===t.value));
      if(found.every(c=>c!==undefined)){
        for(const [i,coin] of found.entries())Object.assign(targets[i],{txid:coin.txid,vout:coin.vout});
        return;
      }
      await delay(250);
    }
    throw new Error("Missing exact local funding output.");
  }
  const arbiter=SingleKey.fromRandomBytes();
  const f=await tradeCryptoFixture(makerRole,authority??hex(await arbiter.xOnlyPublicKey()),undefined,arbiter,false);
  const {trade,data:d,wallet,buyerMember,sellerMember}=f;
  try{
    // Use the minimum size so several runs fit even a small test faucet.
    Object.assign(trade,{state:"matched",principal_sats:"22000",minimum_sats:"22000",maximum_sats:"22000",
      fiat_minor:"2200",maximum_fiat_minor:"2200",maker_bond_sats:"1100",taker_bond_sats:"1100",maker_fee_sats:"110",taker_fee_sats:"220"});
    delete d.paymentReadyAt;delete d.deadline;
    d.minimumFiat="2200";d.delay=Number(info.unilateralExitDelay);d.operator=hex(operator);
    sellerMember.address=buyerMember.address=d.maker.address=d.taker!.address=d.feeAddress=receiver;
    d.maker.payoutKey=d.taker!.payoutKey=payoutKey;
    Object.assign(wallet,{serverUnrollScript:CSVMultisigTapscript.decode(unhex(info.checkpointTapscript))});
    for(const lock of d.locks){
      const script=hex(escrowContract(binding(trade,lock.role,d)).pkScript);
      Object.assign(lock,{script,value:lockValue(trade,d,lock.role)});
    }
    return {f,operator,fund};
  }catch(error){f.close();throw error;}
}

// The listing is paused after the payer commits its funds. The return must
// spend only that attempt and pay every sat to its signed wallet address.
export async function localLosingTake(authority:string,role:"buyer"|"seller",rate:TradeDetails["rate"]){
  const {f,fund}=await localTrade(authority,role==="buyer"?"seller":"buyer");
  try{
    const {trade,data:d,wallet}=f,member=f[`${role}Member`],person=d.taker!;
    trade.state="listed";
    d.locks=d.locks.slice(0,1);
    d.rate=d.acceptedRate=rate;
    trade.details=JSON.stringify(d);
    const target=fundingTarget(trade,member.actor);
    const locks=[{role:target.binding.role,value:target.value,script:hex(escrowContract(target.binding).pkScript),txid:"",vout:target.vout}];
    await fund(locks);
    const payout=await signTakeReturn(wallet,f[role],member,trade,locks);
    const signed=renewalConsent(f,role,"match",{
      policy:trade.policy_id,currency:trade.fiat_currency,principal:trade.principal_sats,fiat:trade.fiat_minor,person,rate,
      paymentOptions:d.paymentOptions,reserve:d.reserve,paymentMethod:d.paymentMethod,
      publicDuration:d.publicDuration,latestMatchAt:d.latestMatchAt,directFunding:d.directFunding,generation:d.generation,
      locks,operation:locks[0].txid,payout,take:{role,rail:"ark",returnAddress:member.address,
        accountBinding:takeAccountBinding(f[role].coordinationPublicKey,trade.id,d.generation)},
    });
    const offer={...trade,state:"paused",taker:undefined,revision:String(BigInt(trade.revision)+1n),
      details:JSON.stringify({...d,taker:undefined,acceptedRate:undefined,matchedAt:undefined,fundingDeadline:undefined})};
    return {offer,signed};
  }finally{f.close();}
}

// The buyer pairs only their deposit. A mutual cancellation must return the
// seller's whole contribution in one output without charging a trading fee.
export async function localBuyerRefund(authority:string){
  const {f,fund}=await localTrade(authority,"buyer");
  try{
    const {trade,data:d,wallet,buyer,buyerMember,seller,sellerMember}=f;
    await fund(d.locks);
    trade.details=JSON.stringify(d);
    const matched={...trade},pairing=await signPayout(wallet,buyer,buyerMember,settlementPlan(trade,{outcome:"pairing"}));
    d.makerBondPaired=true;
    d.locks[0]={...d.locks[0],txid:financialPSBT(pairing.signedArkTx).id,vout:0,script:d.locks[1].script};
    const {early}=await approveRefundFixture(f);
    const refund=await signPayout(wallet,seller,sellerMember,trade,early);
    return {matched,pairing,trade,refund};
  }finally{f.close();}
}

// Start on the two matched outputs. Only the buyer joins the arbitrator to
// spend them. The seller must still receive their share of each contribution.
export async function localRuling(){
  const {f,fund}=await localTrade(undefined,"seller");
  const {trade,data:d,wallet,buyer,buyerMember}=f;
  try{
    d.makerBondPaired=true;
    d.locks[0].value=lockValue(trade,d,"maker_bond");
    d.locks[0].script=d.locks[1].script;
    for(const lock of d.locks)await fund([lock]);
    trade.state="funded";trade.details=JSON.stringify(d);
    const refresh=await signDisputeRefresh(buyer,buyerMember,trade);
    d.statementDeadline=Math.floor(Date.now()/1000)+86400;
    d.dispute=renewalConsent(f,"buyer","dispute",{generation:d.generation,previousState:trade.state,locks:d.locks,refresh});
    trade.state="disputed";
    const {approved}=await ruleFixture(f,[
      {role:"principal",buyerBps:6001,sellerBps:3799,arbiterBps:200},
      {role:"maker_bond",buyerBps:1500,sellerBps:8500,arbiterBps:0},
      {role:"taker_bond",buyerBps:9000,sellerBps:1000,arbiterBps:0},
    ],"buyer","buyer");
    return {trade,payout:await signPayout(wallet,buyer,buyerMember,trade,approved)};
  }finally{f.close();}
}

export async function localSellerPairing(authority:string,reserved=false){
  const {f,operator,fund}=await localTrade(authority,"seller");
  const {trade,data:d,wallet,buyer,seller,buyerMember,sellerMember}=f;
  const maker=escrowSigner(seller,sellerMember);
  try{
    const amounts=reserved?[22000]:[11500,11500];
    const funding=await Promise.all(amounts.map(async value=>{
      const signer=SingleKey.fromRandomBytes();
      const tree=new DefaultVtxo.Script({pubKey:await signer.xOnlyPublicKey(),serverPubKey:operator,csvTimelock:{type:"seconds",value:BigInt(d.delay)}});
      const coin={script:hex(tree.pkScript),value,tapTree:tree.encode(),forfeitTapLeafScript:tree.forfeit()} as ExtendedVirtualCoin;
      return {coin,signer};
    }));
    const faucet=ArkAddress.decode(sellerMember.address);
    if(reserved){
      d.directFunding!.autoPairSellerMaxSats=trade.principal_sats;
      d.maker.payoutKey=hex(await funding[0].signer.xOnlyPublicKey());
      d.maker.address=sellerMember.address=new ArkAddress(operator,unhex(funding[0].coin.script).slice(2),"tark").encode();
      await fund([d.locks[0],funding[0].coin]);
      await fund([d.locks[1]]);
    }else await fund([...d.locks,...funding.map(input=>input.coin)]);
    trade.details=JSON.stringify(d);
    const plan=settlementPlan(trade,{outcome:"pairing"});
    const payout=await buildSellerPairing(wallet,plan,maker.signer,funding);
    verifyMixedPayment(plan,payout,sellerMember,false);
    const operation=financialPSBT(payout.signedArkTx).id;
    const pairing={trade:{...trade},operation,payload:{generation:d.generation,locks:plan.locks,securePrincipal:trade.principal_sats,pairingConsent:sellerPairingConsent(trade,seller,operation),payout}};
    // Sign the exact two-input settlement for the predicted outpoint. The Go
    // harness submits only after independently observing both contributions.
    d.makerBondPaired=true;d.paymentReadyAt=d.matchedAt!+1;d.deadline=d.paymentReadyAt+selectedPayment(d).seconds;
    d.locks[0]={...d.locks[0],txid:operation,vout:0,value:23100,script:d.locks[1].script};
    trade.state="funded";trade.details=JSON.stringify(d);
    d.payout=f.early=await signPayout(wallet,buyer,buyerMember,trade);
    await reportPaymentFixture(f);
    if(reserved){
      // The buyer cannot sign a replacement. Each reply supplies the exact
      // outpoints the Go observer saw after the real provider batch.
      buyer.coordination.fill(0);buyer.lifecycles.fill(0);buyer.recovery.fill(0);
      const channel=createInterface({input:process.stdin}),lines=channel[Symbol.asyncIterator]();
      async function exchange(value:object):Promise<Trade>{
        process.stdout.write(JSON.stringify(value)+"\n");
        const reply=await lines.next();
        if(reply.done)throw new Error("Local trade ended before settlement.");
        return JSON.parse(reply.value);
      }
      try{
        const first=await exchange({...pairing,funded:trade}),prior=details(first);
        verifyRenewedRelease(first,prior);
        const refresh=await signDisputeRefresh(seller,sellerMember,first);
        const second=await exchange(renewalConsent({...f,trade:first},"seller","renew_escrow",{
          generation:prior.generation,locks:prior.locks,refresh}));
        const current=details(second),renewedRelease=verifyRenewedRelease(second,current);
        const {arkTx,checkpoints,proof}=payoutTemplate(wallet,settlementPlan(second,{parsed:{...current,renewedRelease:true}}));
        const releasing=await exchange(renewalConsent({...f,trade:second},"seller","release",{renewedRelease,
          payout:{signedArkTx:psbtString(arkTx),checkpointTxs:checkpoints.map(psbtString),pendingProof:psbtString(proof)}}));
        const release=await signPayout(wallet,seller,sellerMember,releasing,details(releasing).released);
        // Return the seller's 990 sats to the same disposable faucet as the
        // other two outputs. The reserve used its own wallet signing key.
        const tx=financialPSBT(release.signedArkTx),{coin,signer:key}=funding[0];
        if(hex(tx.getOutput(1).script!)!==coin.script||tx.getOutput(1).amount!==990n)throw new Error("Unexpected seller payout.");
        const sweep=payoutTransactions(wallet,[{txid:tx.id,vout:1,script:coin.script,value:990,tapTree:coin.tapTree,
          tapLeafScript:coin.forfeitTapLeafScript}],[{script:faucet.pkScript,amount:990n}]);
        return {release,returned:{signedArkTx:psbtString(await key.sign(sweep.arkTx)),
          checkpointTxs:[psbtString(await key.sign(sweep.checkpoints[0]))],pendingProof:psbtString(await key.sign(sweep.proof))}};
      }finally{channel.close();}
    }
    d.releaseConsent=renewalConsent(f,"seller","release",releaseApproval(f.early));
    trade.details=JSON.stringify(d);
    return {...pairing,funded:trade,release:await signPayout(wallet,seller,sellerMember,trade,f.early)};
  }finally{maker.raw.fill(0);f.close();}
}
