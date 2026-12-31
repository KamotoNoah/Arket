import {DefaultVtxo,type OnchainProvider,type ExtendedVirtualCoin,OnchainWallet,P2A,SingleKey,Transaction,CSVMultisigTapscript,DefaultContractHandler,identityDescriptor,
 HDDescriptorProvider,InMemoryWalletRepository,deriveDescriptorLeafPubKey} from "@arkade-os/sdk";
import {disputeCryptoFixture,ruleFixture,signDirectFixture} from "./trade-fixture";
import {deriveKeys,newPhrase,escrowKey,signTrade} from "../src/wallet/keys";
import {binding, lockValue, rulingDigest, tradeCommandBytes, type TradeCommand, type Payout, settlementPlan} from "../src/trade/model";
import {escrowContract} from "../src/wallet/contracts";
import {contributionRoles,type Allocation} from "../src/trade/terms";
import {financialPSBT} from "../src/wallet/psbt";
import {buildSellerPairing,escrowSigner,signPayout} from "../src/wallet/trade";
import {sellerPairingConsent} from "./seller-pairing-fixture";
import {bitcoinDisputeTemplate,bitcoinDisputeFeeBytes,verifyBitcoinDispute,type BitcoinDisputePackage} from "../src/wallet/bitcoin-dispute";
import {assembleEscrowExit} from "../src/wallet/escrow-exit";
import {hex,NETWORK,COORDINATOR,type Trade} from "../src/protocol";
import {CHAIN} from "../src/deployment";
import {arkOnly} from "../src/wallet/ark";
import {tradeBitcoinAddress} from "../src/wallet/bitcoin-award";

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
  f.data.operator=network.operator;f.data.feeAddress=network.feeAddress;
  Object.assign(f.wallet,{serverUnrollScript:CSVMultisigTapscript.decode(Uint8Array.from(Buffer.from(network.checkpointScript,"hex")))});
  for(const role of ["buyer","seller"] as const){
   // Exercise an award past the scan gap alongside the original first-address case.
   const owner=f[role].bitcoin;
   const child=role==="buyer"&&fund?(await HDDescriptorProvider.create(owner,new InMemoryWalletRepository())).materializeDescriptorAt(37):undefined;
   const pubKey=child?deriveDescriptorLeafPubKey(child):await owner.xOnlyPublicKey();
   const params=DefaultContractHandler.serializeParams({pubKey,serverPubKey:Uint8Array.from(Buffer.from(network.operator,"hex")),csvTimelock:{type:"seconds",value:BigInt(CHAIN.exitDelay)}});
   const script=DefaultContractHandler.createScript(params),person=role===maker?f.data.maker:f.data.taker!;
   person.address=script.address(CHAIN.hrp,Uint8Array.from(Buffer.from(network.operator,"hex"))).encode();
   person.payoutKey=hex(pubKey);
   person.bitcoinAddress=tradeBitcoinAddress(person.payoutKey,CHAIN.sdk);
   Object.assign(f[`${role}Member`],{address:person.address,params,descriptor:child??await identityDescriptor(owner)});
  }
  f.trade.details=JSON.stringify(f.data);
  for(const lock of f.data.locks)lock.script=hex(escrowContract(binding(f.trade,lock.role)).pkScript);
 }
 let root=new Transaction({version:3});root.addInput({txid:"01".repeat(32),index:0});
 const transactions=new Map<string,Transaction>();
 // The signed take creates the taker bond at output zero. Network tests pair
 // the maker separately, while shared-root cases add it to the same transaction.
 const initial=f.data.locks.filter(lock=>lock.role==="taker_bond");
 if(!network)initial.push(...f.data.locks.filter(lock=>lock.role==="maker_bond"));
 if(ancestry){
  const source=await OnchainWallet.create(f.operator,CHAIN.sdk,arkOnly);
  root.addOutput({script:source.onchainP2TR.script!,amount:110000n});
  const groups=ancestry==="shared"?[initial]:initial.map(lock=>[lock]);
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
 let sellerPairing:{trade:Trade;payout:Payout}|undefined;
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
     ?await buildSellerPairing(f.wallet,plan,identity.signer,[{coin,signer:f.seller.bitcoin}])
     :await signPayout(f.wallet,f.buyer,f.buyerMember,plan);
   const paired=financialPSBT(payout.signedArkTx);
   if(maker==="seller"){
    sellerPairing={trade:unpaired,payout};
    f.data.pairingConsent=sellerPairingConsent(unpaired,f.seller,paired.id);
   }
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
 }
 await signDirectFixture(f);
 const opening={...f.data.dispute!.command,payload:JSON.stringify({generation:f.data.generation,previousState:"payment_sent",locks:f.data.locks})};
 f.data.dispute={command:opening,signature:signTrade(tradeCommandBytes(opening),f.buyer,f.trade.id)};
 f.trade.details=JSON.stringify(f.data);
 const {approved}=await ruleFixture(f,allocation,executor,executor,true);
 const sponsor=await OnchainWallet.create(f[executor].bitcoin,CHAIN.sdk,arkOnly);let coin=new Transaction();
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
 return {...f,approved,phrases,arbiterSecret,value,parent,child,root,coin,sellerPairing,close(){f.close();arbiterSecret.fill(0);}};
}

