import {CSVMultisigTapscript,DefaultVtxo,DefaultContractHandler,ExecutorContractHandler,identityDescriptor,deriveDescriptorLeafPubKey,resolveDescriptorSigner,HDDescriptorProvider,InMemoryWalletRepository,
 MultisigTapscript,Transaction,VtxoScript,timelockToSequence,type Contract,type MnemonicIdentity,type OnchainWallet,type OnchainProvider,type Wallet} from "@arkade-os/sdk";
import {hex,unhex,fromBase64} from "../protocol";
import {validateBoarding} from "./boarding";
import {retainedEscrowInputs} from "./escrow-reservations";
import type {FinancialRecord} from "./financial";
import type {RecoveryRecord} from "./recovery";
import {prepareSavedOwnedExit,verifyExitGraph} from "./exit";
import {arkOnly} from "./ark";

export type BoardingInput={txid:string;vout:number;script:string;value:number;tapTree:string;signingDescriptor?:string;blocked?:string;executorParams?:Record<string,string>};
const bytes=unhex;

// HD discovery remains Wallet.restore. For known SDK contracts, public provider
// reads suffice without opening a Wallet (whose constructor needs Ark info).
export async function knownBoardingInputs(contracts:Contract[],identity:MnemonicIdentity,provider:Pick<OnchainProvider,"getCoins">,network:OnchainWallet["network"],onUnavailable?:()=>void){
 const baseline=await identityDescriptor(identity),inputs:BoardingInput[]=[];
 const boarding=contracts.filter(contract=>contract.type==="boarding"||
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
   try{coins=await provider.getCoins(address);}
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

// Cancellation evidence, not expiry or an unspent provider response, releases
// an input from its retained Ark batch. A future commitment can still compete
// with an unspent input. Never discard that operation or guess its dispatch.
export function boardingRecoveryInputs(records:Map<string,{record:RecoveryRecord}>,destination:string,known:BoardingInput[]=[],verifiedHistory=false){
 const inputs=new Map<string,BoardingInput>(),unreconciled=new Set<string>();
 for(const [entity,{record}]of records){
  for(const point of retainedEscrowInputs(entity,record.payload))unreconciled.add(`${point.txid}:${point.vout}`);
  const initial=record.payload as FinancialRecord;
  if(initial.stage!=="boarding"||initial.request.renewal||initial.request.withdrawal)continue;
  const id=entity.split(":")[1],stages=new Map<string,FinancialRecord>();
  for(const stage of ["boarding","boarding-finalize","boarding-aborted","observed"]){
   const value=records.get(`financial:${id}:${stage}`);if(value)stages.set(stage,value.record.payload as FinancialRecord);
  }
  validateBoarding(id,stages);
  if(initial.destination!==destination)throw new Error("Boarding recovery destination differs from this wallet.");
  const proof=Transaction.fromPSBT(fromBase64(initial.request.intent.proof));
  for(let i=1;i<proof.inputsLength;i++){
   const input=proof.getInput(i),point=`${hex(input.txid!)}:${input.index}`,locator=initial.deposits[i-1];
   const value:BoardingInput={txid:hex(input.txid!),vout:input.index!,script:hex(input.witnessUtxo!.script),value:Number(input.witnessUtxo!.amount),
    tapTree:locator.tapTree,signingDescriptor:locator.signingDescriptor};
   if(!Number.isSafeInteger(value.value))throw new Error("Boarding input value exceeds safe recovery bounds.");
   if(!stages.has("boarding-aborted"))unreconciled.add(point);
   const previous=inputs.get(point);
   if(previous){
    if(previous.script!==value.script||previous.value!==value.value||previous.tapTree!==value.tapTree||
      previous.signingDescriptor&&value.signingDescriptor&&previous.signingDescriptor!==value.signingDescriptor)
     throw new Error("Retained boarding input bindings disagree.");
    value.signingDescriptor??=previous.signingDescriptor;
   }
   inputs.set(point,value);
  }
 }
 for(const candidate of known){
  const point=`${candidate.txid}:${candidate.vout}`,previous=inputs.get(point);
  if(previous){
   if(previous.script!==candidate.script||previous.value!==candidate.value||previous.tapTree!==candidate.tapTree)throw new Error("Bitcoin discovery differs from the retained boarding input.");
   previous.signingDescriptor??=candidate.signingDescriptor;
   previous.executorParams??=candidate.executorParams;
  }else{
   const saved=records.get(`exit:${point}`)?.record.payload;
   inputs.set(point,{...candidate,...(!verifiedHistory&&saved?.source!=="boarding"?{blocked:"Verify both recovery backups before preparing an input with no saved boarding operation."}:{})});
  }
 }
 for(const [point,input]of inputs){
  if(unreconciled.has(point))input.blocked="Reconcile or cancel the exact retained boarding operation before recovering its original input.";
  else if(!input.signingDescriptor)input.blocked="This historical input has no saved HD signing locator. Keep its records; explicit SDK discovery is required.";
 }
 return inputs;
}

export async function prepareBoardingRecovery(input:BoardingInput,identity:MnemonicIdentity,feeWallet:OnchainWallet,provider:OnchainProvider,feeRate:number){
 if(input.blocked)throw new Error(input.blocked);
 if(!input.signingDescriptor)throw new Error("Boarding recovery needs its exact saved HD signing locator.");
 const descriptors=await HDDescriptorProvider.create(identity,new InMemoryWalletRepository());
 if(!descriptors.isOurs(input.signingDescriptor))throw new Error("Boarding signing locator is not owned by this phrase.");
 const signer=await resolveDescriptorSigner(input.signingDescriptor,identity,descriptors),pubkey=await signer.xOnlyPublicKey();
 const tree=VtxoScript.decode(bytes(input.tapTree));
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
