import {chooseReceiveFormat} from "./live-browser";
import {CoordinatorChannel,fetchServiceConnection} from "../web/src/service";
import {createInterface} from "node:readline";
import {mkdir} from "node:fs/promises";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {chromium,expect,type Page,type BrowserContext} from "@playwright/test";
import {normalizePhrase,deriveKeys} from "../web/src/wallet/keys";
import {lightningInvoice} from "../web/src/wallet/invoice";
import {paymentAmount} from "../web/src/protocol";
import {walletNetwork} from "../web/src/wallet/ark";
import type {WalletState} from "../web/src/wallet/types";
import {walletScreen,walletPayment} from "./live-browser";

type Rail="ark"|"lightning"|"bitcoin";
type Event={id:string;phase:string;at:number;side:"receive"|"send"};
type Observation=Window & {arketWalletRead?:(command:import("../web/src/wallet/types").WalletCommand)=>Promise<import("../web/src/wallet/types").WalletReply>;arketWalletState?:WalletState;arketWalletEvents?:Event[];arketFeedbackMs?:number};
type Output=(value:Record<string,unknown>)=>void;
function fail(reason:string):never{throw new Error(`Live validation: ${reason}`);}
export const walletState=(page:Page)=>page.evaluate(()=>(window as Observation).arketWalletState!);

// Public replies only. The normal UI owns every command; retain bounded phase
// facts, never invoices, signed requests, recovery records or swap secrets.
export async function observeWallet(context:BrowserContext){
  await context.addInitScript({content:`
    window.arketWalletEvents=[];
    window.arketBitcoinExecutionReply=undefined;
    const NativeWorker=window.Worker;
    window.Worker=class extends NativeWorker{
      postMessage(message,...transfer){
        if(message?.command?.method==="bitcoinDispute"&&message.command.action==="execute")
          window.arketBitcoinExecutionReply={id:message.id,done:false};
        return super.postMessage(message,...transfer);
      }
      constructor(...args){super(...args);
        const instance=this;
        window.arketWalletRead=command=>{
          if(!["inspect","lightningDetails","service","tradeIDs","tradeIdentity","authorize"].includes(command.method))return Promise.reject(Error("Read-only runner command required."));
          return new Promise((resolve,reject)=>{const id=crypto.randomUUID(),timer=setTimeout(()=>{instance.removeEventListener("message",read);reject(Error("Wallet observation timed out."));},25000);
            const read=event=>{if(event.data.id!==id)return;clearTimeout(timer);instance.removeEventListener("message",read);if(event.data.error)reject(Error(event.data.error));else resolve(event.data.result);};instance.addEventListener("message",read);instance.postMessage({id,command});
          });
        };
        this.addEventListener("message",event=>{
        const execution=window.arketBitcoinExecutionReply;
        if(execution&&execution.id===event.data.id){execution.done=true;execution.error=!!event.data.error;}
        const s=event.data.state??event.data.result?.state;if(!s)return;
        window.arketWalletState=s;
        for(const [side,value] of [["receive",s.lightning],["send",s.lightningSend]]){
          if(!value?.id)continue;
          const events=window.arketWalletEvents;
          if(!events.some(e=>e.side===side&&e.id===value.id&&e.phase===value.phase)){
            events.push({side,id:value.id,phase:value.phase,at:Date.now()});
            if(events.length>128)events.shift();
          }
        }
      });}
    };
  `});
}

// Measure the first local button feedback, independently of effect completion.
async function approve(page:Page,name:string){
  const button=page.getByRole("button",{name,exact:true});
  await button.evaluate(element=>{
    const target=element as HTMLButtonElement;
    delete (window as Observation).arketFeedbackMs;
    target.addEventListener("click",()=>{
      const start=performance.now(),text=target.textContent,observer=new MutationObserver(()=>{
        if(!target.disabled&&target.textContent===text&&target.isConnected)return;
        (window as Observation).arketFeedbackMs=performance.now()-start;observer.disconnect();
      });
      observer.observe(document.body,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:["disabled"]});
    },{capture:true,once:true});
  });
  const at=Date.now();await button.click();return at;
}
async function available(page:Page){return BigInt((await walletState(page)).availableSats??"0");}

