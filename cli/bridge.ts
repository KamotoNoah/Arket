// Browser-side entry. This is bundled locally, never served by the coordinator.
// Expose only the selected views, never raw WalletReply or WalletState.
import {TxType} from "@arkade-os/sdk";
import {subscribeWallet,wallet} from "../web/src/wallet/client";
import {payer,recipientArk,recipientInvoice} from "../web/src/wallet/lnurl-payer";
import {executorMaxFeeSats,FinancialPending,receivingFee,WalletStorageError,type LightningDetails} from "../web/src/wallet/types";
import {market} from "./market";
import {takeRecoveries} from "./market-view";
import {waitForTrade} from "./trade-wait";
import {history} from "./history";

type Args=Record<string,string>;
const state=wallet.snapshot;
function incoming(receipt:LightningDetails["lightning"]){
  return receipt?.invoice?{...receipt,fee:receivingFee(receipt)??null}:receipt;
}
function status(){
  const s=state();
  return {status:s.status,connected:s.connected,preparation:s.preparation,
    discoveryRequired:s.discoveryRequired,marketRecoveryRequired:s.marketRecoveryRequired,
    pendingOperations:s.financialRecovery?.unresolved,ordinaryCheckNeeded:s.ordinaryCheckNeeded,
    standing:s.standing,backup:s.backupSync?.phase,takeRecoveries:takeRecoveries(s)};
}
async function bitcoinDeposits(){
  const {deposits}=await wallet.bitcoinDeposits();
  if(!deposits)throw Error("Bitcoin deposits unavailable.");
  return {deposits,pendingSats:String(deposits.reduce((sum,d)=>sum+BigInt(d.value),0n)),
    confirmedSats:String(deposits.reduce((sum,d)=>d.confirmed?sum+BigInt(d.value):sum,0n))};
}
function balance(){
  const s=state();
  const {availableSats,totalSats,reservedSats,recoverableSats,pendingRecoverySats,renewalSats}=s;
  return {availableSats,totalSats,reservedSats,recoverableSats,pendingRecoverySats,renewalSats,
    lightning:{enabled:s.lightningEnabled,receive:s.lightning?.phase,send:s.lightningSend?.phase},
    bitcoin:{enabled:s.boardingEnabled,conversionEnabled:s.receivingEnabled,pendingSats:s.receiving?.pendingSats,
      conversion:s.conversion?.phase,withdrawal:s.withdrawal?.phase}};
}
// The worker acknowledges some requests before it has finished submitting them.
// Keep a one-shot session alive until a result or a resumable state is available.
async function submitted(key:"conversion"|"withdrawal"|"lightningSend"|"renewal"){
  const until=performance.now()+90_000;
  while(true){
    const current=state()[key];
    if(!current)throw Error("Outcome unknown. Check status and history before repeating this action.");
    if(current.phase==="review"&&"review" in current&&current.review)
      return {review:current.review,bind:{quote:current.review.id}};
    if(!["running","funding","backup","quoting"].includes(current.phase))return current;
    if(performance.now()>=until)return {...current,pending:true,notice:"Check status and history before repeating this action."};
    await new Promise(resolve=>setTimeout(resolve,150));
  }
}
let waiting:AbortController|undefined;
async function operation(op:string,a:Args):Promise<unknown>{
  const confirm=a.confirm==="true";
  switch(op){
    case "wallet.status":
      if(a.refresh==="true"&&state().status==="unlocked")await wallet.prepare(true);
      return status();
    case "generate":return (await wallet.create()).phrase;
    case "protect":await wallet.protect(a.password);return state().accountID;
    case "import":await wallet.restore(a.phrase,a.password);return state().accountID;
    case "unlock":await wallet.unlock(a.password);return status();
    case "lock":wallet.lock();return status();
    case "trade.wait":{
      if(waiting)throw Error("A trade wait is already active.");
      const session=state().sessionActor;
      if(!session)throw Error("Unlock a wallet first.");
      const controller=waiting=new AbortController();
      const stop=subscribeWallet(()=>{
        if(state().sessionActor!==session)controller.abort(Error("Wallet session changed."));
      });
      try{return await waitForTrade(a,session,controller.signal);}
      finally{stop();waiting=undefined;}
    }
    case "waitForLock":
      if(state().status!=="unlocked")return;
      return new Promise<void>(resolve=>{
        const stop=subscribeWallet(()=>{
          if(state().status==="unlocked")return;
          stop();resolve();
        });
      });
  }
  if(op==="trades"||/^(trade|offer)\./.test(op))return market(op,a,state);
  if(state().status!=="unlocked")throw Error("Unlock the selected wallet first.");
  if(a.amount&&(!/^[1-9][0-9]*$/.test(a.amount)||!Number.isSafeInteger(Number(a.amount))))throw Error("Use a positive whole number of sats.");
  if(op==="wallet.recover"){
    const relays=state().relays??(await wallet.prepare(),state().relays);
    if(!relays?.length)throw Error("No backup relays are configured.");
    if(!confirm)return {review:{restoreFrom:relays},bind:{sources:JSON.stringify(relays)}};
    if(JSON.stringify(relays)!==a.sources)throw Error("Recovery locations changed. Review again.");
    await wallet.recovery(relays);
    return status();
  }
  await wallet.prepare(true);
  const s=state();
  if(!s.connected||s.preparation?.phase==="paused"){
    if(op==="balance"&&s.totalSats!==undefined)return {...balance(),partial:true,...status()};
    throw Error(s.preparation?.message??"Could not refresh wallet. Check your connection and coordinator.");
  }
  switch(op){
    case "balance":{
      if(!s.boardingEnabled||s.receivingEnabled===undefined)return {...balance(),...status()};
      try{
        const {pendingSats,confirmedSats}=await bitcoinDeposits();
        const b=balance();
        return {...b,...status(),bitcoin:{...b.bitcoin,pendingSats,confirmedSats}};
      }catch{
        return {...balance(),...status(),partial:true,notice:"Could not refresh Bitcoin deposits."};
      }
    }
    case "history":return history(s,a.before);
    case "receive":
      if(!s.address)throw Error("Receiving address unavailable.");
      return {address:s.address};
    case "send":{
      // Confirmation consumes the reviewed address, never a second callback.
      const address=confirm?a.toArk??a.address:a.address;
      const {destinations}=await wallet.destination(address);
      const destination=destinations?.length===1?destinations[0]:undefined;
      if(!confirm&&destination?.lnurl&&!/^bitcoin:/i.test(address.trim())){
        try{
          const payment=await wallet.reviewLnurlArk(await recipientArk(await payer.resolve(destination.address),Number(a.amount)));
          return {review:{recipient:a.address,to:payment.address,sendSats:payment.amount,fee:0},
            bind:{toArk:payment.address,...payment.expiresAt!==undefined&&{expiresAt:String(payment.expiresAt)}}};
        }catch{throw Error("Could not obtain a matching Ark destination. Use an Ark address or choose lightning pay.");}
      }
      if(destination?.rail!=="ark"||destination.address!==address)throw Error("Use a plain Ark address or a compatible Lightning address or LNURL.");
      if(!confirm)return {review:{sendSats:a.amount,to:a.address},bind:{}};
      const payment=(await wallet.send(address,a.amount,a.expiresAt===undefined?undefined:Number(a.expiresAt))).state?.payment;
      if(!payment)throw Error("Payment outcome unknown. Check history before sending again.");
      return payment;
    }
    case "payment":{
      const id=a.id??s.payment?.id;
      if(id&&s.payment?.id===id)return (await wallet.checkPayment(id)).state?.payment;
      if(id&&s.accountID){
        // Ask for a row update by identity so older receipts work beyond page one.
        const {activity}=await wallet.activity({account:s.accountID,refresh:true,ids:[id+":"+TxType.TxSent]});
        const row=activity&&[...activity.items,...activity.updates].find(r=>r.txid===id&&r.kind==="Ark transfer"&&r.direction==="out");
        if(row)return {id,amount:String(row.amount),observed:row.status==="observed",createdAt:row.createdAt};
      }
      return {id,pending:s.ordinaryCheckNeeded,unknown:!!id||s.ordinaryOutcomeUnknown,
        check:"Check history and use wallet check-payments for unresolved transfers before sending again."};
    }
    case "wallet.check-payments":
      if(!confirm)return {review:{effect:"Check and finalize pending Ark payments from saved inputs."},bind:{}};
      await wallet.recoverOrdinary();
      return status();
    case "wallet.renew":
      if(!confirm)return {review:{renewSats:s.renewalSats},bind:{renewSats:s.renewalSats??""}};
      if(a.renewSats!==(s.renewalSats??""))throw Error("Renewal amount changed. Review again.");
      await wallet.renew();
      return submitted("renewal");
    case "lightning.lnurl":{
      if(!confirm)return {review:{enable:"Register a reusable Lightning receiving code with Arkade Money"},bind:{}};
      const {receiverLnurl}=await wallet.receiveLightning(undefined,undefined,true);
      if(!receiverLnurl)throw Error("No Lightning receiving code is available.");
      return {lnurl:receiverLnurl};
    }
    case "lightning.receive":{
      if(!confirm)return {review:{requestSats:a.amount},bind:{}};
      const receipt=(await wallet.receiveLightning(a.amount)).state?.lightning;
      if(!receipt?.invoice)throw Error(receipt?.error??"Invoice unavailable.");
      return incoming(receipt);
    }
    case "lightning.pay":{
      if(confirm){
        await wallet.payLightning(a.quote);
        return submitted("lightningSend");
      }
      const target=(await wallet.destination(a.invoice)).destinations?.find(d=>d.rail==="lightning");
      if(!target)throw Error("Use a Lightning invoice or address.");
      if(target.lnurl&&!a.amount)throw Error("Enter the amount in sats for this Lightning address.");
      if(!target.lnurl&&a.amount&&a.amount!==target.amount)throw Error("The invoice and requested amount differ.");
      let invoice=target.address;
      if(target.lnurl){
        try{invoice=await recipientInvoice(await payer.resolve(target.address),Number(a.amount));}
        catch{throw Error("Could not obtain a matching invoice for this Lightning address and amount.");}
      }
      const quote=(await wallet.quoteLightning(invoice,target.lnurl?target.address:undefined)).state?.lightningSend;
      if(!quote?.id||quote.phase!=="review")throw Error(quote?.error??"No valid quote. Check lightning status.");
      return {review:{recipient:quote.target,invoice:quote.invoice,amount:quote.amount,fundAmount:quote.fundAmount,fee:quote.fundAmount&&quote.amount?quote.fundAmount-quote.amount:undefined,validUntil:quote.validUntil},bind:{quote:quote.id}};
    }
    case "lightning.status":
      if(!a.id)return {enabled:s.lightningEnabled,lightning:incoming(s.lightning),lightningSend:s.lightningSend};
      if(a.id.startsWith("lnurl:")){
        if(s.lightning?.id!==a.id)throw Error("This invoice was issued in another session. Check incoming Ark transfers in history.");
        return {lightning:incoming(s.lightning)};
      }
      const details=(await wallet.lightningDetails(a.id)).lightningDetails;
      return details&&{...details,lightning:incoming(details.lightning)};
    case "bitcoin.pause":
      if(!confirm)return {review:{pause:"Automatic conversion in this wallet. Existing offline addresses keep their terms."},bind:{}};
      return (await wallet.receiveBitcoin(false)).state?.receiving;
    case "bitcoin.receive":
      if(a.offline==="true"){
        if(!s.executorURL||!s.boardingEnabled)throw Error("Offline Bitcoin deposits are unavailable.");
        if(!s.delegationEnabled)throw Error("Enable wallet renewal before requesting an offline address.");
        if(s.receivingEnabled===false)throw Error("Run bitcoin receive to resume conversion first.");
        if(!confirm)return {review:{enable:"Allow the Ark operator to convert deposits sent to a separate address while offline. This address keeps its terms even if you pause conversion.",
          ...(s.receivingEnabled===undefined&&{regularAddress:"Also enable automatic zero-fee conversion while open."}),
          maxFeeSatsPerDeposit:executorMaxFeeSats},bind:{}};
        if(s.receivingEnabled===undefined)await wallet.receiveBitcoin();
        const {offlineAddress}=await wallet.offlineDeposit();
        if(!offlineAddress)throw Error("Offline address unavailable.");
        return {address:offlineAddress,maxFeeSatsPerDeposit:executorMaxFeeSats};
      }
      if(!confirm)return {review:{enable:"Bitcoin deposits with automatic zero-fee conversion to Ark"},bind:{}};
      return (await wallet.receiveBitcoin(true)).state?.receiving;
    case "bitcoin.convert":{
      if(confirm){
        await wallet.conversion("send",a.quote);
        return submitted("conversion");
      }
      const quote=(await wallet.conversion("review")).state?.conversion?.review;
      if(!quote)throw Error("No confirmed deposits are ready for conversion.");
      return {review:quote,bind:{quote:quote.id}};
    }
    case "bitcoin.withdraw":{
      if(confirm){
        await wallet.withdrawal({action:"send",id:a.quote});
        return submitted("withdrawal");
      }
      const quote=(await wallet.withdrawal({action:"review",amount:a.amount,address:a.address})).state?.withdrawal?.review;
      if(!quote)throw Error("No withdrawal quote available.");
      return {review:quote,bind:{quote:quote.id}};
    }
    case "bitcoin.status":{
      if(a.id)return (await wallet.withdrawal({action:"check",id:a.id})).state?.withdrawal;
      const fresh=s.boardingEnabled?await bitcoinDeposits():undefined;
      const {receiving,conversion,withdrawal}=state();
      return {enabled:s.boardingEnabled,conversionEnabled:s.receivingEnabled,receiving:{...receiving,...fresh},
        conversion,withdrawal};
    }
    default:throw Error("Unknown operation.");
  }
}
declare global{
  interface Window{
    arketReady:()=>boolean;
    arketCancelWait:()=>void;
    arketTerminal:(op:string,args:Args)=>Promise<{value?:unknown;error?:string;code?:string}>;
  }
}
window.arketReady=()=>state().status!=="loading";
window.arketCancelWait=()=>waiting?.abort();
window.arketTerminal=async(op,args)=>{
  try{
    const issue=state().openingIssue;
    if(issue&&op!=="lock"){
      if(issue==="worker")return {code:"BROWSER_UNAVAILABLE",error:"Could not start the wallet worker. Restart the command."};
      throw new WalletStorageError(issue);
    }
    const value=await operation(op,args);
    return {value:value??{status:"Check wallet status and history for the outcome."}};
  }catch(error){
    // Keep browser call stacks, request bodies and Playwright metadata local.
    const message=error instanceof Error?error.message:"Could not complete the operation.";
    if(error instanceof WalletStorageError)
      return {code:error.issue==="full"?"STORAGE_FULL":"WALLET_STORAGE_UNAVAILABLE",error:message};
    if(message==="Failed to fetch")return {code:"SERVICE_UNAVAILABLE",error:"Could not reach the service. Check the coordinator at "+location.origin+" and your connection."};
    if(error instanceof FinancialPending)return {code:"OPERATION_PENDING",error:"Pending. Check the saved operation before retrying. "+message};
    return {error:message};
  }
};
