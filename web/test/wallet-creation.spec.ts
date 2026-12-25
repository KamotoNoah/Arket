import {test,expect,type Page} from '@playwright/test';
import {writeFile,rm} from 'node:fs/promises';
import {boardingFixture} from './boarding-fixture';
import {workerFaultScript,password,unlockWallet,readRecoveryPhrase} from "./helpers";
import {navigate,openSettingsSection} from "../../scripts/live-browser";
import {uiCapture} from './ui-review';

async function hasSignIn(page:Page){
 return page.evaluate(async()=>{
  const request=indexedDB.open('arket.v3.mutinynet:arket-local-v1.vault',1),db=await new Promise<IDBDatabase>((resolve,reject)=>{request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
  try{return await new Promise<boolean>((resolve,reject)=>{const r=db.transaction('vault').objectStore('vault').get('current');r.onsuccess=()=>resolve(!!r.result);r.onerror=()=>reject(r.error);});}finally{db.close();}
 });
}

test('creation shows one volatile phrase before password, survives failed protection and saves that exact phrase',async({browser})=>{
 test.setTimeout(60000);
 const f=await boardingFixture(),context=await browser.newContext(),page=await context.newPage(),faultFile=f.webFile("worker-creation-fault.js");
 const outbound:string[]=[];page.on('request',request=>{if(request.postData())outbound.push(request.postData()!);});
 try{
  await writeFile(faultFile,workerFaultScript(`const send=self.postMessage.bind(self);
let heldRevealID,heldReveal,holdReveal=true;
self.addEventListener("message",event=>{
 if(event.data.releaseReveal){
  event.stopImmediatePropagation();send(heldReveal);heldReveal=undefined;
 }else if(holdReveal&&event.data.command?.method==="reveal")heldRevealID=event.data.id;
});
self.postMessage=data=>{
 if(heldRevealID!==undefined&&data.id===heldRevealID){
  heldRevealID=undefined;holdReveal=false;heldReveal=data;send({revealHeld:true});return;
 }
 send(data);
};
const add=IDBObjectStore.prototype.add;let failed=false;
IDBObjectStore.prototype.add=function(value,key){
 const request=add.call(this,value,key);
 if(this.name==="vault"&&key==="current"){
  if(!failed){failed=true;this.transaction.abort();self.postMessage({creationCommitAborted:true});}
  else this.transaction.addEventListener("complete",()=>self.postMessage({creationCommitSaved:true}));
 }
 return request;
};`));
  await context.addInitScript(()=>{
   const Native=Worker;const probe={saved:false,aborted:0,prematureUnlocks:0,revealHeld:false};Object.assign(window,{creationProbe:probe});
   window.Worker=class extends Native{constructor(url:string|URL,options?:WorkerOptions){
    const script=new URL('/worker-creation-fault.js',location.origin);script.searchParams.set('entry',new URL(String(url),location.href).href);super(script,options);
    Object.assign(window,{releaseReveal:()=>this.postMessage({releaseReveal:true})});
    this.addEventListener('message',({data})=>{if(data.revealHeld)probe.revealHeld=true;if(data.creationCommitSaved)probe.saved=true;if(data.creationCommitAborted)probe.aborted++;const state=data.state??data.result?.state;if(state?.status==='unlocked'&&!probe.saved)probe.prematureUnlocks++;});
   }};
  });
  await page.goto(f.url);await page.getByRole('button',{name:'Create wallet',exact:true}).click();
  const phraseGrid=page.getByRole('group',{name:'Recovery phrase',exact:true}),next=page.getByRole('button',{name:'Continue',exact:true}),ack=page.getByLabel('I saved my recovery phrase');
  await expect(phraseGrid).toBeFocused();await expect(page.getByLabel('Choose a wallet password')).toHaveCount(0);await expect(next).toBeDisabled();
  // A concealed grid carries neither the words nor their lengths.
  await expect(phraseGrid.locator('[data-phrase-word]')).toHaveCount(0);
  await expect(phraseGrid).toContainText('••••••');
  const phrase=await readRecoveryPhrase(page);expect(phrase.split(' ').length).toBe(12);expect(await hasSignIn(page)).toBe(false);
  await ack.check();await next.click();const protect=page.getByLabel('Choose a wallet password',{exact:true});await expect(protect).toBeFocused();
  await page.getByRole('button',{name:'Back',exact:true}).click();expect(await readRecoveryPhrase(page)===phrase).toBe(true);
  await phraseGrid.focus();
  await page.getByRole('button',{name:'Back',exact:true}).click();await expect(page.getByRole('button',{name:'Create wallet',exact:true})).toBeFocused();expect(await hasSignIn(page)).toBe(false);
  await page.getByRole('button',{name:'Create wallet',exact:true}).click();await expect(phraseGrid).toBeVisible();
  await page.reload();await expect(page.getByRole('heading',{name:'Trade bitcoin. Keep your keys.',exact:true})).toBeVisible();expect(await hasSignIn(page)).toBe(false);
  await page.getByRole('button',{name:'Create wallet',exact:true}).click();await expect(phraseGrid).toBeFocused();const saved=await readRecoveryPhrase(page);
  await uiCapture(page,'phrase-first','phrase-concealed',true);await ack.check();await next.click();await protect.fill('short');
  await page.getByRole('button',{name:'Save and open wallet',exact:true}).click();expect(await protect.evaluate(el=>(el as HTMLInputElement).validity.tooShort)).toBe(true);expect(await hasSignIn(page)).toBe(false);
  await protect.fill(password);await page.getByRole('button',{name:'Save and open wallet',exact:true}).click();await expect(page.getByRole('alert')).toBeVisible();expect(await hasSignIn(page)).toBe(false);
  await page.getByRole('button',{name:'Back',exact:true}).click();expect(await readRecoveryPhrase(page)===saved).toBe(true);
  await next.click();await protect.fill(password);
  await uiCapture(page,'phrase-first','password',true);await page.getByRole('button',{name:'Save and open wallet',exact:true}).click();
  await expect(page.getByRole('region',{name:'Ark wallet'})).toBeVisible();expect(await hasSignIn(page)).toBe(true);
  expect(await page.evaluate(()=>(window as any).creationProbe)).toEqual({saved:true,aborted:1,prematureUnlocks:0,revealHeld:false});
  await page.reload();await unlockWallet(page);await navigate(page,'Settings');await openSettingsSection(page,"recovery");
  const viewPhrase=page.getByRole('button',{name:'View recovery phrase',exact:true});
  const reveal=page.getByRole('dialog',{name:'Recovery phrase',exact:true});
  async function requestPhrase(){
   await viewPhrase.click();
   await reveal.getByLabel('Wallet password',{exact:true}).fill(password);
   await reveal.getByRole('button',{name:'Reveal recovery phrase',exact:true}).click();
  }
  await requestPhrase();
  await expect.poll(()=>page.evaluate(()=>(window as any).creationProbe.revealHeld)).toBe(true);
  await page.keyboard.press('Escape');await expect(reveal).toBeHidden();
  await page.evaluate(()=>(window as any).releaseReveal());
  await expect(viewPhrase).toBeEnabled();await expect(reveal).toBeHidden();
  await requestPhrase();
  const revealed=reveal.getByRole('group',{name:'Recovery phrase',exact:true}).locator('[data-phrase-word]');
  await expect(revealed).toHaveCount(0);
  await reveal.getByRole('button',{name:'Show phrase',exact:true}).click();
  expect((await revealed.allInnerTexts()).join(' ')===saved).toBe(true);
  expect(outbound.some(body=>body.includes(saved)||body.includes(phrase)||body.includes(password))).toBe(false);
  console.info(JSON.stringify({fixture:'phrase-first creation',saveFailures:1,prematureUnlocks:0,samePhraseRetained:true,reloadUnlock:true}));
 }finally{await context.close();await f.close();await rm(faultFile,{force:true});}
});
