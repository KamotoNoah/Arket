import {CSVMultisigTapscript,DefaultVtxo,DefaultContractHandler,ExecutorContractHandler,identityDescriptor,deriveDescriptorLeafPubKey,resolveDescriptorSigner,HDDescriptorProvider,InMemoryWalletRepository,
 collectScriptVtxos,isVtxoSpent,scopeOf,type WalletRepository,
 MultisigTapscript,Transaction,VtxoScript,timelockToSequence,type Contract,type MnemonicIdentity,type OnchainWallet,type OnchainProvider,type Wallet} from "@arkade-os/sdk";
import {hex,unhex} from "../protocol";
import type {RecoveryRecord} from "./recovery";
import {prepareSavedOwnedExit,verifyExitGraph} from "./exit";
import {arkOnly} from "./ark";

export type BoardingInput={txid:string;vout:number;script:string;value:number;tapTree:string;signingDescriptor?:string;blocked?:string;executorParams?:Record<string,string>};

// HD discovery remains Wallet.restore. For known SDK contracts, public provider
// reads suffice without opening a Wallet (whose constructor needs Ark info).
export async function knownBoardingInputs(contracts:Contract[],repository:WalletRepository,identity:MnemonicIdentity,provider:Pick<OnchainProvider,"getCoins">,network:OnchainWallet["network"],onUnavailable?:()=>void){
 const baseline=await identityDescriptor(identity),inputs:BoardingInput[]=[];
 const boarding=contracts.filter(contract=>contract.type==="boarding"||
  (contract.type==="default"&&scopeOf(contract)==="both")||
  (contract.type==="executor"&&contract.params.template==="boarding"));
 for(let offset=0;offset<boarding.length;offset+=4){
  const batch=await Promise.all(boarding.slice(offset,offset+4).map(async contract=>{
   const executorParams=contract.type==="executor"?contract.params:undefined;
   const script=(executorParams?ExecutorContractHandler:DefaultContractHandler).createScript(contract.params);
   if(hex(script.pkScript)!==contract.script)throw new Error("Bitcoin boarding SDK contract binding differs.");
   const descriptor=typeof contract.metadata?.signingDescriptor==="string"?contract.metadata.signingDescriptor:baseline;
   const signingDescriptor=hex(deriveDescriptorLeafPubKey(descriptor))===hex(script.options.pubKey)?descriptor:undefined;
   const address=script.onchainAddress(network);
   let coins:Awaited<ReturnType<OnchainProvider["getCoins"]>>;
   try{
    coins=await provider.getCoins(address);
    if(coins.length&&scopeOf(contract)==="both"){
     // An unrolled Ark output lands at this same Bitcoin address. Match the
     // SDK's exclusions without contacting the Ark indexer during recovery.
     const saved=await collectScriptVtxos(repository,contract.script);
     const excluded=new Set(saved.filter(v=>isVtxoSpent(v)||(v.isUnrolled&&!v.status.fromExplorer)).map(v=>`${v.txid}:${v.vout}`));
     coins=coins.filter(coin=>!excluded.has(`${coin.txid}:${coin.vout}`));
    }
   }
   catch(error){if(!onUnavailable)throw error;onUnavailable();return [];}
   return coins.map(coin=>{
    if(!/^[a-f0-9]{64}$/.test(coin.txid)||!Number.isSafeInteger(coin.vout)||coin.vout<0||!Number.isSafeInteger(coin.value)||coin.value<=0)
     throw new Error("Bitcoin boarding provider returned an invalid input.");
    return {txid:coin.txid,vout:coin.vout,value:coin.value,script:contract.script,tapTree:hex(script.encode()),executorParams,signingDescriptor};
   });
  }));inputs.push(...batch.flat());
 }
 return inputs;
}

