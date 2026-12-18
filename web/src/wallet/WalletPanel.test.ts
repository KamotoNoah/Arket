import {test} from "node:test";
import assert from "node:assert/strict";
import React from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {registerHooks} from "node:module";
// Node does not serve Vite asset URLs; keep the real components, substituting
// only the static asset URL (effects and image loading do not run in SSR).
const assets=registerHooks({load(url,context,next){
  if(url.includes("?url"))return {format:"module",source:'export default "fixture-asset"',shortCircuit:true};
  return next(url,context);
}});
const {WalletPanel}=await import("./WalletPanel");
const {SuccessSplash}=await import("../ui/SuccessSplash");
assets.deregister();
Object.assign(globalThis,{React});
const homeControls={hideAmounts:false,onToggleAmounts(){}};
import type {WalletState} from "./types";

test("a saved balance keeps its scene and never grants permission to spend",()=>{
  Object.defineProperty(globalThis,"location",{value:{origin:"http://localhost"},configurable:true});
  const render=(online:boolean,phase:"connecting"|"paused"|"ready",connected=false)=>{
    const state:WalletState={status:"unlocked",connected,totalSats:"42241",availableSats:"42000",
      preparation:{phase,message:phase==="paused"?"Wallet provider unavailable.":undefined}};
    const html=renderToStaticMarkup(React.createElement(WalletPanel,{...homeControls,state,online,
      view:"wallet",onSettings(){},onMarket(){},onCreateOffer(){}})).split('class="settings-page"')[0];
    assert.match(html,/data-illustrated="true".*Last known balance.*42,000/);
    assert.doesNotMatch(html,/42,241|Last checked balance|Your wallet is empty/);
    const buttons=[...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)];
    for(const label of ["Send","Receive","Buy Bitcoin","Create offer"]){
      const control=buttons.find(button=>button[2].replace(/<[^>]*>/g,"").trim().startsWith(label));
      assert.ok(control,label);
      assert.equal(/\bdisabled/.test(control[1]),label==="Send",label);
      if(label==="Send")assert.match(control[1],/button-primary/);
      if(label==="Receive")assert.match(control[1],/button-secondary/);
    }
    return html;
  };
  assert.match(render(true,"connecting"),/Updating balance/);
  assert.match(render(true,"paused"),/Wallet provider unavailable.*Retry connection/);
  const interrupted=render(true,"ready");
  assert.match(interrupted,/Retry balance update/);
  assert.doesNotMatch(interrupted,/Updating balance|Checking wallet balance|Retry connection/);
  for(const offline of [render(false,"paused"),render(false,"ready"),render(false,"connecting",true)])
    assert.doesNotMatch(offline,/Updating balance|Wallet provider unavailable|Retry connection|Retry balance update/);
});

test("offline Home blocks both Send entry shortcuts before the worker detects the lost route",()=>{
  Object.defineProperty(globalThis,"location",{value:{origin:"http://localhost"},configurable:true});
  for(const extra of [{lightningEnabled:true,availableSats:"0"},{marketRecoveryRequired:true,totalSats:"42000"}]){
    const state:WalletState={status:"unlocked",connected:true,...extra};
    const html=renderToStaticMarkup(React.createElement(WalletPanel,{...homeControls,state,online:false,view:"wallet",onSettings(){},onMarket(){}}));
    const send=[...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].find(button=>button[2].replace(/<[^>]*>/g,"").trim()==="Send");
    assert.ok(send);assert.match(send[1],/\bdisabled/);
    assert.match(html,/Last known balance/);
    assert.equal(state.connected,true);
  }
});

