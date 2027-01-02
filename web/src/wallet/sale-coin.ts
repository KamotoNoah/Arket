import {
  arkade, ArkadeContractHandler, contractSigner, isWalletContract, walletContractKey,
  collectContracts, identityDescriptor, deriveDescriptorLeafPubKey, P2A, walletContractScript, walletContractTypes,
  type Contract, type Wallet, type WalletContractType, type VirtualCoin,
} from "@arkade-os/sdk";
import {hex,TradeValidationError,type Trade} from "../protocol";
import {knownSigner} from "../deployment";
import {details,type TradeMember} from "../trade/model";
import {spendableSaleSats} from "../trade/terms";
import {saleCoinContract,offlinePairingProgram,pairingTree} from "./offline-pairing-contract";
import {contributionCoverage} from "./contribution-coverage";
import {TradeFundsUnavailable} from "./types";
import {financialPSBT,type parseSubmit} from "./psbt";
import type {FinancialJournal,SharedSale} from "./financial";

// The SDK also stores swaps and other programs under "arkade". Only the
// seller's exact program has a normal wallet spend and a solo delayed exit.
export const ownedContractTypes=[...walletContractTypes,"arkade"];
export type OwnedType=WalletContractType|"arkade";
let program:string|undefined,jointProgram:string|undefined;
function saleProgram(joint=false){
  if(joint)return jointProgram??=arkade.stringifyProgram(offlinePairingProgram(true,true));
  return program??=arkade.stringifyProgram(offlinePairingProgram());
}

export function isOwnedContract(c:Contract):c is Contract & {type:OwnedType}{
  return isWalletContract(c)||c.type==="arkade"&&c.metadata?.genericallySpendable===true&&
    typeof c.metadata.signingDescriptor==="string"&&(c.params.program===saleProgram(true)||c.params.program===saleProgram());
}

// Keep the SDK's flattened constructor arguments in the encrypted journal.
// The executable program always comes from this build, never from a backup.
export function ownedLocator(c:{type:OwnedType;params:Contract["params"]}){
  if(isWalletContract(c))return {owner:walletContractKey(c),params:c.params};
  const {program,saleJoint,...args}=c.params;
  const joint=program===undefined?saleJoint==="1":program===saleProgram(true);
  if(c.type!=="arkade"||saleJoint!==undefined&&(saleJoint!=="1"||program!==undefined)||
     program!==undefined&&program!==saleProgram(joint))
    throw new TradeValidationError("The sale contract differs from the approved offer.");
  const sale=ArkadeContractHandler.createScript({...args,program:saleProgram(joint)});
  const owner=sale.functionByName("spend")?.signerKeys[0];
  if(!owner)throw new TradeValidationError("The sale is missing its wallet key.");
  return {sale,owner:hex(owner),params:joint?{...args,saleJoint:"1"}:args};
}

export async function installSaleCoin(wallet:Wallet,snapshot:Trade,member:TradeMember,restoring=false,shared?:SharedSale){
  const d=details(snapshot),active=hex(wallet.operatorPubkey);
  const source=shared&&checkSharedSale(snapshot,shared);
  const descriptor=shared?.descriptor??member.descriptor,owner=source?.owner??d.maker.payoutKey;
  if(!d.offlinePairing||snapshot.state!=="draft"||!(restoring?knownSigner(d.operator,active):d.operator===active)||
    hex(await (await contractSigner(wallet,descriptor)).xOnlyPublicKey())!==owner)
    throw new TradeValidationError("The sale does not belong to this wallet.");
  // Use the same locally built tree as funding validation. Restoring an
  // address must not need a live operator or silently pick up a new signer.
  const tree=source?.tree??saleCoinContract(snapshot,member),spend=tree.functionByName("spend");
  if(!spend||hex(spend.signerKeys[0])!==owner)
    throw new TradeValidationError("The sale contract differs from the approved offer.");
  const params=ArkadeContractHandler.serializeParams({program:tree.program,args:tree.args,...tree.keys});
  const address=tree.address(wallet.network.hrp,tree.keys.operatorKey).encode(),script=hex(tree.pkScript);
  const metadata={genericallySpendable:true,signingDescriptor:descriptor};
  const manager=await wallet.getContractManager();
  const row=await manager.createContract({type:"arkade",script,address,params,metadata});
  // The SDK keeps an existing watch row. Re-enrol only an independently
  // reconstructed output, never a generic programmable contract.
  if(row.type!=="arkade"||row.script!==script||row.address!==address||
    row.params.program!==params.program||row.params.args!==params.args||
    row.params.serverKey!==params.serverKey||row.params.emulatorKey!==params.emulatorKey||
    row.params.userKey!==params.userKey)
    throw new TradeValidationError("The saved sale contract differs from the approved offer.");
  if(!isOwnedContract(row)||row.metadata?.signingDescriptor!==descriptor)
    await manager.updateContract(row.script,{metadata:{...row.metadata,...metadata}});
  if(row.watch==="retained")await manager.setContractWatchState(row.script,"watched");
  return {address,tapTree:tree.encode(),pkScript:tree.pkScript,vtxoScript:tree};
}

