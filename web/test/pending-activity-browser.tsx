import {fetchRate,fetchWindowPolicies} from "../src/trade/client";
import {useState} from "react";
import {flushSync} from "react-dom";
import {createRoot} from "react-dom/client";
import {OfferWizard} from "../src/trade/OfferWizard";
import {WalletActivity} from "../src/wallet/WalletActivity";
import {walletActivityReader,type ActivityRequest} from "../src/wallet/activity";
import {wallet} from "../src/wallet/client";
import type {OfferPreset} from "../src/trade/presets";
import type {WalletState} from "../src/wallet/types";
import {paymentMethods} from "../src/trade/catalog";
import {offerPresets} from "../src/wallet/storage";
import {deriveKeys,newPhrase} from "../src/wallet/keys";
import "../src/ui/screens.css";

const deferred=()=>{let resolve!:()=>void;return {promise:new Promise<void>(done=>resolve=done),resolve:()=>resolve()};};
const setup=()=>{
 document.body.replaceChildren();
 const host=document.createElement("div");document.body.append(host);return createRoot(host);
};
// Drive production React/read owners at their existing SDK/settings boundaries.
// No financial wallet or transport is initialized; settings use disposable keys.
export async function templateFixture(){
 const root=setup(),original=wallet.service;
 const sample=(account:string):OfferPreset=>({id:account,name:`Original ${account}`,role:"seller",currency:"USD",methods:["ach"],publicDuration:86400,range:false,minimum:"100",maximum:"100",premiumBps:0,window:14400});
 const keys=new Map(["A","B"].map(account=>[account,deriveKeys(newPhrase())]));
 for(const account of keys.keys())await offerPresets(keys.get(account)!,[sample(account)]);
 const stats={reads:0,writes:0,offers:0};
 type Gate=ReturnType<typeof deferred>&{entered:boolean;fail:boolean};
 const gate=():Gate=>({...deferred(),entered:false,fail:false});
 let failed=false,readGate:Gate|undefined,writeGate:Gate|undefined,opening:{left:number;gate:Gate}|undefined,activeAccount="A",session=0;
 const nativeOpen=indexedDB.open.bind(indexedDB);
 indexedDB.open=(...args:Parameters<typeof indexedDB.open>)=>{
  const req=nativeOpen(...args),held=opening;
  if(held&&args[0]==="arket.v3.mutinynet:arket-local-v1.vault"&&--held.left===0){
   opening=undefined;
   Object.defineProperty(req,"onsuccess",{set(callback){req.addEventListener("success",event=>{held.gate.entered=true;void held.gate.promise.then(()=>callback.call(req,event));});}});
  }
  return req;
 };
 const stores=new Map<string,(values?:OfferPreset[])=>Promise<OfferPreset[]>>();
 for(const account of ["A","B"])stores.set(account,async values=>{
  const token=session,held=values?writeGate:readGate;
  if(values){stats.writes++;writeGate=undefined;}else{stats.reads++;readGate=undefined;if(failed){failed=false;throw Error("Fixture database unavailable");}}
  if(held)opening={left:2,gate:held};
  return offerPresets(keys.get(account)!,values,()=>{
   if(activeAccount!==account||session!==token)throw Error("Wallet session changed.");
   if(values&&held?.entered&&held.fail)throw Error("Fixture save refused before transaction admission.");
  });
 });
 wallet.service=async(operation,payload)=>{
  const result=operation==="configuration"?{fundingWindows:{instant:{choices:[7200,9000,10800],default:9000},other:{choices:[7200,10800,14400,18000,21600,25200,28800],default:10800}},paymentWindows:paymentMethods.map(m=>({method:m.id,class:m.class==="instant"?"instant":m.class==="slow"?"slow":"regular",min:14400,default:86400,ceil:172800}))}:
   operation==="rates"?{currency:(payload as {currency:string}).currency,rate:"100000",source:"Yadio",as_of:new Date().toISOString(),signature:"0".repeat(128)}:undefined;
  if(!result)throw Error("Unexpected fixture service call");
  return {protocol:"arket.service.v1",network:"mutinynet",service:"fixture",id:"fixture",operation,digest:"",status:200,payload:JSON.stringify(result)} as Awaited<ReturnType<typeof wallet.service>>;
 };
 let show!:(account:string,open:boolean)=>void;
 function Screen(){const [scope,setScope]=useState({account:"A",open:false,draft:0});show=(account,open)=>{if(activeAccount!==account){activeAccount=account;session++;}setScope(old=>({...old,account,open}));};
  return <OfferWizard readRate={fetchRate} readPolicy={fetchWindowPolicies} key={`${scope.account}:${scope.draft}`} {...scope} presetStore={stores.get(scope.account)} creating={false} error="" onCreate={async()=>{stats.offers++;setScope(old=>({...old,open:false,draft:old.draft+1}));}} onClose={()=>show(scope.account,false)}/>;
 }
 flushSync(()=>root.render(<Screen/>));
 return {stats,saved:(account:string)=>offerPresets(keys.get(account)!),failRead:()=>{failed=true;},holdRead:()=>readGate=gate(),holdWrite:(fail=false)=>{writeGate=gate();writeGate.fail=fail;return writeGate;},
  show:(account="A",open=true)=>flushSync(()=>show(account,open)),close:()=>{session++;root.unmount();wallet.service=original;indexedDB.open=nativeOpen;}};
}