// This same production-UI journey is exercised by isolated browser fixtures.
// Resume never requests a replacement invoice, quote or payment.
export async function runWalletJourney(receiver:Page,payer:Page,options:{rail:Rail;amount:number;resume?:boolean;restartReceiver?:boolean},output:Output){
  const {rail,amount,resume=false}=options,self=receiver===payer;
  await Promise.all([receiver,payer].map(page=>expect.poll(async()=>{const s=await walletState(page);return s?.connected&&s.availableSats!==undefined&&!s.discoveryRequired&&!s.ordinaryCheckNeeded;},{timeout:120000}).toBe(true)));
  const before=await Promise.all([available(receiver),available(payer)]);
  const receiving=await walletState(receiver),paying=await walletState(payer);
  if(!self&&receiving.accountID===paying.accountID)fail("Use two distinct owner wallets.");
  let startedAt:number|undefined,id:string|undefined;
  if(rail==="ark"){
    if(resume){
      const saved=paying.payment;
      if(!saved||saved.amount!==String(amount)||!saved.observed&&saved.address!==receiving.address)fail("Original Ark payment/recipient is unavailable; no replacement created.");
      id=saved.id;
      if(!saved.observed){await walletPayment(payer,"ark");await payer.getByRole("button",{name:"Check payment",exact:true}).click();}
    }else{
      if(paying.payment&&!paying.payment.observed)fail("A saved Ark payment needs --resume.");
      if(!receiving.address)fail("Recipient address unavailable.");
      await walletScreen(payer,"Home");await payer.getByRole("button",{name:"Send",exact:true}).click();
      await payer.getByLabel("Recipient",{exact:true}).fill(receiving.address);
      await payer.getByLabel("Amount in sats",{exact:true}).fill(String(amount));
      await payer.getByRole("button",{name:"Review payment",exact:true}).click();
      startedAt=await approve(payer,`Send ${amount} sats`);
    }
    await expect.poll(async()=>{const p=(await walletState(payer)).payment;return !!p?.observed&&(resume?p.id===id:p.id!==paying.payment?.id)&&p.amount===String(amount);},{timeout:120000}).toBe(true);
    const observedAt=Date.now();id=(await walletState(payer)).payment!.id;
    if(!resume)await Promise.all([
      expect.poll(async()=>await available(receiver)-before[0],{timeout:30000}).toBe(BigInt(amount)),
      expect.poll(async()=>before[1]-await available(payer),{timeout:30000}).toBe(BigInt(amount)),
    ]);
    output({rail,id,resumed:resume,amountSats:amount,feeSats:0,observedAt,clickToObservedMs:startedAt?observedAt-startedAt:null});
  }else if(rail==="lightning"){
    const activeReceive=receiving.lightning&&!['ready','expired'].includes(receiving.lightning.phase);
    const activeSend=paying.lightningSend&&!['paid','refunded','expired'].includes(paying.lightningSend.phase);
    if(!resume&&(activeReceive||activeSend))fail("Saved Lightning work exists; use --resume without creating replacements.");
    if(!resume){
      await walletScreen(receiver,"Home");await receiver.getByRole("button",{name:"Receive",exact:true}).click();
      await chooseReceiveFormat(receiver,"Lightning");
      await receiver.getByLabel("Lightning amount in sats",{exact:true}).fill(String(amount));
      await receiver.getByRole("button",{name:/^(Create Lightning invoice|Create another invoice)$/}).click();
      await expect(receiver.getByRole("img",{name:"Receive invoice QR code"})).toBeVisible({timeout:90000});
    }
    const incoming=(await walletState(receiver)).lightning,bill=incoming?.invoice;
    if(!incoming?.id||!bill||lightningInvoice(bill).amountSats!==amount)fail("Exact saved receive invoice is missing or has a different amount.");
    if(options.restartReceiver){
      await receiver.reload();
      await expect.poll(async()=>{const s=await walletState(receiver);return s?.connected&&s.accountID===receiving.accountID&&s.lightning?.id===incoming.id&&s.lightning?.invoice===bill;},{timeout:120000}).toBe(true);
      output({reopenedReceive:incoming.id});
    }
    if(!resume){
      await walletScreen(payer,"Home");await payer.getByRole("button",{name:"Send",exact:true}).click();
      await payer.getByLabel("Recipient",{exact:true}).fill(bill);
      await payer.getByRole("button",{name:"Review Lightning payment",exact:true}).click();
      await expect.poll(async()=>(await walletState(payer)).lightningSend?.phase,{timeout:90000}).toBe("review");
    }
    const quote=(await walletState(payer)).lightningSend;
    if(!quote?.id||quote.invoice!==bill||quote.amount!==amount||!Number.isSafeInteger(quote.fundAmount)||quote.fundAmount!<amount||quote.recoveryIssue)
      fail("Exact saved invoice/quote binding is unavailable; no replacement created.");
    id=quote.id;
    output({rail,invoiceSats:amount,fundSats:quote.fundAmount,sendFeeSats:quote.fundAmount!-amount,receiveSats:incoming.expectedAmount});
    if(quote.phase!=="paid"){
      if(resume)await walletPayment(payer,"lightning");
      if(!quote.funding&&!quote.attemptStatus){
        if(!quote.validUntil||quote.validUntil<=Date.now()/1000)fail("Saved quote expired; review a new quote explicitly.");
        startedAt=await approve(payer,`Pay ${quote.fundAmount} sats`);
      }else if(quote.phase==="paused")await payer.getByRole("button",{name:"Continue saved Lightning payment",exact:true}).click();
    }
    if(resume&&incoming.phase==="paused"&&!incoming.recoveryIssue){
      await walletScreen(receiver,"Home");await receiver.getByRole("button",{name:"Receive",exact:true}).click();
      await chooseReceiveFormat(receiver,"Lightning");
      await receiver.getByRole("button",{name:"Continue saved invoice",exact:true}).click();
    }
    // Independent waits begin together; neither side's completion is sampled
    // only after the other. Event timestamps also survive a fast self-payment.
    const receiveReceipt=async()=>incoming.lnurl?(await walletState(receiver)).lightning:
      (await walletRead(receiver,{method:"lightningDetails",id:incoming.id!})).lightningDetails?.lightning;
    const [usableAt,paidAt]=await Promise.all([
      expect.poll(async()=>{const s=await receiveReceipt();return s?.id===incoming.id&&s?.phase==="ready";},{timeout:180000}).toBe(true).then(()=>Date.now()),
      expect.poll(async()=>{const details=await walletRead(payer,{method:"lightningDetails",id:id!}).catch(()=>undefined);const s=details?.lightningDetails?.lightningSend;return s?.id===id&&s?.phase==="paid";},{timeout:180000}).toBe(true).then(()=>Date.now()),
    ]);
    const received=await receiveReceipt();
    if(!received)fail("Original settled invoice unavailable.");
    if(!Number.isSafeInteger(received.expectedAmount)||received.expectedAmount!<=0)fail("Verified receive amount missing.");
    if(!resume){
      if(self)await expect.poll(async()=>before[0]-await available(receiver),{timeout:30000}).toBe(BigInt(quote.fundAmount!-received.expectedAmount!));
      else await Promise.all([
        expect.poll(async()=>await available(receiver)-before[0],{timeout:30000}).toBe(BigInt(received.expectedAmount!)),
        expect.poll(async()=>before[1]-await available(payer),{timeout:30000}).toBe(BigInt(quote.fundAmount!)),
      ]);
    }
    const phases=await Promise.all([receiver,payer].map(page=>page.evaluate(ids=>((window as Observation).arketWalletEvents??[]).filter(e=>ids.includes(e.id)),[incoming.id,id!])));
    output({rail,id,resumed:resume,selfPayment:self,startedAt,usableAt,paidAt,
      clickToUsableMs:startedAt?usableAt-startedAt:null,clickToPaidMs:startedAt?paidAt-startedAt:null,
      receiverUsableSats:received.expectedAmount,totalFeeSats:quote.fundAmount!-received.expectedAmount!,phases});
  }else{
    if(receiving.receivingEnabled===false)fail("Automatic Bitcoin conversion is paused; enable it explicitly before this roundtrip.");
    await walletScreen(receiver,"Home");await receiver.getByRole("button",{name:"Receive",exact:true}).click();
    await chooseReceiveFormat(receiver,"Bitcoin");
    await expect.poll(async()=>!!(await walletState(receiver)).receiving?.address,{timeout:30000}).toBe(true);
    const incoming=(await walletState(receiver)).receiving!;
    if(!resume){
      if(paying.withdrawal?.id&&!['broadcast','confirmed'].includes(paying.withdrawal.phase))fail("Saved withdrawal needs --resume.");
      if(incoming.pendingSats!=="0")fail("An earlier Bitcoin deposit is pending; no new withdrawal created.");
      await walletScreen(payer,"Home");await payer.getByRole("button",{name:"Send",exact:true}).click();
      await payer.getByLabel("Recipient",{exact:true}).fill(incoming.address!);
      await payer.getByLabel("Recipient amount in sats",{exact:true}).fill(String(amount));
      await payer.getByRole("button",{name:"Review Bitcoin withdrawal",exact:true}).click();
      await expect.poll(async()=>!!(await walletState(payer)).withdrawal?.review,{timeout:60000}).toBe(true);
      const review=(await walletState(payer)).withdrawal!.review!;
      if(review.address!==incoming.address||review.amount!==String(amount)||BigInt(review.total)!==BigInt(review.amount)+BigInt(review.fee))fail("Withdrawal review changed; review exact terms again.");
      output({rail,netSats:amount,feeSats:review.fee,totalSats:review.total,inputs:review.inputs.length});
      startedAt=await approve(payer,`Send ${amount} sats to Bitcoin`);
    }else{
      const saved=paying.withdrawal;
      if(!saved?.id||saved.address!==incoming.address||saved.amount!==String(amount))fail("Original withdrawal/recipient missing; no replacement created.");
      id=saved.id;await walletPayment(payer,"bitcoin");
      const next=payer.getByRole("button",{name:"Check Bitcoin confirmation",exact:true});
      if(await next.isVisible())await next.click();
    }
    await expect.poll(async()=>{const s=(await walletState(payer)).withdrawal;return !!s?.id&&(resume?s.id===id:s.id!==paying.withdrawal?.id)&&!!s.txid&&['broadcast','confirmed'].includes(s.phase);},{timeout:180000}).toBe(true);
    const observedAt=Date.now(),saved=(await walletState(payer)).withdrawal!;id=saved.id;
    if(!resume)await Promise.all([
      expect.poll(async()=>await available(receiver)-before[0],{timeout:360000,intervals:[1000]}).toBe(BigInt(amount)),
      expect.poll(async()=>before[1]-await available(payer),{timeout:30000}).toBe(BigInt(amount)+BigInt(saved.fee!)),
    ]);
    output({rail,id,resumed:resume,txid:saved.txid,observedAt,usableAt:resume?null:Date.now(),clickToObservedMs:startedAt?observedAt-startedAt:null,
      status:resume?"Original Bitcoin payout observed; fresh recipient credit not established by this resumed run.":"Bitcoin payout and exact Ark credit observed; zero conversion fee."});
  }
  output({rail,id,clickToFeedbackMs:startedAt?await payer.evaluate(()=>(window as Observation).arketFeedbackMs??null):null,
    feedback:"first local DOM button change, not physical paint",status:"Observed outcome; background backup is independent."});
}