test("an unknown balance stays pending rather than zero, and a failed preparation stops loading with a retry",()=>{
  Object.defineProperty(globalThis,"location",{value:{origin:"http://localhost"},configurable:true});
  for(const failed of [false,true]){
    const state:WalletState={status:"unlocked",connected:false,preparation:{phase:failed?"paused":"connecting",message:failed?"The provider is unavailable.":undefined}};
    const html=renderToStaticMarkup(React.createElement(WalletPanel,{...homeControls,state,view:"wallet",onSettings(){},onMarket(){}})).split('class="settings-page"')[0];
    if(failed){assert.doesNotMatch(html,/class="balance-loading"/);assert.match(html,/Balance unavailable|Retry connection/);}
    else{assert.match(html,/Checking wallet balance/);assert.doesNotMatch(html,/0<span>sats/);}
    assert.doesNotMatch(html,/data-wallet-(?:balance|total)|Refresh balance|Wallet companion|Reconnecting to your wallet/);
  }
});

test("Home separates active SDK renewal from a paused provider check and the eligible balance",()=>{
  Object.defineProperty(globalThis,"location",{value:{origin:"http://localhost"},configurable:true});
  for(const phase of ["running","paused"] as const){
    const state:WalletState={status:"unlocked",connected:true,recoveryVerified:true,availableSats:"42000",
      renewal:{phase,stage:phase==="running"?"Renewing your wallet funds":"Waiting for renewal confirmation",reason:phase==="paused"?"outcome":undefined}};
    const html=renderToStaticMarkup(React.createElement(WalletPanel,{...homeControls,state,view:"wallet",onSettings(){},onMarket(){}}));
    assert.match(html,phase==="running"?/Renewing your wallet funds/:/Waiting for renewal confirmation/);
    if(phase==="running")assert.doesNotMatch(html,/outcome unknown|Renewal paused|cancellation result/);
    else assert.match(html,/View details/);
    assert.doesNotMatch(html,/Check progress|Resume saved action|Check saved payment|Wallet ready/);
    const send=[...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)]
      .find(button=>button[2].replace(/<[^>]*>/g,"").trim()==="Send");
    assert.ok(send);
    assert.equal(/\bdisabled/.test(send[1]),phase==="running");
  }
});

test("Home does not call an unresolved SDK payment's balance spendable",()=>{
  Object.defineProperty(globalThis,"location",{value:{origin:"http://localhost"},configurable:true});
  const state:WalletState={status:"unlocked",connected:true,ordinaryCheckNeeded:true,availableSats:"42000"};
  const html=renderToStaticMarkup(React.createElement(WalletPanel,{...homeControls,state,view:"wallet",onSettings(){},onMarket(){}}));
  assert.match(html,/Wallet balance/);assert.match(html,/Your previous payment still needs confirming/);
  assert.doesNotMatch(html,/Available to spend|Usable Ark funds/);
  assert.match(html,/Check pending payments/);
});

test("Settings offers trade navigation alongside the wallet confirmation notice",()=>{
  Object.defineProperty(globalThis,"location",{value:{origin:"http://localhost"},configurable:true});
  const state:WalletState={status:"unlocked",connected:true,ordinaryCheckNeeded:true,ordinaryOutcomeUnknown:true,
    financialRecovery:{unresolved:1,exitTargets:0,backupPending:0,observed:0,pending:{id:"operation",tradeID:"trade"}}};
  const html=renderToStaticMarkup(React.createElement(WalletPanel,{...homeControls,state,view:"settings",settingsSection:"advanced",onSettings(){},onMarket(){},onAllTrades(){}}));
  const recovery=html.split('aria-label="Payment recovery"')[1].split("</section>")[0];
  assert.equal(recovery.match(/feedback-caution/g)?.length,1);
  assert.match(recovery,/A saved trade still has reserved funds/);
  assert.match(recovery,/>View trades<\/button>/);
  assert.match(recovery,/You can still receive Bitcoin/);
});

