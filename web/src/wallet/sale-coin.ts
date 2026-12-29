import {
  arkade, ArkadeContractHandler, contractSigner, isWalletContract, walletContractKey,
  walletContractTypes, type Contract, type Wallet, type WalletContractType,
} from "@arkade-os/sdk";
import {hex,TradeValidationError,type Trade} from "../protocol";
import {knownSigner} from "../deployment";
import {details,type TradeMember} from "../trade/model";
import {saleCoinContract,offlinePairingProgram} from "./offline-pairing-contract";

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