export function options(args:string[]){
  const flags=new Set(["--mutinynet-owner-authorized","--resume","--self-payment","--ark-transfer","--bitcoin-roundtrip","--ordinary-import","--restart-receiver"]);
  if(args.some(arg=>!flags.has(arg)&&!/^--(url|profiles|amount)=.+$/.test(arg)))fail("Unknown runner option. Use --help.");
  if(!args.includes("--mutinynet-owner-authorized"))fail("Explicit Mutinynet test-fund authorization required.");
  const rail:Rail=args.includes("--ark-transfer")?"ark":args.includes("--bitcoin-roundtrip")?"bitcoin":"lightning";
  const self=args.includes("--self-payment");
  if(args.includes("--ark-transfer")&&args.includes("--bitcoin-roundtrip")||self&&rail!=="lightning")fail("Choose one rail; self-payment supports Lightning only.");
  const url=args.find(arg=>arg.startsWith("--url="))?.slice(6)??"http://127.0.0.1:8195",origin=new URL(url);
  if(origin.protocol!=="http:"||!["127.0.0.1","localhost","[::1]"].includes(origin.hostname)||origin.origin!==url)fail("Use an exact loopback origin.");
  const restartReceiver=args.includes("--restart-receiver");
  if(restartReceiver&&(rail!=="lightning"||self||args.includes("--resume")))fail("Receiver restart requires a new two-wallet Lightning payment.");
  return {rail,self,url,restartReceiver,amount:paymentAmount(args.find(arg=>arg.startsWith("--amount="))?.slice(9)??(rail==="lightning"?"1000":rail==="bitcoin"?"20000":"10000")),
    root:resolve(args.find(arg=>arg.startsWith("--profiles="))?.slice(11)??".local/lightning-live-browsers"),resume:args.includes("--resume"),ordinaryImport:args.includes("--ordinary-import")};
}

