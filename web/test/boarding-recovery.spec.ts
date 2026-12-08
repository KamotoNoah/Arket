import {openSettingsSection,openBitcoinRecovery} from "./helpers";
import {openDisclosure} from "./helpers";
import {test,expect as standardExpect} from "@playwright/test";
import {boardingFixture} from "./boarding-fixture";
import {relayFixture} from "./relay-fixture";
import {createWallet,configureRecovery,restoreWallet,unlockWallet,connectWallet,navigate} from "./helpers";
import {deriveKeys} from "../src/wallet/keys";
import {recoveryBundle,type RecoveryRecord} from "../src/wallet/recovery";
import {HDDescriptorProvider,InMemoryWalletRepository,deriveDescriptorLeafPubKey,DefaultVtxo,OnchainWallet,DescriptorIdentity,SingleKey,Transaction,Intent} from "@arkade-os/sdk";
import {arkOnly} from "../src/wallet/ark";
import {hex} from "../src/protocol";
const expect=standardExpect.configure({timeout:45000}); // Two blackholed 20s status attempts.

for(const mode of ["unjournaled","history required","provider interruption","known offline","backup restore","lost broadcast reply","stale writer","cancelled without locator","uncertain without locator"] as const)test(`SDK boarding discovery to Bitcoin recovery: ${mode}`,async({browser})=>{
 test.setTimeout(180000);
 const f=await boardingFixture(),a=await relayFixture(),b=await relayFixture(),first=await browser.newContext();let other:typeof first|undefined;
 let clear=()=>{};
 const routes=async(context:typeof first)=>{
  await context.route("https://**",route=>route.abort());
  await context.route("https://mempool.mutinynet.arkade.sh/api/**",async route=>{
   const response=await fetch(f.bitcoinURL+new URL(route.request().url()).pathname.replace(/^\/api/,""),{method:route.request().method(),body:route.request().postData()??undefined});
   await route.fulfill({status:response.status,body:await response.text(),headers:{"Access-Control-Allow-Origin":"*"}});
  });
 };
 try{
  await routes(first);let page=await first.newPage();await page.goto(f.url);const phrase=await createWallet(page),owner=deriveKeys(phrase);
  clear=()=>{owner.recovery.fill(0);owner.coordination.fill(0);owner.lifecycles.fill(0);};
  const hd=await HDDescriptorProvider.create(owner.bitcoin,new InMemoryWalletRepository()),descriptor=hd.materializeDescriptorAt(7);
  const script=new DefaultVtxo.Script({pubKey:deriveDescriptorLeafPubKey(descriptor),serverPubKey:Uint8Array.from(Buffer.from(f.info.signerPubkey.slice(2),"hex")),csvTimelock:{type:"seconds",value:BigInt(f.info.boardingExitDelay)}});
  const wallet=await OnchainWallet.create(owner.bitcoin,"mutinynet",arkOnly),coin=await f.deposit(script.onchainAddress(wallet.network));
  if(mode.endsWith("without locator")){
   const signer=new DescriptorIdentity({descriptor,signer:hd,base:owner.bitcoin});
   const input={txid:Uint8Array.from(Buffer.from(coin.txid,"hex")),index:0,witnessUtxo:{script:script.pkScript,amount:BigInt(coin.value)},tapLeafScript:[script.forfeit()]};
   const encode=(tx:Transaction)=>Buffer.from(tx.toPSBT()).toString("base64");
   const message={type:"register" as const,valid_at:0,expire_at:0,onchain_output_indexes:[],cosigners_public_keys:[hex(await SingleKey.fromRandomBytes().compressedPublicKey())]};
   const recipient=new DefaultVtxo.Script({...script.options,csvTimelock:{type:"seconds",value:2048n}});
   const proof=await signer.sign(Intent.create(message,[input],[{script:recipient.pkScript,amount:BigInt(coin.value)}]),[1]),deletion={type:"delete" as const,expire_at:0};
   const entity=`financial:${proof.id}:boarding`,record:RecoveryRecord={domain:"arket.recovery.v2",network:"mutinynet",entity,revision:1,parent:null,
    payload:{stage:"boarding",request:{kind:"boarding-register",intent:{message,proof:encode(proof)}},cancel:{kind:"boarding-abort",intent:{message:deletion,proof:encode(await signer.sign(Intent.create(deletion,[input]),[1]))}},deposits:[{tapTree:hex(script.encode())}],destination:wallet.address}};
   const records=[record,...(mode==="cancelled without locator"?[{...record,entity:`financial:${proof.id}:boarding-aborted`,payload:{stage:"boarding-aborted",arkTxid:proof.id}}]:[])];
   for(const value of records){const bundle=recoveryBundle(owner.recovery,value);for(const relay of [a,b])for(const event of [bundle.event,...bundle.parts??[]])relay.publish(event);}
  }
  const configure=async(target:typeof page)=>{
   await navigate(target,"Settings");
   await openDisclosure(target,"Advanced recovery service addresses");
    await target.getByLabel("Backup service address 1",{exact:true}).fill(a.url);await target.getByLabel("Backup service address 2",{exact:true}).fill(b.url);
  };
  if(mode==="history required")await configure(page);else await configureRecovery(page,[a.url,b.url]);
  if(mode!=="history required"&&mode!=="uncertain without locator"){await navigate(page,"Settings");await openSettingsSection(page,"advanced");await page.getByRole("button",{name:"Enable saved-operation access",exact:true}).click();}
  await openSettingsSection(page,"advanced");
  await openBitcoinRecovery(page);
  const initial=[...a.records.keys()].sort(),recovery=()=>page.getByRole("region",{name:"Unilateral Exit to Onchain"});
  const reviewFiles=async()=>{
   const review=recovery().getByRole("button",{name:"Review Bitcoin recovery files",exact:true});
   if(!await review.isVisible())await openDisclosure(page,"Recovery tools");
   await review.click();
  };
  if(mode==="provider interruption")f.bitcoinOutage(true);
  const before=f.calls.boardingProbes,started=performance.now();
  await page.getByRole("region",{name:"Bitcoin onchain deposits"}).getByRole("button",{name:"Find Bitcoin deposits",exact:true}).click();
  if(mode==="provider interruption"){
   await expect(page.getByRole("region",{name:"Bitcoin onchain deposits"}).getByRole("alert")).toBeVisible({timeout:30000});expect(f.calls.register).toBe(0);f.bitcoinOutage(false);
   await page.getByRole("region",{name:"Bitcoin onchain deposits"}).getByRole("button",{name:"Find Bitcoin deposits",exact:true}).click();
  }
  await expect(recovery().getByLabel("Saved Bitcoin output")).toHaveValue(`${coin.txid}:0`,{timeout:30000});
  const discoveryMs=performance.now()-started,discoveryProbes=f.calls.boardingProbes-before;
  expect(discoveryProbes).toBeGreaterThan(20);expect([...a.records.keys()].sort()).toEqual(initial);expect([...b.records.keys()].sort()).toEqual(initial);
  expect(f.calls.register).toBe(0);expect(f.calls.finalize).toBe(0);expect(f.calls.bitcoinBroadcast).toBe(0);
  if(mode==="history required"){
   await expect(recovery().getByText("Verify both recovery backups before preparing an input with no saved boarding operation.",{exact:true})).toBeVisible();
   await expect(recovery().getByRole("button",{name:"Prepare deposit recovery",exact:true})).toHaveCount(0);return;
  }
  if(mode==="uncertain without locator"){
   await expect(recovery().getByText("Reconcile or cancel the exact retained boarding operation before recovering its original input.",{exact:true})).toBeVisible();
   await expect(recovery().getByRole("button",{name:"Prepare deposit recovery",exact:true})).toHaveCount(0);return;
  }
  if(mode==="known offline"){
   f.serviceHook(async(request,phase)=>{if(phase==="request"&&request.operation!=="configuration")return false;});await first.route(f.url+"/ark/**",route=>route.abort());
   await page.reload();await unlockWallet(page);await configureRecovery(page,[a.url,b.url]);
  }
  await openBitcoinRecovery(page);
  const knownBefore=f.calls.boardingProbes;await reviewFiles();
  await expect(recovery().getByRole("button",{name:"Prepare deposit recovery",exact:true})).toBeEnabled();
  expect(f.calls.boardingProbes-knownBefore).toBeLessThanOrEqual(3);
  if(mode!=="known offline"){
   const routine=f.calls.bitcoin;await connectWallet(page);
   await expect(page.locator(".sidebar-footnote .connection-dot")).toHaveClass(/is-connected/);expect(f.calls.bitcoin).toBe(routine);await navigate(page,"Settings");await openBitcoinRecovery(page);
  }
  if(mode==="stale writer"){
   await f.expireWriter(owner.coordinationPublicKey);other=await browser.newContext();await routes(other);const peer=await other.newPage();await peer.goto(f.url);await restoreWallet(peer,phrase,true);
   await configureRecovery(peer,[a.url,b.url]);await navigate(peer,"Settings");await openSettingsSection(peer,"advanced");await peer.getByRole("button",{name:"Enable saved-operation access",exact:true}).click();
   await expect(peer.getByText("This device can continue saved operations and Bitcoin recovery.",{exact:true})).toBeVisible();
  }
  if(mode==="backup restore")b.rejectWrites=true;
  const prepareProbes=f.calls.boardingProbes,prepareStarted=performance.now();await recovery().getByRole("button",{name:"Prepare deposit recovery",exact:true}).click();
  if(mode==="stale writer"){await expect(recovery().getByRole("alert")).toBeVisible();expect(f.calls.bitcoinBroadcast).toBe(0);return;}
  let exact:string[]|undefined,restoreDiscoveryProbes=0,restoredKnownProbes=0;
  if(mode==="backup restore"){
   await expect(recovery().getByRole("alert")).toBeVisible();exact=[...a.records.keys()].sort();expect(exact.length).toBeGreaterThan(initial.length);expect(f.calls.bitcoinBroadcast).toBe(0);
   expect(f.calls.boardingProbes).toBe(prepareProbes);
   await f.expireWriter(owner.coordinationPublicKey);await first.close();other=await browser.newContext();await routes(other);page=await other.newPage();await page.goto(f.url);await restoreWallet(page,phrase,true);await configure(page);
   // Fresh phrase import independently scans public SDK boarding addresses.
   // Measure that explicit discovery apart from retrying the saved package.
   await openSettingsSection(page,"advanced");
   await openDisclosure(page,"Payment recovery details");
   await expect(page.getByRole("button",{name:/^Check wallet discovery/})).toBeEnabled();
   restoreDiscoveryProbes=f.calls.boardingProbes-prepareProbes;
   f.serviceHook(async(request,phase)=>{if(phase==="request"&&request.operation!=="configuration")return false;});await other.route(f.url+"/ark/**",route=>route.abort());
   await openSettingsSection(page,"advanced");
   await openBitcoinRecovery(page);
   const beforeKnownReview=f.calls.boardingProbes;
   await reviewFiles();await expect(recovery().getByLabel("Saved Bitcoin output")).toBeVisible();
   restoredKnownProbes=f.calls.boardingProbes-beforeKnownReview;
   expect(restoredKnownProbes).toBeLessThanOrEqual(3);
   await recovery().getByRole("button",{name:"Continue",exact:true}).click();
   await recovery().getByRole("button",{name:"Start Bitcoin recovery",exact:true}).click();
  await recovery().getByRole("button",{name:"Approve and continue",exact:true}).click();
   await expect(recovery().getByRole("alert")).toBeVisible();expect(f.calls.bitcoinBroadcast).toBe(0);b.rejectWrites=false;
  }else await expect(recovery().getByText("Boarding sweep verified and backed up on both replicas. Review its exact fee before execution.",{exact:true})).toBeVisible();
  const prepareMs=performance.now()-prepareStarted,probes=f.calls.boardingProbes;
  expect(probes).toBe(prepareProbes+restoreDiscoveryProbes+restoredKnownProbes);
  if(mode==="lost broadcast reply")f.loseBitcoinReply();f.maturity(Math.floor(Date.now()/1000)+610000);
  const executionRequests=f.bitcoinRequests.length,executing=performance.now();await recovery().getByRole("button",{name:mode==="backup restore"?"Resume recovery":"Start Bitcoin recovery",exact:true}).click();
  await recovery().getByRole("button",{name:"Approve and continue",exact:true}).click();
  if(mode==="lost broadcast reply"){
   await expect(recovery().getByRole("alert")).toBeVisible();expect(f.calls.bitcoinBroadcast).toBe(1);await recovery().getByRole("button",{name:"Resume recovery",exact:true}).click();
  await recovery().getByRole("button",{name:"Approve and continue",exact:true}).click();
  }
  await expect(recovery().getByText("Recovery complete. Bitcoin confirmed your payment.",{exact:true})).toBeVisible();
  expect(f.calls.bitcoinBroadcast).toBe(1);expect(f.calls.boardingProbes,f.bitcoinRequests.slice(executionRequests).join(", ")).toBe(probes);expect(f.calls.register).toBe(0);expect(f.calls.finalize).toBe(0);expect(f.calls.submitArk).toBe(0);expect(f.calls.unexpected).toEqual([]);
  if(exact){expect([...a.records.keys()].sort()).toEqual(exact);expect([...b.records.keys()].sort()).toEqual(exact);}
  for(const id of initial)expect(a.records.has(id)&&b.records.has(id)).toBe(true);
  console.info(JSON.stringify({fixture:"SDK discovered boarding recovery",mode,discoveryMs:+discoveryMs.toFixed(2),discoveryProbes,knownInputProbes:f.calls.boardingProbes-knownBefore,prepareMs:+prepareMs.toFixed(2),executeMs:+(performance.now()-executing).toFixed(2),broadcasts:1,backupBytesPerReplica:[...a.records.values()].reduce((sum,event)=>sum+Buffer.byteLength(JSON.stringify(event)),0),liveNetwork:false}));
 }finally{clear();await first.close();await other?.close();await f.close();await a.close();await b.close();}
});
