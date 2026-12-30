import {
  arkade, ArkadeContractHandler, contractSigner, isWalletContract, walletContractKey,
  collectContracts, identityDescriptor, P2A, walletContractScript, walletContractTypes, type Contract, type Wallet, type WalletContractType,
} from "@arkade-os/sdk";
import {hex,TradeValidationError,type Trade} from "../protocol";
import {knownSigner} from "../deployment";
import {details,type TradeMember} from "../trade/model";
import {saleCoinContract,offlinePairingProgram} from "./offline-pairing-contract";
import {contributionCoverage} from "./contribution-coverage";
import {TradeFundsUnavailable} from "./types";
import type {parseSubmit} from "./psbt";

// The SDK also stores swaps and other programs under "arkade". Only the
// seller's exact program has a normal wallet spend and a solo delayed exit.
export const ownedContractTypes=[...walletContractTypes,"arkade"];
export type OwnedType=WalletContractType|"arkade";
let program:string|undefined;
const saleProgram=()=>program??=arkade.stringifyProgram(offlinePairingProgram());

export function isOwnedContract(c:Contract):c is Contract & {type:OwnedType}{
  return isWalletContract(c)||c.type==="arkade"&&c.metadata?.genericallySpendable===true&&
    typeof c.metadata.signingDescriptor==="string"&&c.params.program===saleProgram();
}

// Keep the SDK's flattened constructor arguments in the encrypted journal.
// The executable program always comes from this build, never from a backup.
export function ownedLocator(c:{type:OwnedType;params:Contract["params"]}){
  if(isWalletContract(c))return {owner:walletContractKey(c),params:c.params};
  if(c.type!=="arkade"||c.params.program!==undefined&&c.params.program!==saleProgram())
    throw new TradeValidationError("The sale contract differs from the approved offer.");
  const {program:_,...params}=c.params;
  const sale=ArkadeContractHandler.createScript({...params,program:saleProgram()});
  const owner=sale.functionByName("spend")?.signerKeys[0];
  if(!owner)throw new TradeValidationError("The sale is missing its wallet key.");
  return {sale,owner:hex(owner),params};
}

export async function installSaleCoin(wallet:Wallet,snapshot:Trade,member:TradeMember,restoring=false){
  const d=details(snapshot),active=hex(wallet.operatorPubkey);
  if(!d.offlinePairing||snapshot.state!=="draft"||!(restoring?knownSigner(d.operator,active):d.operator===active)||
    hex(await (await contractSigner(wallet,member.descriptor)).xOnlyPublicKey())!==d.maker.payoutKey)
    throw new TradeValidationError("The sale does not belong to this wallet.");
  // Use the same locally built tree as funding validation. Restoring an
  // address must not need a live operator or silently pick up a new signer.
  const tree=saleCoinContract(snapshot,member),spend=tree.functionByName("spend");
  if(!spend||hex(spend.signerKeys[0])!==d.maker.payoutKey)
    throw new TradeValidationError("The sale contract differs from the approved offer.");
  const params=ArkadeContractHandler.serializeParams({program:tree.program,args:tree.args,...tree.keys});
  const address=tree.address(wallet.network.hrp,tree.keys.operatorKey).encode(),script=hex(tree.pkScript);
  const metadata={genericallySpendable:true,signingDescriptor:member.descriptor};
  const manager=await wallet.getContractManager();
  const row=await manager.createContract({type:"arkade",script,address,params,metadata});
  // The SDK keeps an existing watch row. Re-enrol only an independently
  // reconstructed output, never a generic programmable contract.
  if(row.type!=="arkade"||row.script!==script||row.address!==address||
    row.params.program!==params.program||row.params.args!==params.args||
    row.params.serverKey!==params.serverKey||row.params.emulatorKey!==params.emulatorKey||
    row.params.userKey!==params.userKey)
    throw new TradeValidationError("The saved sale contract differs from the approved offer.");
  if(!isOwnedContract(row)||row.metadata?.signingDescriptor!==member.descriptor)
    await manager.updateContract(row.script,{metadata:{...row.metadata,...metadata}});
  if(row.watch==="retained")await manager.setContractWatchState(row.script,"watched");
  return {address,tapTree:tree.encode(),pkScript:tree.pkScript,vtxoScript:tree};
}

// A later transfer must never consume a different offer's sale coin, even
// though its owner can spend it normally. Never trigger a renewal or pay dust.
export async function saleInputs(wallet:Wallet,snapshot:Trade,amount:number){
  const d=details(snapshot),until=Math.min(Date.now()+30_000,d.latestMatchAt*1000);
  const [available,info]=await Promise.all([
    wallet.getSpendableVtxos({genericallySpendableOnly:true,requireSynced:true,maxSyncAgeMs:0,withRecoverable:false}),
    wallet.getOperatorInfo(),
  ]);
  const candidates=available.filter(c=>!c.assets?.length);
  if(!candidates.length||info.vtxoMaxAmount>=0n&&BigInt(amount)>info.vtxoMaxAmount)return;
  const contracts=await collectContracts(wallet.contractRepository,{script:[...new Set(candidates.map(c=>c.script))]});
  const ordinary=new Set(contracts.filter(isWalletContract).map(c=>c.script));
  // The original draft can have expired. Cover the remaining signed listing
  // window and all subsequent deadlines, including the slowest payment option.
  const now=Date.now(),remaining=d.latestMatchAt-Math.floor(now/1000);
  if(now>=until)return;
  const assess=contributionCoverage({...d,draftExpiresAt:d.latestMatchAt,publicDuration:remaining},
    snapshot.trade_window??0,"publish",amount,undefined);
  try{
    const selected=assess(candidates.filter(c=>ordinary.has(c.script)),now,false,Math.max(330,Number(info.vtxoMinAmount)));
    if("coins" in selected)return {coins:selected.coins,until};
  }catch(error){
    if(!(error instanceof TradeFundsUnavailable))throw error;
  }
}

// The only paid outputs may be our dedicated sale and ordinary wallet change.
// The permission sent to the coordinator covers output zero alone.
export async function checkSaleTransfer(wallet:Wallet,{tx,inputs}:ReturnType<typeof parseSubmit>,script:Uint8Array,amount:number){
  const change=inputs.reduce((sum,input)=>sum+input.value,-BigInt(amount));
  const output=tx.getOutput(0),anchor=tx.getOutput(tx.outputsLength-1);
  if(tx.outputsLength!==(change?3:2)||output.amount!==BigInt(amount)||!output.script||hex(output.script)!==hex(script)||
     anchor.amount!==0n||!anchor.script||hex(anchor.script)!==hex(P2A.script))
    throw new TradeValidationError("The transfer differs from the approved sale.");
  if(!change)return;
  const extra=tx.getOutput(1),pk=hex(extra.script!);
  const [row]=await collectContracts(wallet.contractRepository,{script:pk});
  if(change<330n||extra.amount!==change||!row||!isWalletContract(row)||row.script!==pk||
    hex(walletContractScript(row)!.pkScript)!==pk)
    throw new TradeValidationError("The sale must return all change to this wallet.");
  const descriptor=row.metadata?.signingDescriptor??await identityDescriptor(wallet.identity);
  if(typeof descriptor!=="string"||hex(await (await contractSigner(wallet,descriptor)).xOnlyPublicKey())!==walletContractKey(row))
    throw new TradeValidationError("The sale change belongs to another wallet.");
}
