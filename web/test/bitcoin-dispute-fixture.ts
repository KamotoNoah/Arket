import {DefaultVtxo,type ExtendedVirtualCoin,OnchainWallet,P2A,SingleKey,Transaction,CSVMultisigTapscript,DefaultContractHandler,identityDescriptor} from "@arkade-os/sdk";
import {disputeCryptoFixture,ruleFixture,signDirectFixture} from "./trade-fixture";
import {deriveKeys,newPhrase,escrowKey,signTrade} from "../src/wallet/keys";
import {binding, lockValue, rulingDigest, tradeCommandBytes, type TradeCommand, settlementPlan} from "../src/trade/model";
import {escrowContract} from "../src/wallet/contracts";
import {contributionRoles,type Allocation} from "../src/trade/terms";
import {financialPSBT} from "../src/wallet/psbt";
import {buildSellerPairing} from "../src/wallet/mixed-pairing";
import {escrowSigner,signPayout} from "../src/wallet/trade";
import {sellerPairingConsent} from "./seller-pairing-fixture";
import {bitcoinDisputeTemplate,bitcoinDisputeFeeBytes,type BitcoinDisputePackage} from "../src/wallet/bitcoin-dispute";
import {assembleEscrowExit} from "../src/wallet/escrow-exit";
import {hex,NETWORK,COORDINATOR,POLICY} from "../src/protocol";
import {arkOnly} from "../src/wallet/ark";