test("Home excludes small change from both available funds and renewal",()=>{
  Object.defineProperty(globalThis,"location",{value:{origin:"http://localhost"},configurable:true});
  const state:WalletState={status:"unlocked",connected:true,totalSats:"163087",availableSats:"134793",recoverableSats:"28294",renewalSats:"28017"};
  const html=renderToStaticMarkup(React.createElement(WalletPanel,{...homeControls,state,view:"wallet",onSettings(){},onMarket(){}}));
  assert.match(html,/Available balance/);assert.match(html,/data-wallet-balance=""[^>]*>134,793/);
  assert.match(html,/Needs renewal<\/dt><dd>28,017 sats/);
  assert.doesNotMatch(html,/163,087|28,294|277 sats|Below minimum|spending minimum|temporarily unavailable|Available now/);
});

test("small change alone is neither spendable nor an empty wallet",()=>{
  const state:WalletState={status:"unlocked",connected:true,totalSats:"241",availableSats:"0",recoverableSats:"241",renewalSats:"0"};
  const html=renderToStaticMarkup(React.createElement(WalletPanel,{...homeControls,state,view:"wallet",onSettings(){},onMarket(){}}));
  assert.match(html,/Available balance.*data-wallet-balance=""[^>]*>0</);
  assert.doesNotMatch(html,/241 sats|Below minimum|Needs renewal|wallet is empty/);
});

for(const phase of ["records","paused"] as const)
test(`account ${phase} stays contextual while Home shows funds and opens Send`,()=>{
  Object.defineProperty(globalThis,"location",{value:{origin:"http://localhost"},configurable:true});
  const state:WalletState={status:"unlocked",connected:true,totalSats:"42000",availableSats:"42000",marketRecoveryRequired:true,
    preparation:{phase,message:"A recovery service is unavailable.",issue:{kind:"unavailable"}}};
  const html=renderToStaticMarkup(React.createElement(WalletPanel,{...homeControls,state,view:"wallet",onSettings(){},onMarket(){}}));
  // The Home summary opens recovery details without blocking access to Send.
  const home=html.split('class="settings-page"')[0];
  assert.match(home,/42,000/);assert.doesNotMatch(home,/sending is paused|Retry account recovery|wallet-security-line/);
  assert.match(home,/View recovery details/);
  assert.match(home,phase==="paused"?/A recovery service is unavailable/:/Checking trade records/);
  assert.match(home,/data-illustrated="false"/);
  const send=[...home.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].find(button=>button[2].replace(/<[^>]*>/g,"").trim()==="Send");
  assert.ok(send);assert.equal(/\bdisabled/.test(send[1]),false);
});

test("ordinary renewal retry does not require recovery replicas or an account writer",()=>{
  Object.defineProperty(globalThis,"location",{value:{origin:"http://localhost"},configurable:true});
  const state:WalletState={status:"unlocked",connected:true,recoveryVerified:false,
    availableSats:"42000",writer:{owned:false,fence:"0",expiresAt:"",leaseExpired:true}};
  const html=renderToStaticMarkup(React.createElement(WalletPanel,{...homeControls,state,view:"settings",settingsSection:"advanced",onSettings(){},onMarket(){}}));
  const renew=[...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)]
    .find(button=>button[2].replace(/<[^>]*>/g,"").trim()==="Renew expiring Ark funds");
  assert.ok(renew);
  assert.equal(/\bdisabled/.test(renew[1]),false);
});

test("reserved funds do not make Home call a retained wallet empty",()=>{
  Object.defineProperty(globalThis,"location",{value:{origin:"http://localhost"},configurable:true});
  const state:WalletState={status:"unlocked",connected:true,availableSats:"0",financialRecovery:{
    unresolved:1,exitTargets:0,backupPending:0,observed:0,pending:{id:"saved",tradeID:"trade"}}};
  const html=renderToStaticMarkup(React.createElement(WalletPanel,{...homeControls,state,view:"wallet",onSettings(){},onMarket(){}}));
  assert.match(html,/All funds are reserved for unfinished payments or trades/);
  assert.doesNotMatch(html,/Your wallet is empty|Checking your trades/);
});