// Independent observation for the isolated Bitcoin fixtures. The coordinator
// owns settlement in the app. These checks exercise the configured chain reader.
export async function observeBitcoinDispute(trade:Trade,value:BitcoinDisputePackage,provider:OnchainProvider){
 const {parent,child,ancestors}=await verifyBitcoinDispute(structuredClone(trade),structuredClone(value));
 const status=async(id:string,expected:string)=>{
  try{
   const result=await provider.getTxStatus(id);
   if(typeof result.confirmed!=="boolean"||result.confirmed&&(!Number.isSafeInteger(result.blockHeight)||result.blockHeight!<1))throw new Error("Bitcoin dispute confirmation is incomplete.");
   if(hex(await provider.getRawTransaction(id))!==expected)throw new Error("Bitcoin dispute observed transaction differs from its exact package.");
   return {present:true,confirmed:result.confirmed};
  }catch(error){if((error as {status?:number}).status===404)return {present:false,confirmed:false};throw error;}
 };
 const [payout,fee]=await Promise.all([status(parent.id,parent.hex),status(child.id,child.hex)]);
 const observation={parentPresent:payout.present,childPresent:fee.present,parentConfirmed:payout.confirmed,childConfirmed:fee.confirmed};
 if(fee.present&&!payout.present)throw new Error("The saved Bitcoin fee child is present but its exact payout is unavailable. Retry observation.");
 const spends=new Map<string,Awaited<ReturnType<OnchainProvider["getTxOutspends"]>>|null>();let allObserved=true;
 for(const [tx,present,confirmed]of [[parent,payout.present,payout.confirmed],[child,fee.present,fee.confirmed]] as const)for(let index=0;index<tx.inputsLength;index++){
  const input=tx.getInput(index),id=hex(input.txid!);
  let observations=spends.get(id);if(observations===undefined){
   // An unpublished ancestor has no outspends yet. The pinned provider gives
   // 404 for its status but 500 for outspends; establish absence first, without
   // interpreting that 500 as unspent or cancellation.
   if(!present){
    if(id===parent.id&&!payout.present){spends.set(id,null);allObserved=false;continue;}
    try{await provider.getTxStatus(id);}
    catch(error){if((error as {status?:number}).status!==404)throw error;spends.set(id,null);allObserved=false;continue;}
   }
   try{observations=await provider.getTxOutspends(id);spends.set(id,observations);}
   catch(error){if(!present&&(error as {status?:number}).status===404){allObserved=false;continue;}throw error;}
  }
  if(observations===null){allObserved=false;continue;}
  const observed=observations[input.index!];
  // Some providers omit spender IDs. Independently fetched, exact confirmed
  // transaction bytes already bind these inputs; mempool presence does not.
  if(!observed||typeof observed.spent!=="boolean"||observed.spent&&!/^[a-f0-9]{64}$/.test(observed.txid??"")&&!(confirmed&&observed.txid===undefined))throw new Error("Bitcoin dispute input observation is incomplete.");
  if(observed.spent&&observed.txid!==undefined&&observed.txid!==tx.id)return {state:"conflict",...observation};
  if(observed.spent&&!present)throw new Error("Bitcoin inputs report the saved transaction but its exact bytes are unavailable. Retry observation.");
  if(!observed.spent)allObserved=false;
 }
 if(!payout.present)for(const tx of ancestors.values())for(let index=0;index<tx.inputsLength;index++){
  const input=tx.getInput(index),id=hex(input.txid!);
  let observations=spends.get(id);
  if(observations===undefined){
   try{await provider.getTxStatus(id);}
   catch(error){if((error as {status?:number}).status!==404)throw error;spends.set(id,null);continue;}
   observations=await provider.getTxOutspends(id);
   spends.set(id,observations);
  }
  if(!observations)continue;
  const spend=observations[input.index!];
  if(!spend||typeof spend.spent!=="boolean")
   throw new Error("Bitcoin dispute ancestor observation is incomplete.");
  if(!spend.spent)continue;
  const spenderID=spend.txid;
  if(!spenderID||!/^[a-f0-9]{64}$/.test(spenderID))throw new Error("Bitcoin dispute ancestor spender is missing.");
  if(spenderID===tx.id)continue;
  const confirmed=await provider.getTxStatus(spenderID);
  if(typeof confirmed.confirmed!=="boolean"||confirmed.confirmed&&(!Number.isSafeInteger(confirmed.blockHeight)||confirmed.blockHeight!<1))
   throw new Error("Bitcoin dispute ancestor confirmation is incomplete.");
  if(!confirmed.confirmed)continue;
  const spender=Transaction.fromRaw(await provider.getRawTransaction(spenderID));
  if(spender.id!==spenderID||!Array.from({length:spender.inputsLength},(_,i)=>spender.getInput(i))
   .some(prevout=>hex(prevout.txid!)===id&&prevout.index===input.index))
   throw new Error("Bitcoin dispute ancestor spender does not match its reported input.");
  return {state:"conflict",...observation};
 }
 return {state:payout.confirmed&&fee.confirmed&&allObserved?"confirmed":"pending",...observation};
}
