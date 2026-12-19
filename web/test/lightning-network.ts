import {ArkAddress} from "@arkade-os/sdk";
import type {BrowserContext} from "@playwright/test";
import {randomBytes,createHash} from "node:crypto";
import {finalizeEvent,type Event} from "nostr-tools/pure";
import {encrypt,decrypt,getConversationKey} from "nostr-tools/nip44";
import {boardingFixture} from "./boarding-fixture";
import {lightningSolver,fixtureInvoice} from "./lightning-fixture";
import {lightningInvoice} from "../src/wallet/invoice";
import {relayFixture} from "./relay-fixture";

export async function lightningNetwork(beforeArkFinalize?:()=>Promise<void>){
  const a=await relayFixture(),b=await relayFixture(),solverRelay=await relayFixture(),operator=await boardingFixture({recoveryRelays:[a.url,b.url],beforeArkFinalize});
  const solver=await lightningSolver(operator.info.signerPubkey.slice(2),Number(operator.info.unilateralExitDelay));
  const host="https://lnurl.mutinynet.arkade.sh";
  const invoices=new Map<string,{invoice:string;address:string;net:number;preimage:string;paid:boolean}>();
  let quotes=0,registryReads=0;let refusal:Record<string,unknown>|undefined;const errors:string[]=[];
  const traffic:Record<string,{requests:number;requestBytes:number;responseBytes:number;httpMs:number}>={};
  const measured=new Set<Promise<void>>();
  solverRelay.changes.on("event",(event:Event)=>{void (async()=>{
    if(event.kind!==24859 || event.pubkey===solver.pubkey || !event.tags.some(t=>t[0]==="p"&&t[1]===solver.pubkey))return;
    const conversation=getConversationKey(solver.secretKey,event.pubkey),payload=JSON.parse(decrypt(event.content,conversation));
    if(payload.type!=="rfq_request")return;
    quotes++;const quote=refusal?{v:1,type:"rfq_refusal",rfq_id:payload.rfq_id,...refusal}:await solver.transport.requestQuote(payload);
    solverRelay.publish(finalizeEvent({kind:24859,created_at:Math.floor(Date.now()/1000),tags:[["p",event.pubkey]],content:encrypt(JSON.stringify(quote),conversation)},solver.secretKey));
  })().catch(()=>{errors.push("fixture RFQ failed");});});
  return {...operator,a,b,solver,solverRelay,errors,invoices,refuse:(value?:Record<string,unknown>)=>{refusal=value;},quotes:()=>quotes,registryReads:()=>registryReads,
    async metrics(){await Promise.allSettled([...measured]);return {traffic,quotes,registryReads};},
    async routes(context:BrowserContext){
      let receiverAddress="";
      await context.route(host+"/**",route=>{
        const request=route.request(),url=new URL(request.url());
        const headers={"access-control-allow-origin":"*","access-control-allow-headers":"authorization,content-type","access-control-allow-methods":"GET,POST"};
        const json=(value:unknown)=>route.fulfill({headers,json:value});
        if(request.method()==="OPTIONS")return route.fulfill({headers,status:204});
        if(url.pathname==="/lnurl/address")return json(request.method()==="GET"?[]:{handle:"fixture",sessionLnurl:"fixture"});
        if(url.pathname==="/lnurl/domain")return json({allocationModes:["session"],requireApiKey:false});
        if(url.pathname==="/lnurl/address/fixture/arkade"){receiverAddress=request.postDataJSON().arkadeAddress;return json({});}
        if(url.pathname.startsWith("/lnurl/"))return json({tag:"payRequest",callback:host+"/callback",minSendable:330000,maxSendable:100000000,metadata:"[]"});
        if(url.pathname==="/callback"&&receiverAddress){
          const amount=Number(url.searchParams.get("amount"))/1000,preimage=randomBytes(32),hash=createHash("sha256").update(preimage).digest("hex");
          const invoice=fixtureInvoice(hash,amount),net=amount-100;
          invoices.set(hash,{invoice,address:receiverAddress,net,preimage:preimage.toString("hex"),paid:false});
          return json({pr:invoice,verify:host+"/verify/"+hash,paymentQuote:{receive:{amount:String(net*1000),unit:"msat"}},routes:[]});
        }
        const saved=invoices.get(url.pathname.replace(/^\/verify\//,""));
        if(saved)return json({pr:saved.invoice,settled:saved.paid,preimage:saved.paid?saved.preimage:null});
        return route.abort();
      });
      context.on("requestfinished",request=>{
        const url=new URL(request.url());
        const subsystem=url.pathname.startsWith("/api/")?"coordinator":url.pathname.includes("/bitcoin")?"bitcoin":
          url.hostname==="arkade-os.github.io"?"solver registry":url.pathname.includes("/v1/")?"SDK provider":undefined;
        if(!subsystem)return;
        const read=request.sizes().then(sizes=>{
          const value=traffic[subsystem]??={requests:0,requestBytes:0,responseBytes:0,httpMs:0},timing=request.timing();
          value.requests++;value.requestBytes+=sizes.requestBodySize+sizes.requestHeadersSize;
          value.responseBytes+=sizes.responseBodySize+sizes.responseHeadersSize;
          if(timing.responseEnd>=0)value.httpMs+=timing.responseEnd;
        }).catch(()=>{}).finally(()=>measured.delete(read));measured.add(read);
      });
      await context.route("https://arkade-os.github.io/solver-registry/mutinynet.json",route=>{registryReads++;return route.fulfill({headers:{"access-control-allow-origin":"*"},json:{version:0,network:"mutinynet",generated_at:Math.floor(Date.now()/1000),commit:"01".repeat(20),
        markets:[{solver:"fixture-ln",base_asset:{id:"btc",name:"Bitcoin",ticker:"BTC",decimals:8},quote_asset:{id:"btc",name:"Bitcoin",ticker:"BTC",decimals:8},
          quote_corridor:"lightning",fee_bps:100,min_base_amount:"330",max_base_amount:"100000",min_quote_amount:"1000",max_quote_amount:"100000",
          discovery_pubkey:solver.pubkey,transports:{nostr:{relays:[solverRelay.url]}}}]}});});
      // Full audits use the normal pinned Bitcoin reader. These synthetic roots
      // exist only in this loopback fixture, never on an external network.
      await context.route("https://mempool.mutinynet.arkade.sh/api/**",async route=>{
        const response=await fetch(operator.url+"/bitcoin"+new URL(route.request().url()).pathname,
          {method:route.request().method(),body:route.request().postData()??undefined});
        await route.fulfill({status:response.status,contentType:response.headers.get("content-type")??"text/plain",body:await response.text()});
      });
    },
    async pay(invoice:string,amount?:number){
      const facts=lightningInvoice(invoice),receiver=invoices.get(facts.paymentHash);
      if(receiver){
        if(receiver.paid||amount!==undefined)throw Error("Invalid fixture invoice payment");
        const output=await operator.fundVirtual(ArkAddress.decode(receiver.address).pkScript,receiver.net);
        receiver.paid=true;return output;
      }
      const quote=solver.quotes.get(facts.paymentHash);if(!quote)throw new Error(`Invoice was not issued by the fixture solver (registry reads: ${registryReads}, quote requests: ${quotes}, saved quotes: ${solver.quotes.size}).`);
      return operator.fundVirtual(quote.script,amount??quote.amount);
    },
    async close(){solver.secretKey.fill(0);await operator.close();await a.close();await b.close();await solverRelay.close();},
  };
}