test("Home distinguishes a proven unsent conversion from an unknown provider outcome",()=>{
  Object.defineProperty(globalThis,"location",{value:{origin:"http://localhost"},configurable:true});
  for(const unsubmitted of [true,undefined] as const){
    const state:WalletState={status:"unlocked",connected:true,availableSats:"0",conversion:{
      phase:"paused",id:"retained-exact-intent",unsubmitted,stage:"Saved conversion needs recovery",
      review:{id:"retained-exact-intent",address:"owned",gross:"42000",fee:"100",net:"41900",inputs:[]}}};
    const html=renderToStaticMarkup(React.createElement(WalletPanel,{...homeControls,state,view:"wallet",onSettings(){},onMarket(){}}));
    assert.match(html,unsubmitted?/pending local recovery before submission/:/needs provider confirmation/);
    assert.doesNotMatch(html,/Your wallet is empty/);
    if(unsubmitted)assert.doesNotMatch(html,/outcome unknown|needs provider confirmation/);
  }
});

test("an SDK withdrawal leaves the saved trade and exit access available",()=>{
 Object.defineProperty(globalThis,"location",{value:{origin:"http://localhost"},configurable:true});
 const state:WalletState={status:"unlocked",connected:true,recoveryVerified:true,
  withdrawal:{phase:"paused",stage:"Waiting for provider confirmation",id:"withdrawal"},
  financialRecovery:{unresolved:1,exitTargets:1,backupPending:0,observed:0,pending:{id:"outgoing",tradeID:"trade"}},
  writer:{owned:true,fence:"1",expiresAt:"",leaseExpired:false}};
 const html=renderToStaticMarkup(React.createElement(WalletPanel,{...homeControls,state,view:"settings",settingsSection:"advanced",onSettings(){},onMarket(){},onAllTrades(){}}));
 assert.match(html,/A saved trade still has reserved funds/);
 assert.match(html,/>View trades<\/button>/);
 assert.match(html,/Saved operation outgoing/);
 assert.match(html,/Disable exit access/);
 assert.doesNotMatch(html,/Review saved withdrawal/);
});

test("web Settings opens on a short menu and keeps recovery and lock actions on their own pages",()=>{
  Object.defineProperty(globalThis,"location",{value:{origin:"http://localhost"},configurable:true});
  const state:WalletState={status:"unlocked",connected:true};
  const settings=(settingsSection:"menu"|"lock"|"recovery")=>renderToStaticMarkup(
    React.createElement(WalletPanel,{...homeControls,state,view:"settings",settingsSection,onSettings(){},onMarket(){}})
  ).split('class="settings-page"')[1];
  const menu=settings("menu").split('<nav aria-label="Settings sections">')[1].split('</nav>')[0];
  assert.match(menu,/Backup &amp; recovery/);
  assert.match(menu,/Advanced tools/);
  assert.doesNotMatch(menu,/aria-label="Connection"|Remove saved sign-in|View recovery phrase/);
  assert.match(settings("lock"),/Remove saved sign-in/);
  assert.match(settings("recovery"),/View recovery phrase/);
});

test("Home hides the headline, balance details and automatic payment amounts together",()=>{
  const state:WalletState={status:"unlocked",connected:true,totalSats:"163087",availableSats:"134793",
    reservedSats:"25000",recoverableSats:"3294",renewalSats:"3017"};
  const home=renderToStaticMarkup(React.createElement(WalletPanel,{...homeControls,state,view:"wallet",
    hideAmounts:true,onSettings(){},onMarket(){}})).split('class="settings-page"')[0];
  assert.match(home,/Show amounts on Home/);
  assert.doesNotMatch(home,/134,793|25,000|3,017|277 sats/);
  assert.equal(home.match(/•••••/g)?.length,3);
  const splash=renderToStaticMarkup(React.createElement(SuccessSplash,{splash:{
    id:"new",direction:"in",amount:134793,channel:"Ark"},hideAmount:true,onDone(){}}));
  assert.match(splash,/Payment received.*•••••/);
  assert.doesNotMatch(splash,/134,793/);
});