export async function pendingActivityFixture(){
 const root=setup(),original=wallet.activity,stats={storage:0,provider:0,notices:0,financial:0};
 const input={txid:"b".repeat(64),vout:0,script:"51",spender:"c".repeat(64)},spend={id:"a".repeat(64),trade:"fixture",inputs:[input]};
 let gate=deferred(),fail=false,settled=false,active:ReturnType<typeof walletActivityReader>,update!:(account?:string)=>void,account="A";
 const create=(owner:string)=>{
  const history={read:async()=>[{key:{arkTxid:(owner==="A"?"d":"e").repeat(64)},type:"RECEIVED",amount:owner==="A"?1234:4321,createdAt:1000,settled:false}],invalidate(){},withdrawals:[],lightning:undefined} as any;
  const source={walletRepository:{async getVtxosForScriptPage(){stats.storage++;return {items:[]};}},indexerProvider:{async getVtxos(){stats.provider++;const held=gate;await held.promise;if(fail)throw Error("Indexer unavailable");return {vtxos:settled?[{...input,value:5000,isSpent:true,spentBy:input.spender}]:[]};}}} as any;
  const reader=walletActivityReader(owner,history,()=>({operations:[]}),source,()=>{if(active===reader){stats.notices++;update();}});return reader;
 };
 active=create(account);
 wallet.activity=async(request:ActivityRequest)=>({activity:await active.read({...request,tradeTxids:[spend.id],tradeSpends:[spend]})});
 function Screen(){const [state,setState]=useState({accountID:account,connected:true,status:"unlocked",activityRevision:0} as WalletState);
  update=(next?:string)=>setState(old=>next?{...old,accountID:next,activityRevision:0}:{...old,activityRevision:(old.activityRevision??0)+1});
  return <WalletActivity key={state.accountID} state={state} visible openWallet={()=>{stats.financial++;}} onSettings={()=>{}}/>;
 }
 flushSync(()=>root.render(<Screen/>));
 return {stats,release:(error=false)=>{fail=error;gate.resolve();},
  hint:()=>flushSync(()=>update()),settle:()=>{fail=false;settled=true;return active.tradeHint(input.script);},
  replace:()=>{active.close();account="B";gate=deferred();fail=false;settled=false;active=create(account);flushSync(()=>update(account));},
  close:()=>{active.close();gate.resolve();root.unmount();wallet.activity=original;}};
}