// The parent and HD locator are private recovery data. Rebuild its script for
// this deployment and the receiving offer, including the pinned operator.
export function checkSharedSale(snapshot:Trade,shared:SharedSale){
  const d=details(snapshot),limit=d.offlinePairing?.limitSats;
  const invalid=()=>new TradeValidationError("The shared sale differs from the approved funds.");
  if(!limit||snapshot.maker_role!=="seller"||snapshot.state!=="draft"||!shared||
     Object.keys(shared).length!==3||typeof shared.descriptor!=="string"||shared.vout!==0&&shared.vout!==1)
    throw invalid();
  const parent=financialPSBT(shared.signedArkTx),output=parent.getOutput(shared.vout);
  const owner=hex(deriveDescriptorLeafPubKey(shared.descriptor));
  // Sharing preserves the source's original fill leaf, even across an
  // upgrade. Derive it from the exact output, never the receiving offer.
  let joint=!!d.offlinePairing?.joint;
  let tree=pairingTree(owner,d.arbiter,d.operator,d.delay,joint,true);
  if(output?.script&&hex(output.script)!==hex(tree.pkScript)){
    joint=!joint;
    tree=pairingTree(owner,d.arbiter,d.operator,d.delay,joint,true);
  }
  if(owner===d.maker.payoutKey||owner===d.maker.key||owner===d.operator||owner===d.arbiter||
      !output?.script||hex(output.script)!==hex(tree.pkScript)||output.amount===undefined||
      output.amount<spendableSaleSats(limit)||output.amount>21_000_000n*100_000_000n)
    throw invalid();
  return {parent,owner,value:Number(output.amount),tree,joint:joint?true as const:undefined};
}

type SaleCoin=VirtualCoin & {operatorKeyTweaks?:Uint8Array[]};

// A bundled parent is already in the encrypted journal. Activation transfers
// use ordinary SDK dispatch and need one exact lookup on their first reuse.
async function saleParent(wallet:Wallet,journal:FinancialJournal,snapshot:Trade,coin:SaleCoin,descriptor:string,deferred:boolean){
  const direct=journal.operations.get(coin.txid);
  let transfer=false;
  for(const operation of direct?[direct]:journal.operations.values()){
    if(operation.status!=="observed")continue;
    const record=operation.stages.get("submit");
    if(record?.stage!=="submit"||!record.funding?.offlinePairing)continue;
    const {snapshot:offer,member,sharedSale,offlinePairing}=record.funding;
    if(offer.maker_role!=="seller"||offer.id===snapshot.id)continue;
    // Another still-active listing can retain the exact parent after its
    // original offer has expired and left the active journal.
    if(sharedSale?.descriptor===descriptor&&sharedSale.vout===coin.vout&&financialPSBT(sharedSale.signedArkTx).id===coin.txid)
      return sharedSale.signedArkTx;
    if(member.descriptor!==descriptor||spendableSaleSats(offlinePairing.limitSats)!==BigInt(coin.value)||
       hex(saleCoinContract(offer,member).pkScript)!==coin.script)continue;
    if(coin.vout===1&&operation.id===coin.txid)return record.request.signedArkTx;
    if(coin.vout===0)transfer=true;
  }
  if(!transfer)return;
  const {txs,page}=await wallet.indexerProvider.getVirtualTxs([coin.txid]);
  // An unindexed top-up cannot back this publication. Leave the existing
  // background activation retry in charge of checking it again.
  if(!deferred&&txs.length===0&&(!page||page.current>=page.total))return;
  if(txs.length!==1||page&&page.current<page.total)throw new TradeValidationError("The shared sale transfer is unavailable.");
  return txs[0];
}