// Discovery supplies deposit bindings. A prepared sweep keeps its exact
// backup after restore. Current escrow and SDK locks are checked at selection
// and again by the worker before it signs or broadcasts.
export function boardingRecoveryInputs(records:ReadonlyMap<string,{record:RecoveryRecord}>,known:BoardingInput[],verifiedHistory:boolean){
 const inputs=new Map<string,BoardingInput>();
 for(const candidate of known){
  const point=`${candidate.txid}:${candidate.vout}`,previous=inputs.get(point);
  if(previous){
   if(previous.script!==candidate.script||previous.value!==candidate.value||previous.tapTree!==candidate.tapTree||
     previous.signingDescriptor&&candidate.signingDescriptor&&previous.signingDescriptor!==candidate.signingDescriptor)
    throw new Error("Bitcoin deposit discovery returned conflicting bindings for the same input.");
   previous.signingDescriptor??=candidate.signingDescriptor;
   if(candidate.executorParams)previous.executorParams??=candidate.executorParams;
  }else inputs.set(point,{...candidate});
 }
 for(const [point,input]of inputs){
  if(!input.signingDescriptor)input.blocked="The wallet could not find this deposit’s signing key. Run deposit discovery again.";
  else if(!verifiedHistory&&records.get(`exit:${point}`)?.record.payload.source!=="boarding")
   input.blocked="Verify both recovery backups before preparing a deposit recovery.";
 }
 return inputs;
}

export async function prepareBoardingRecovery(input:BoardingInput,identity:MnemonicIdentity,feeWallet:OnchainWallet,provider:OnchainProvider,feeRate:number){
 if(input.blocked)throw new Error(input.blocked);
 if(!input.signingDescriptor)throw new Error("Boarding recovery needs its exact saved HD signing locator.");
 const descriptors=await HDDescriptorProvider.create(identity,new InMemoryWalletRepository());
 if(!descriptors.isOurs(input.signingDescriptor))throw new Error("Boarding signing locator is not owned by this phrase.");
 const signer=await resolveDescriptorSigner(input.signingDescriptor,identity,descriptors),pubkey=await signer.xOnlyPublicKey();
 const tree=VtxoScript.decode(unhex(input.tapTree));
 let params:Record<string,string>|undefined;
 if(input.executorParams){
  const script=ExecutorContractHandler.createScript(input.executorParams);
  if(input.executorParams.template==="boarding"&&hex(script.options.pubKey)===hex(pubkey)&&hex(script.pkScript)===input.script&&hex(script.encode())===input.tapTree)params=input.executorParams;
 }else for(const leaf of tree.scripts){
  let exit;try{exit=CSVMultisigTapscript.decode(leaf);}catch{continue;}
  if(exit.params.pubkeys.length!==1||hex(exit.params.pubkeys[0])!==hex(pubkey))continue;
  for(const other of tree.scripts){
   let cooperative;try{cooperative=MultisigTapscript.decode(other);}catch{continue;}
   if(cooperative.params.pubkeys.length!==2||!cooperative.params.pubkeys.some(key=>hex(key)===hex(pubkey)))continue;
   const server=cooperative.params.pubkeys.find(key=>hex(key)!==hex(pubkey));if(!server)continue;
   const script=new DefaultVtxo.Script({pubKey:pubkey,serverPubKey:server,csvTimelock:exit.params.timelock});
   if(hex(script.pkScript)!==input.script||hex(script.encode())!==input.tapTree)continue;
   params={pubKey:hex(pubkey),serverPubKey:hex(server),csvTimelock:String(timelockToSequence(exit.params.timelock))};
  }
 }
 if(!params)throw new Error("Saved boarding script does not match its exact HD owner and SDK CSV policy.");
 const parent=Transaction.fromRaw(await provider.getRawTransaction(input.txid)),output=parent.getOutput(input.vout);
 if(parent.id!==input.txid||hex(output.script!)!==input.script||output.amount!==BigInt(input.value))throw new Error("Bitcoin boarding prevout differs from its saved binding.");
 const status=await provider.getTxStatus(input.txid),spend=(await provider.getTxOutspends(input.txid))[input.vout];
 if(!status.confirmed||!spend||spend.spent)throw new Error("Bitcoin boarding input is unconfirmed, unavailable or already spent. Reconcile its retained batch first.");
 // SDK prepare requires Wallet even for a single Bitcoin CSV leaf. Its normal
 // constructor reads Ark info. This bounded local view supplies only authenticated
 // input data; the shared leaf adapter blocks network/financial SDK operations.
 // Selection, fee sizing, signing and finalization remain public SDK operations.
 const view={identity,network:feeWallet.network,onchainProvider:arkOnly} as unknown as Wallet;
 const material=await prepareSavedOwnedExit(view,input,new Map(),{[parent.id]:parent.hex},feeWallet.address,
  {identity:signer,params,type:input.executorParams?"executor":"boarding",feeRate});
 await verifyExitGraph(material);
 // Retain the pre-broadcast barrier even after phrase restore, when there is
 // no original registration record from which to identify this Bitcoin input.
 return {...material,source:"boarding" as const};
}
