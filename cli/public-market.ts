// The terminal's anonymous market session has no wallet, profile or command
// dispatcher. The pinned deployment is bound before module initialization.
import {parentPort,workerData} from "node:worker_threads";
import {ed25519} from "@noble/curves/ed25519.js";
import type {components} from "../web/src/api.gen";
import {COORDINATOR,NETWORK,hex,type Snapshot,type Trade} from "../web/src/protocol";
import {channelSessionBytes,CoordinatorChannel,fetchServiceConnection,ServiceError} from "../web/src/service";
import {expiredOffer} from "../web/src/trade/catalog";
import {verifyTradeConsent} from "../web/src/trade/model";
import {offerPolicy} from "../web/src/trade/offer-limits";
import {matchesPaymentFilter} from "../web/src/trade/payment-id";
import {policyView,room,summary} from "./market-view";

type Request={id:number;op:"book"|"offer.show"|"market.policy";args:Record<string,string>};
async function connect(){
  const channel=new CoordinatorChannel(await fetchServiceConnection(workerData.origin));
  const secret=crypto.getRandomValues(new Uint8Array(32));
  const actor=hex(ed25519.getPublicKey(secret));
  channel.bindSession(actor,nonce=>hex(ed25519.sign(channelSessionBytes(nonce,actor,channel.publicKey),secret)),()=>{});
  return {channel,close(){channel.close();secret.fill(0);}};
}
let connection:ReturnType<typeof connect>|undefined;
async function browse({op,args}:Request){
  if(args.role&&args.role!=="buyer"&&args.role!=="seller")throw new Error("Choose buyer or seller.");
  const {channel}=await (connection??=connect().catch(error=>{connection=undefined;throw error;}));
  if(op==="market.policy"){
    const config=await channel.call<components["schemas"]["WalletNetwork"]>("configuration");
    const policy=offerPolicy(config);
    if(config.network!==NETWORK||config.coordinator!==COORDINATOR||!policy)
      throw new Error("Trade policy is unavailable for this deployment.");
    return policyView(policy,args.currency?.toUpperCase());
  }
  // Renew an expired anonymous session only for these two reads.
  for(let retry=0;;retry++){
    await channel.authenticateSession();
    try{
      if(op==="offer.show"){
        const offer=await channel.call<Trade>("listing",{id:args.id});
        if(offer.id!==args.id||offer.state!=="listed")throw new Error("Offer unavailable.");
        verifyTradeConsent(offer);
        return room(offer);
      }
      if(op!=="book")throw Error("Unknown market read.");
      const page=await channel.call<Snapshot>("snapshot",{listed:true,after:args.after});
      const items=page.trades.filter(t=>t.state==="listed"&&!expiredOffer(t)).map(t=>summary(t)).filter(t=>
        (!args.currency||t.currency===args.currency.toUpperCase())&&(!args.role||args.role===t.makerRole)&&
        (!args.method||t.methods?.some(m=>matchesPaymentFilter(m,args.method))));
      return {items,next:page.next};
    }catch(error){
      if(retry||!(error instanceof ServiceError)||error.status!==401)throw error;
    }
  }
}

const port=parentPort!;
port.on("message",async(request:Request|null)=>{
  if(!request){
    const current=await connection?.catch(()=>undefined);
    current?.close();
    process.exit(0);
  }
  const {id}=request;
  try{port.postMessage({id,value:await browse(request)});}
  catch(error){port.postMessage({id,error:error instanceof Error?error.message:"Market unavailable."});}
});