async function main(){
  if(process.argv.includes("--help")){
    process.stdout.write("Mutinynet normal-UI validation. Required: --mutinynet-owner-authorized\nOptions: --ark-transfer | --bitcoin-roundtrip (default Lightning), --amount=N, --resume, --restart-receiver (Lightning), --self-payment (Lightning), --url=ORIGIN (default http://127.0.0.1:8195), --profiles=DIR, --ordinary-import (new profiles only; excludes Arket trade recovery).\nHidden stdin lines: receiver phrase, receiver device password, payer phrase, payer device password. Self-payment uses only the first pair. No trace, screenshots or seed files.\n");return;
  }
  const opt=options(process.argv.slice(2)),output:Output=value=>process.stdout.write(JSON.stringify({live:true,samples:1,...value})+"\n");
  for(const method of ["log","info","warn","error","debug"] as const)console[method]=()=>{};
  const input=createInterface({input:process.stdin,terminal:false}),lines=input[Symbol.asyncIterator](),contexts:BrowserContext[]=[],pages:Page[]=[];
  const traffic:Record<string,{requests:number;requestBytes:number;responseBytes:number;httpMs:number}>={},pending=new Set<Promise<void>>(),tracked=new WeakSet<object>();
  let measure=false,phase="configuration";
  try{
    const configChannel=new CoordinatorChannel(await fetchServiceConnection(opt.url));
    const config=await configChannel.call<import("../web/src/api.gen").components["schemas"]["WalletNetwork"]>("configuration").finally(()=>configChannel.close());
    if(config.fixture!==false||config.arkURL!==walletNetwork.url||config.signer!==walletNetwork.signer||opt.rail==="lightning"&&!config.lightningEnabled||opt.rail==="bitcoin"&&!config.boardingEnabled)fail("A non-fixture pinned Mutinynet app is required.");
    await mkdir(opt.root,{recursive:true,mode:0o700});
    output({phase:"input",status:"Awaiting phrase/password pairs on hidden stdin. Existing profiles and saved operations are preserved."});
    for(const role of opt.self?["receiver"]:["receiver","payer"]){
      const phraseLine=await lines.next(),passwordLine=await lines.next();if(phraseLine.done||passwordLine.done)fail("Missing hidden phrase/password pair.");
      const phrase=normalizePhrase(phraseLine.value),password=passwordLine.value;
      if(password.length<12)fail("Device password must contain at least 12 characters.");
      phase=role+" unlock/restore";
      const context=await chromium.launchPersistentContext(resolve(opt.root,role),{headless:true,...(process.env.ARKET_CHROMIUM?{executablePath:process.env.ARKET_CHROMIUM}:{})});contexts.push(context);
      await observeWallet(context);
      context.on("request",request=>{if(measure)tracked.add(request);});
      context.on("requestfinished",request=>{
        if(!tracked.has(request))return;
        const u=new URL(request.url()),key=u.origin===walletNetwork.url?"Ark provider":u.origin===new URL(walletNetwork.bitcoinURL).origin?"Bitcoin provider":undefined;
        if(!key)return;
        const read=request.sizes().then(s=>{const t=traffic[key]??={requests:0,requestBytes:0,responseBytes:0,httpMs:0};t.requests++;t.requestBytes+=s.requestBodySize+s.requestHeadersSize;t.responseBytes+=s.responseBodySize+s.responseHeadersSize;t.httpMs+=Math.max(0,request.timing().responseEnd);}).catch(()=>{}).finally(()=>pending.delete(read));pending.add(read);
      });
      const page=context.pages()[0]??await context.newPage();pages.push(page);page.setDefaultTimeout(30000);await page.goto(opt.url);
      const restore=page.getByRole("button",{name:"Restore wallet",exact:true}),locked=page.getByLabel("Wallet password",{exact:true});
      await expect.poll(async()=>await restore.isVisible()||await locked.isVisible()||(await walletState(page))?.status==="unlocked",{timeout:30000}).toBe(true);
      if(await restore.isVisible()){
        await restore.click();
        if(opt.ordinaryImport){await page.getByLabel("What are you restoring?",{exact:true}).selectOption("ordinary");await page.getByRole("checkbox",{name:/Arket trade recovery is not included/}).check();}
        await page.getByLabel("Recovery phrase",{exact:true}).fill(phrase);await page.getByLabel("Choose a wallet password").fill(password);
        await page.getByRole("button",{name:"Restore my wallet",exact:true}).click();
      }else if(await locked.isVisible()){await locked.fill(password);await page.getByRole("button",{name:"Unlock wallet",exact:true}).click();}
      await expect.poll(async()=>!!(await walletState(page))?.connected,{timeout:120000}).toBe(true);
      const keys=deriveKeys(phrase),expected=keys.accountID;keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);
      if((await walletState(page)).accountID!==expected)fail("Profile belongs to another account; no payment started.");
      await expect.poll(async()=>(await walletState(page)).marketRecoveryRequired===false,{timeout:120000}).toBe(true);
      await walletScreen(page,"Home");
    }
    phase="normal UI "+opt.rail;measure=true;
    await runWalletJourney(pages[0],pages[opt.self?0:1],opt,output);
    await Promise.allSettled([...pending]);
    output({phase,traffic,measurement:"HTTP sums include overlapping background work; exclude setup and WebSocket frames, not critical-path waits or live speedup."});
  }catch(error){
    output({failedAt:phase,reason:error instanceof Error&&error.message.startsWith("Live validation:")?error.message:"Browser step failed or timed out; private diagnostics withheld.",status:"Profiles and exact saved operations retained. Inspect the original outcome; --resume creates no replacements."});process.exitCode=1;
  }finally{await Promise.allSettled(contexts.map(c=>c.close()));input.close();}
}

export const walletRead=(page:Page,command:import("../web/src/wallet/types").WalletCommand)=>page.evaluate(async command=>{
 const read=(window as Observation).arketWalletRead;if(!read)throw new Error("Read observation was not installed before opening the profile.");return read(command);
},command);
export async function serviceRead<T>(page:Page,operation:import("../web/src/service").ServiceOperation,payload:unknown={}):Promise<T>{
 const reply=await walletRead(page,{method:"service",operation,payload});if(!reply.service||reply.service.status>=400)throw new Error("Original service observation is unavailable; saved work is retained.");return JSON.parse(reply.service.payload) as T;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await main();