// A published sale stays spendable by its owner. A new automated allocation
// can reuse it as-is but must never spend it to create another sale or bond.
export async function saleSources<T extends SaleCoin>(wallet:Wallet,coins:T[],deferred=false){
  const inspect=deferred?coins:coins.filter(c=>c.operatorKeyTweaks?.length);
  const rows=inspect.length?await collectContracts(wallet.contractRepository,{script:[...new Set(inspect.map(c=>c.script))]}):[];
  const contracts=new Map(rows.map(row=>[row.script,row]));
  const ordinary=inspect.length?coins.filter(c=>{
    const row=contracts.get(c.script);
    return row?isWalletContract(row):!deferred&&!c.operatorKeyTweaks?.length;
  }):coins;
  async function share(snapshot:Trade,journal:FinancialJournal,amount:number,assess:ReturnType<typeof contributionCoverage>){
    const eligible=inspect.filter(c=>c.value>=amount&&(c.vout===0||c.vout===1)&&!c.assets?.length);
    for(const coin of eligible.sort((a,b)=>a.value-b.value)){
      const row=contracts.get(coin.script);
      if(row?.type!=="arkade"||!isOwnedContract(row)||wallet.isVtxoReserved(coin))continue;
      try{assess([coin],Date.now(),false);}
      catch(error){if(error instanceof TradeFundsUnavailable)continue;throw error;}
      const descriptor=row.metadata!.signingDescriptor as string;
      const signedArkTx=await saleParent(wallet,journal,snapshot,coin,descriptor,deferred);
      if(!signedArkTx)continue;
      const shared:SharedSale={signedArkTx,vout:coin.vout as 0|1,descriptor};
      const {parent,value,tree}=checkSharedSale(snapshot,shared);
      if(parent.id!==coin.txid||value!==coin.value||hex(tree.pkScript)!==coin.script)
        throw new TradeValidationError("The sale transfer differs from the observed wallet funds.");
      return shared;
    }
  }
  return {ordinary,share};
}

// Prefer independent funds. Only reuse an existing sale if a fresh transfer
// would need a sibling's funds, a renewal or a fee.
export async function saleInputs(wallet:Wallet,snapshot:Trade,amount:number,journal:FinancialJournal,sold?:ReadonlyMap<string,unknown>){
  const d=details(snapshot),until=Math.min(Date.now()+30_000,d.latestMatchAt*1000);
  const [available,info]=await Promise.all([
    wallet.getSpendableVtxos({genericallySpendableOnly:true,requireSynced:true,maxSyncAgeMs:0,withRecoverable:false}),
    wallet.getOperatorInfo(),
  ]);
  // An offer can settle before the wallet indexer marks its sale input spent.
  const candidates=available.filter(c=>!c.assets?.length&&!sold?.has(c.txid+":"+c.vout));
  if(!candidates.length||info.vtxoMaxAmount>=0n&&BigInt(amount)>info.vtxoMaxAmount)return;
  const {ordinary,share}=await saleSources(wallet,candidates,true);
  // The original draft can have expired. Cover the remaining signed listing
  // window and all subsequent deadlines, including the slowest payment option.
  const now=Date.now(),remaining=d.latestMatchAt-Math.floor(now/1000);
  if(now>=until)return;
  const assess=contributionCoverage({...d,draftExpiresAt:d.latestMatchAt,publicDuration:remaining},
    snapshot.trade_window??0,"publish",amount,undefined);
  try{
    const selected=assess(ordinary,now,false,Math.max(330,Number(info.vtxoMinAmount)));
    if("coins" in selected)return {coins:selected.coins,until};
  }catch(error){
    if(!(error instanceof TradeFundsUnavailable))throw error;
  }
  const shared=await share(snapshot,journal,amount,assess);
  if(shared)return {shared,until};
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