// Random local signers + synthetic confirmed roots. No network or real funds.
export async function bitcoinDisputeFixture(maker:"buyer"|"seller"="buyer",executor:"buyer"|"seller"="buyer",
 allocation:Allocation=contributionRoles.map(role=>({role,buyerBps:6000,sellerBps:3000,arbiterBps:1000})),rootOutputs=0,arbiterSecret=crypto.getRandomValues(new Uint8Array(32)),maximum=100000,ancestry:boolean|"shared"=false,
 network?:{operator:string;feeAddress:string;checkpointScript:string;operatorIdentity?:SingleKey},
 fund?:(outputs:{script:Uint8Array;amount:bigint}[])=>Promise<Transaction>){
 const phrases={buyer:newPhrase(),seller:newPhrase()};
 const f=await disputeCryptoFixture(maker,executor,{buyer:deriveKeys(phrases.buyer),seller:deriveKeys(phrases.seller)},SingleKey.fromPrivateKey(arbiterSecret));
 f.data.allocation=allocation;
 if(maximum!==100000){f.trade.maximum_sats=String(maximum);f.trade.maximum_fiat_minor=String(maximum/10);f.trade.maker_bond_sats=String(maximum/20);
  f.data.locks.find(lock=>lock.role==="maker_bond")!.value=lockValue(f.trade,f.data,"maker_bond");}
 if(network){
  f.data.directFunding={fundingWindow:10800};
  f.data.fundingDeadline=f.data.matchedAt!+f.data.directFunding.fundingWindow;
  f.data.operator=network.operator;f.data.feeAddress=network.feeAddress;
  Object.assign(f.wallet,{serverUnrollScript:CSVMultisigTapscript.decode(Uint8Array.from(Buffer.from(network.checkpointScript,"hex")))});
  for(const role of ["buyer","seller"] as const){
   const params=DefaultContractHandler.serializeParams({pubKey:await f[role].bitcoin.xOnlyPublicKey(),serverPubKey:Uint8Array.from(Buffer.from(network.operator,"hex")),csvTimelock:{type:"seconds",value:2048n}});
   const script=DefaultContractHandler.createScript(params),person=role===maker?f.data.maker:f.data.taker!;
   person.address=script.address("tark",Uint8Array.from(Buffer.from(network.operator,"hex"))).encode();
   Object.assign(f[`${role}Member`],{address:person.address,params,descriptor:await identityDescriptor(f[role].bitcoin)});
  }
  f.trade.details=JSON.stringify(f.data);
  for(const lock of f.data.locks)lock.script=hex(escrowContract(binding(f.trade,lock.role)).pkScript);
 }
 f.data.latestMatchAt=f.data.matchedAt!+f.data.publicDuration;
 const terms={latestMatchAt:f.data.latestMatchAt,policy:POLICY,currency:f.trade.fiat_currency,paymentMethods:f.data.paymentMethods,paymentOptions:f.data.paymentOptions,paymentMethod:f.data.paymentMethod,publicDuration:f.data.publicDuration,window:f.data.window};
 if(!network)for(const [person,action,role]of [[f.data.maker,"draft",maker],[f.data.taker!,"match",maker==="buyer"?"seller":"buyer"]] as const){
  const command:TradeCommand={command_id:crypto.randomUUID(),actor:person.actor,trade_id:f.trade.id,expected_revision:"0",action,network:NETWORK,coordinator:COORDINATOR,
   payload:JSON.stringify(action==="draft"?{...terms,person,makerRole:maker,principal:f.trade.maximum_sats,minimum:f.trade.minimum_sats,fiat:f.trade.maximum_fiat_minor,minimumFiat:f.data.minimumFiat,rate:f.data.rate,generation:f.data.generation}:
    {...terms,person,principal:f.trade.principal_sats,fiat:f.trade.fiat_minor,rate:f.data.acceptedRate})};
  const signed={command,signature:signTrade(tradeCommandBytes(command),f[role],f.trade.id)};
  if(action==="draft")f.data.makerConsent=signed;else f.data.takerConsent=signed;
 }
 let root=new Transaction({version:3});root.addInput({txid:"01".repeat(32),index:0});
 const transactions=new Map<string,Transaction>();
 // A network fixture pairs the maker separately. Its first funding transaction
 // contains only the taker output, exactly as in a signed take.
 const initial=network?f.data.locks.filter(l=>l.role==="taker_bond"):f.data.locks;
 if(ancestry){
  const source=await OnchainWallet.create(f.operator,"mutinynet",arkOnly);
  root.addOutput({script:source.onchainP2TR.script!,amount:110000n});
  const groups=ancestry==="shared"?[f.data.locks]:f.data.locks.map(lock=>[lock]);
  for(const [index,locks]of groups.entries()){
   const tx=new Transaction({version:3,lockTime:index+1});
   tx.addInput({txid:root.id,index:0,witnessUtxo:{script:source.onchainP2TR.script!,amount:110000n},tapInternalKey:await f.operator.xOnlyPublicKey()});
   for(const lock of locks)tx.addOutput({script:Uint8Array.from(Buffer.from(lock.script,"hex")),amount:BigInt(lock.value)});
   tx.addOutput(P2A);
   const signed=await f.operator.sign(tx);signed.finalize();transactions.set(signed.id,signed);
   for(const [vout,lock]of locks.entries())Object.assign(lock,{txid:signed.id,vout});
  }
 }else for(const lock of initial)root.addOutput({amount:BigInt(lock.value),script:Uint8Array.from(Buffer.from(lock.script,"hex"))});
 for(let index=0;index<rootOutputs;index++)root.addOutput({amount:0n,script:Uint8Array.from([0x51,0x20,...crypto.getRandomValues(new Uint8Array(32))])});
 if(fund)root=await fund(initial.map(lock=>({script:Uint8Array.from(Buffer.from(lock.script,"hex")),amount:BigInt(lock.value)})));
 if(!ancestry){
  const used=new Set<number>();
  for(const lock of initial){
   const vout=Array.from({length:root.outputsLength},(_,i)=>i).find(i=>!used.has(i)&&root.getOutput(i).amount===BigInt(lock.value)&&hex(root.getOutput(i).script!)===lock.script);
   if(vout===undefined)throw new Error("Fixture funding omitted an exact escrow output.");
   used.add(vout);Object.assign(lock,{txid:root.id,vout});
  }
 }
 const roots:Record<string,string>={[root.id]:root.hex};
 if(network){
  const publication={...f.data,outcome:"pairing" as const,makerBondPaired:undefined};
  const unpaired={...f.trade,state:"matched" as const,details:JSON.stringify(publication)};
  const lock={role:"maker_bond" as const,txid:"05".repeat(32),vout:0,value:lockValue(unpaired,publication,"maker_bond"),
    script:hex(escrowContract(binding(unpaired,"maker_bond")).pkScript)};
  const wallet=new DefaultVtxo.Script({pubKey:await f.seller.bitcoin.xOnlyPublicKey(),serverPubKey:Uint8Array.from(Buffer.from(network.operator,"hex")),
    csvTimelock:{type:"seconds",value:BigInt(f.data.delay)}});
  const sale=BigInt(f.trade.principal_sats);
  const coin={script:hex(wallet.pkScript),txid:lock.txid,vout:1,value:Number(sale),
    tapTree:wallet.encode(),forfeitTapLeafScript:wallet.forfeit()} as ExtendedVirtualCoin;
  if(fund){
   const source=await fund([{script:Uint8Array.from(Buffer.from(lock.script,"hex")),amount:BigInt(lock.value)},
     ...(maker==="seller"?[{script:wallet.pkScript,amount:sale}]:[])]);
   for(const input of maker==="seller"?[lock,coin]:[lock]){
    const vout=Array.from({length:source.outputsLength},(_,i)=>i).find(i=>source.getOutput(i).amount===BigInt(input.value)&&hex(source.getOutput(i).script!)===input.script);
    if(vout===undefined)throw new Error("Fixture funding omitted a pairing input.");
    Object.assign(input,{txid:source.id,vout});
   }
   roots[source.id]=source.hex;
  }
  unpaired.details=JSON.stringify({...publication,locks:[lock]});
  const plan=settlementPlan(unpaired,{outcome:"pairing"});
  const identity=escrowSigner(f.seller,f.sellerMember);
  try{
   const payout=maker==="seller"
     ?await buildSellerPairing(f.wallet,plan,identity.signer,[coin],[f.seller.bitcoin])
     :await signPayout(f.wallet,f.buyer,f.buyerMember,plan);
   const paired=financialPSBT(payout.signedArkTx);
   if(maker==="seller")f.data.pairingConsent=sellerPairingConsent(unpaired,f.seller,paired.id);
   else{
    const command:TradeCommand={command_id:crypto.randomUUID(),actor:f.data.maker.actor,trade_id:f.trade.id,expected_revision:"2",network:NETWORK,coordinator:COORDINATOR,
     action:"pair_bond",payload:JSON.stringify({generation:f.data.generation,locks:[lock],payout})};
    f.data.pairingConsent={command,signature:signTrade(tradeCommandBytes(command),f.buyer,f.trade.id)};
   }
   Object.assign(f.data.locks.find(lock=>lock.role==="maker_bond")!,{txid:paired.id,vout:0});
   if(fund){
    if(!network.operatorIdentity)throw new Error("Actual Bitcoin pairing requires the fixture operator identity.");
    for(const [index,tx] of [paired,...payout.checkpointTxs.map(encoded=>financialPSBT(encoded))].entries()){
     const signed=await network.operatorIdentity.sign(index<2?await f.arbiter.sign(tx,[0]):tx);
     signed.finalize();transactions.set(signed.id,signed);
    }
   }else roots[paired.id]=paired.hex;
  }finally{identity.raw.fill(0);}
  await signDirectFixture(f);
 }
 const opening={...f.data.dispute!.command,payload:JSON.stringify({generation:f.data.generation,previousState:"payment_sent",locks:f.data.locks})};
 f.data.dispute={command:opening,signature:signTrade(tradeCommandBytes(opening),f.buyer,f.trade.id)};
 f.trade.details=JSON.stringify(f.data);
 const {approved}=await ruleFixture(f,allocation,executor,executor,true);
 const sponsor=await OnchainWallet.create(f[executor].bitcoin,"mutinynet",arkOnly);let coin=new Transaction();
 coin.addInput({txid:"02".repeat(32),index:0});coin.addOutput({script:sponsor.onchainP2TR.script!,amount:10000n});
 if(fund)coin=await fund([{script:sponsor.onchainP2TR.script!,amount:10000n}]);
 const feeIndex=Array.from({length:coin.outputsLength},(_,i)=>i).find(i=>coin.getOutput(i).amount===10000n&&hex(coin.getOutput(i).script!)===hex(sponsor.onchainP2TR.script!))!;
 sponsor.getCoins=async()=>[{txid:coin.id,vout:feeIndex,value:10000,status:{confirmed:true}}];
 const secret=escrowKey(f[executor],f.trade.id,f.data.generation);
 let parent:Transaction;
 try{parent=await f.arbiter.sign(await SingleKey.fromPrivateKey(secret).sign(bitcoinDisputeTemplate(f.trade)));parent.finalize();}
 finally{secret.fill(0);}
 const [,childHex]=await sponsor.bumpAnchor(parent.hex,1),child=Transaction.fromRaw(Uint8Array.from(Buffer.from(childHex,"hex")));
 const materials=f.data.locks.map(lock=>assembleEscrowExit({binding:binding(f.trade,lock.role),txid:lock.txid,vout:lock.vout,value:lock.value},
  sponsor.address,transactions,roots));
 const value:BitcoinDisputePackage={format:"arket.bitcoin-dispute.v1",trade:f.trade.id,generation:f.data.generation,ruling:rulingDigest(f.data.ruling!),
  parent:parent.hex,child:childHex,feeSats:10000-Number(child.getOutput(0).amount),feeRate:1,feeAddress:sponsor.address,materials,feeRoots:{[coin.id]:coin.hex},feeConsent:{actor:f[`${executor}Member`].actor,signature:""}};
 value.feeConsent.signature=signTrade(bitcoinDisputeFeeBytes(value),f[executor],f.trade.id);
 return {...f,approved,phrases,arbiterSecret,value,parent,child,root,coin,close(){f.close();arbiterSecret.fill(0);}};
}
