import type {ConnectionStatus} from "../src/ConnectionChoice";
import {expect,type Page} from "@playwright/test";
import {test} from "./module-test";

test.use({native:true});

async function mount(page:Page,host="desktop"){
  await page.goto("/wasm_exec.js");
  await page.addStyleTag({url:"/src/ui/screens.css"});
  const api=await page.evaluateHandle(async host=>{
    let locks=0,takes=0,message:string|undefined,available=true,failRead=false;
    const tray:{enabled:boolean;attention:boolean;unlocked:boolean}[]=[];
    let held:Promise<void>|undefined,release:(()=>void)|undefined;
    const signal=(key:string)=>window.dispatchEvent(new Event("arket-"+key));
    Object.assign(window,{
      __ARKET_NATIVE_IDENTITY__:{network:"mainnet",coordinator:"native-test",service:"a".repeat(64)},
      ...(host==="android"?{arketAndroidShell:true}:host==="ios"?{arketMobileShell:true}:{}),
      ...host==="web"?{}:{__TAURI__:{core:{invoke:async(command:string,args:typeof tray[number])=>{
        if(command==="desktop_status"){tray.push(args);return available;}
        if(command==="take_payment_request"){
          takes++;
          if(failRead){failRead=false;throw Error("Route changing");}
          const text=message;message=undefined;await held;return text?{text}:null;
        }
        throw Error(command);
      }}}},
    });
    window.addEventListener("arket-lock",()=>locks++);
    const tools:typeof import("./installed-tools-fixture")=await import(/* @vite-ignore */ "/test/"+"installed-tools-fixture.tsx");
    tools.mount();
    return {signal,tray,stats:()=>({locks,takes}),image:tools.imageInput,disableTray:()=>{available=false;},
      failOnce(){failRead=true;},
      hold(){held=new Promise(resolve=>{release=resolve;});},resume(){release?.();held=undefined;},
      arrive(text:string){message=text;signal("request-ready");}};
  },host);
  await expect(page.getByText("Unlock",{exact:true})).toBeVisible();
  return api;
}

test("desktop shortcuts navigate and lock without disturbing a review",async({page})=>{
  const api=await mount(page);
  await page.getByText("Unlock",{exact:true}).click();
  await page.keyboard.press("Control+k");
  const input=page.getByRole("combobox");
  await expect(input).toBeFocused();
  await input.fill("trad");await input.press("Enter");
  await expect(page.locator("output")).toHaveText("Trades");
  await page.keyboard.press("Control+,");
  await expect(page.locator("output")).toHaveText("Settings");
  await page.keyboard.press("Control+r");
  await expect(page.getByRole("dialog",{name:"receive"})).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+Shift+s");
  await expect(page.getByRole("dialog",{name:"send"})).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByText("Review",{exact:true}).click();
  for(const key of ["Control+k","Control+r","Control+Shift+s","Control+,","Control+l"])await page.keyboard.press(key);
  await expect(page.getByRole("dialog",{name:"Review payment"})).toBeVisible();
  expect(await api.evaluate(v=>v.stats().locks)).toBe(1);
});

test("tray preference is off by default, persists, and reverts when the host is unavailable",async({page})=>{
  const api=await mount(page);
  const keep=page.getByRole("checkbox",{name:/Keep Arket/});
  await expect(keep).not.toBeChecked();
  await keep.check();
  await expect.poll(()=>api.evaluate(v=>v.tray.at(-1))).toEqual({enabled:true,attention:false,unlocked:false});
  await page.getByText("Unlock",{exact:true}).click();
  await api.evaluate(v=>v.signal("commands"));
  await page.getByRole("option",{name:"Trades"}).click();
  await expect.poll(()=>api.evaluate(v=>v.tray.at(-1))).toEqual({enabled:true,attention:true,unlocked:true});
  const again=await mount(page);
  await expect(keep).toBeChecked();
  await keep.uncheck();
  await again.evaluate(v=>v.disableTray());
  await keep.click();
  await expect(keep).not.toBeChecked();
  await expect(page.getByText(/No system tray/)).toBeVisible();
});

for(const shell of ["desktop","android","ios"])test(shell+" waits for unlock, never overwrites a draft or review, and reads a QR locally",async({page})=>{
  const api=await mount(page,shell);
  if(shell!=="desktop")await expect(page.getByRole("checkbox",{name:/Keep Arket/})).toHaveCount(0);
  const request="bitcoin:tb1qabc?amount=0.1";
  await api.evaluate((v,q)=>v.arrive(q),request);
  expect(await api.evaluate(v=>v.stats().takes)).toBe(0);
  await page.getByText("Unlock",{exact:true}).click();
  const recipient=page.getByLabel("Recipient");
  await expect(recipient).toHaveValue(request);
  await recipient.fill("draft");
  await api.evaluate(v=>v.arrive("alice@example.org"));
  await expect(recipient).toHaveValue("draft");
  expect(await api.evaluate(v=>v.stats().takes)).toBe(1);
  await page.keyboard.press("Escape");
  await expect(recipient).toHaveValue("alice@example.org");
  await page.keyboard.press("Escape");
  await page.getByText("Review",{exact:true}).click();
  await api.evaluate(v=>v.arrive("lightning:bob@example.org"));
  await expect(page.getByRole("dialog",{name:"Review payment"})).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(recipient).toHaveValue("lightning:bob@example.org");
  await page.keyboard.press("Escape");
  expect(await api.evaluate(v=>v.image(false))).toBe("lightning:alice@example.org");
  expect(await api.evaluate(v=>v.image(true))).toBe("invalid");
});

test("browser windows retain their shortcuts without native commands",async({page})=>{
  const api=await mount(page,"web");
  await page.getByText("Unlock",{exact:true}).click();
  await api.evaluate(v=>{v.signal("commands");v.signal("receive");v.arrive("alice@example.org");});
  expect(await page.evaluate(()=>document.dispatchEvent(new KeyboardEvent("keydown",{ctrlKey:true,key:"r",cancelable:true,bubbles:true})))).toBe(true);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await api.evaluate(v=>v.stats().takes)).toBe(0);
});

async function showConnection(page:Page,state:ConnectionStatus,android=false){
  await page.addInitScript(({state,android})=>{
    Object.assign(window,{arketAndroidShell:android,__TAURI__:{core:{invoke:async(command:string,args?:{choice:string})=>{
      if(command==="connection_choice")return state;
      if(command==="set_connection"&&args?.choice==="tor"){
        state={...state,saved:"tor",status:"offline",processRoute:android?"tor":null};
        throw "Could not start Tor.";
      }
      throw Error("Unexpected route command");
    }}}});
  },{state,android});
  await page.goto("/connection.html");
}

test("a running route needs a restart only when it changes",async({page})=>{
  await showConnection(page,{saved:"direct",status:"running",torAvailable:true,directAvailable:true,processRoute:"direct"});
  await expect(page.getByRole("radio",{name:/Direct connection/i})).toBeChecked();
  await expect(page.getByRole("button",{name:"Done"})).toBeEnabled();
  await page.getByRole("radio",{name:/Use Tor/i}).check();
  await expect(page.getByRole("button",{name:"Save and restart"})).toBeEnabled();
});

test("an unavailable Tor-only installation cannot select Direct",async({page})=>{
  await showConnection(page,{saved:"tor",status:"offline",torAvailable:false,directAvailable:false,processRoute:"tor"},true);
  await expect(page.getByRole("button",{name:"Retry Tor"})).toBeDisabled();
  await expect(page.getByRole("radio")).toHaveCount(0);
  await expect(page.getByText("Tor is unavailable right now.")).toBeVisible();
});

test("a failed saved Tor startup leaves Tor selected for retry",async({page})=>{
  await showConnection(page,{saved:"tor",status:"starting",torAvailable:true,directAvailable:true,processRoute:null});
  await expect(page.getByText("Could not start Tor.")).toBeVisible();
  await expect(page.getByRole("radio",{name:/Use Tor/i})).toBeChecked();
  await expect(page.getByRole("button",{name:"Retry Tor"})).toBeEnabled();
});

test("after a failed Android Tor attempt a change to Direct requires reopening",async({page})=>{
  await showConnection(page,{saved:null,status:"first",torAvailable:true,directAvailable:true,processRoute:null},true);
  await page.getByRole("radio",{name:/Use Tor/i}).check();
  await page.getByRole("button",{name:"Continue"}).click();
  await expect(page.getByRole("button",{name:"Retry Tor"})).toBeEnabled();
  await page.getByRole("radio",{name:/Direct connection/i}).check();
  await expect(page.getByRole("button",{name:"Save and close"})).toBeEnabled();
});

for(const prior of ["direct","tor"] as const)test("after Android logout the previous "+prior+" route stays unselected and changes warn of restart",async({page})=>{
  await showConnection(page,{saved:null,status:"first",torAvailable:true,directAvailable:true,processRoute:prior},true);
  const direct=page.getByRole("radio",{name:/Direct connection/i});
  const tor=page.getByRole("radio",{name:/Tor/i});
  await expect(page.getByRole("button",{name:"Continue"})).toBeDisabled();
  await expect(direct).not.toBeChecked();
  await expect(tor).not.toBeChecked();
  await (prior==="direct"?tor:direct).check();
  await expect(page.getByText(/Arket will close/)).toBeVisible();
  await expect(page.getByRole("button",{name:"Save and close"})).toBeEnabled();
  await (prior==="tor"?tor:direct).check();
  await expect(page.getByRole("button",{name:"Continue"})).toBeEnabled();
  await expect(page.getByText(/Arket will close/)).toHaveCount(0);
});

async function mobileSession(page:Page){
  await page.goto("/wasm_exec.js");
  return page.evaluateHandle(async()=>{
    const calls:string[]=[];
    let finish!:()=>void;
    const result=new Promise<void>(resolve=>{finish=resolve;});
    Object.assign(window,{
      __ARKET_NATIVE_IDENTITY__:{network:"mainnet",coordinator:"native-test",service:"a".repeat(64)},
      arketAndroidShell:true,
      __TAURI__:{core:{invoke:async(command:string,args?:{action:string})=>{
        calls.push(args?.action??command);
        if(command==="leave_wallet")throw Error("Could not open connection settings.");
        if(args?.action==="unlock"){await result;return {key:btoa("a".repeat(32))};}
        if(args?.action==="status")return {enabled:true,available:true};
      }}},
    });
    const tools:typeof import("./installed-tools-fixture")=await import(/* @vite-ignore */ "/test/"+"installed-tools-fixture.tsx");
    return {...await tools.walletSession(),calls,finish};
  });
}
test("a device lock during a biometric prompt rejects the old key but allows the next status check",async({page})=>{
  const api=await mobileSession(page);
  await api.evaluate(async v=>{await v.prepareVault();v.lock();});
  const stale=api.evaluate(v=>v.biometric().then(()=>"accepted",e=>e.message));
  await expect.poll(()=>api.evaluate(v=>v.calls.includes("unlock"))).toBe(true);
  const status=await api.evaluate(async v=>{
    window.dispatchEvent(new Event("arket-lock"));
    const check=v.access().catch(()=>undefined);
    v.finish();
    return check;
  });
  expect(await stale).toMatch(/Wallet changed/);
  expect(await api.evaluate(v=>v.commands)).not.toContain("unlock");
  expect(status?.enabled).toBe(true);
  expect(await api.evaluate(v=>v.calls)).toEqual(["unlock","status"]);
});
test("a failed connection reset after logout never asks to unlock a deleted vault",async({page})=>{
  const api=await mobileSession(page);
  expect(await api.evaluate(v=>v.signOut())).toBe(false);
  await expect(page.getByText(/saved sign-in was removed/)).toBeVisible();
  await expect(page.getByRole("button",{name:/Unlock|Create wallet/})).toHaveCount(0);
  await page.getByRole("button",{name:"Retry connection settings"}).click();
  await expect.poll(()=>api.evaluate(v=>v.calls.filter(c=>["disable","leave_wallet"].includes(c)))).toEqual(["disable","leave_wallet","leave_wallet"]);
});
test("an offline callback cancels a queued transport wake despite a stale online flag",async({page})=>{
  const api=await mobileSession(page);
  await page.clock.install();
  await api.evaluate(()=>{for(const event of ["arket-wake","arket-offline","focus"])window.dispatchEvent(new Event(event));});
  await page.clock.fastForward(250);
  expect(await api.evaluate(v=>v.commands)).not.toContain("resume");
  await api.evaluate(()=>window.dispatchEvent(new Event("arket-network")));
  await page.clock.fastForward(250);
  expect(await api.evaluate(v=>v.commands.filter(m=>m==="resume"))).toHaveLength(1);
});
test("an active trade can reconnect in the background while a foreground wake is queued",async({page})=>{
  const api=await mobileSession(page);
  await page.clock.install();
  await api.evaluate(v=>{
    window.dispatchEvent(new Event("arket-wake"));
    v.hide();
    window.dispatchEvent(new Event("arket-network"));
  });
  await page.clock.fastForward(250);
  expect(await api.evaluate(v=>v.commands.filter(m=>m==="resume"))).toHaveLength(1);
});

async function walletPanel(page:Page,mode:"phrase"|"lock"|"pay"|"unlock"|"settling",host:string,enrolled=true,holdStatus=false){
  await page.goto("/wasm_exec.js");
  await page.addStyleTag({url:"/src/ui/screens.css"});
  return page.evaluateHandle(async({host,mode,enrolled,holdStatus})=>{
    const copies:string[]=[],screens:boolean[]=[];
    Object.assign(window,{
      __ARKET_NATIVE_IDENTITY__:{network:"mainnet",coordinator:"native-test",service:"a".repeat(64)},
      ...(host==="android"?{arketAndroidShell:true}:host==="ios"?{arketMobileShell:true}:{}),
      __TAURI__:{core:{invoke:async(command:string,args?:{active:boolean;text:string})=>{
        if(command==="protect_screen")screens.push(args!.active);
        if(command==="copy_private")copies.push(args!.text);
        if(command==="take_payment_request"&&(mode==="pay"||mode==="settling"))return {text:"ark:tark1payment"};
      }}},
    });
    const tools:typeof import("./installed-tools-fixture")=await import(/* @vite-ignore */ "/test/"+"installed-tools-fixture.tsx");
    return {...await tools.walletScreen(mode,enrolled,holdStatus),copies,screens};
  },{host,mode,enrolled,holdStatus});
}
test("the wallet protects both phrase copies and conceals words on suspend",async({page})=>{
  const api=await walletPanel(page,"phrase","android");
  await page.getByRole("button",{name:"Create wallet"}).click();
  await expect.poll(()=>api.evaluate(v=>v.screens.at(-1))).toBe(true);
  await page.getByRole("button",{name:"Show phrase"}).click();
  await page.getByRole("button",{name:"Copy recovery phrase"}).click();
  expect(await api.evaluate(v=>v.copies[0]===v.words)).toBe(true);
  const word=page.getByText("fixture1",{exact:true});
  await word.evaluate(el=>{
    const range=document.createRange();range.selectNodeContents(el);
    window.getSelection()?.removeAllRanges();window.getSelection()?.addRange(range);
    el.dispatchEvent(new ClipboardEvent("copy",{bubbles:true,cancelable:true}));
  });
  await expect.poll(()=>api.evaluate(v=>v.copies.at(-1))).toBe("fixture1");
  // A drag can start in the instruction above the words.
  expect(await word.evaluate(el=>{
    const range=document.createRange();
    range.setStartBefore(el.closest("[data-phrase-grid]")!);
    range.setEndAfter(el);
    window.getSelection()?.removeAllRanges();window.getSelection()?.addRange(range);
    return el.dispatchEvent(new ClipboardEvent("copy",{bubbles:true,cancelable:true}));
  })).toBe(false);
  await expect.poll(()=>api.evaluate(v=>v.copies.length)).toBe(3);
  await api.evaluate(()=>window.dispatchEvent(new Event("arket-suspend")));
  await expect(word).toHaveCount(0);
});
for(const host of ["android","ios","desktop"])test(host+" limits biometric controls to the supported mobile wallet",async({page})=>{
  const api=await walletPanel(page,"lock",host);
  await expect(page.getByText("Lock now")).toBeVisible();
  const enable=page.getByRole("button",{name:"Enable biometric unlock",exact:true});
  if(host==="desktop"){await expect(enable).toHaveCount(0);return;}
  await enable.click();
  const dialog=page.getByRole("dialog",{name:"Enable biometric unlock"});
  await dialog.getByLabel("Wallet password").fill("fixture password");
  await dialog.getByRole("button",{name:"Confirm with biometrics"}).click();
  const remove=page.getByRole("button",{name:"Remove biometric unlock"});
  await expect(remove).toBeVisible();
  expect(await api.evaluate(v=>v.stats().enabled)).toBe(true);
  await remove.click();
  await expect(enable).toBeVisible();
  expect(await api.evaluate(v=>v.stats().enabled)).toBe(false);
});
test("Android updates wallet settings on return from system enrollment without enabling wallet access",async({page})=>{
  const api=await walletPanel(page,"lock","android",false);
  const enable=page.getByRole("button",{name:"Enable biometric unlock",exact:true});
  const setup=page.getByRole("button",{name:"Set up device biometrics"});
  await expect(enable).toHaveCount(0);
  await setup.click();
  await expect.poll(()=>api.evaluate(v=>v.trace)).toEqual(["enrolled"]);
  await api.evaluate(()=>window.dispatchEvent(new Event("arket-wake")));
  await expect(enable).toBeVisible();
  await expect(setup).toHaveCount(0);
  expect(await api.evaluate(v=>v.stats().enabled)).toBe(false);
});
test("locking just after enrollment waits for an explicit unlock",async({page})=>{
  const api=await walletPanel(page,"lock","ios");
  await page.getByRole("button",{name:"Enable biometric unlock",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"Enable biometric unlock"});
  await dialog.getByLabel("Wallet password").fill("fixture password");
  await dialog.getByRole("button",{name:"Confirm with biometrics"}).click();
  await expect(page.getByRole("button",{name:"Remove biometric unlock"})).toBeVisible();
  await page.getByRole("button",{name:"Lock now"}).click();
  const unlock=page.getByRole("button",{name:"Unlock with biometrics"});
  await expect(unlock).toBeVisible();
  expect(await api.evaluate(v=>v.stats().prompts)).toBe(0);
  await unlock.click();
  await expect.poll(()=>api.evaluate(v=>v.stats().prompts)).toBe(1);
});

test("a delayed biometric status never takes over a password in progress",async({page})=>{
  const api=await walletPanel(page,"unlock","android",true,true);
  const password=page.locator('input[type="password"]:visible');
  await password.fill("typing test password");
  await api.evaluate(v=>v.releaseStatus());
  await expect(page.getByRole("button",{name:"Unlock with biometrics"})).toBeVisible();
  expect(await api.evaluate(v=>v.stats().prompts)).toBe(0);
  await expect(password).toHaveValue("typing test password");
});

test("a device lock during the launch probe suppresses the automatic prompt",async({page})=>{
  const api=await walletPanel(page,"unlock","ios",true,true);
  await expect(page.locator('input[type="password"]:visible')).toBeVisible();
  await api.evaluate(v=>{window.dispatchEvent(new Event("arket-lock"));v.releaseStatus();});
  await expect(page.getByRole("button",{name:"Unlock with biometrics"})).toBeVisible();
  expect(await api.evaluate(v=>v.stats().prompts)).toBe(0);
});

test("without an enrolled biometric the password is available immediately",async({page})=>{
  const api=await walletPanel(page,"unlock","android",false);
  await expect(page.locator('input[type="password"]:visible')).toHaveCount(1);
  await expect(page.getByRole("button",{name:"Unlock with biometrics"})).toHaveCount(0);
  expect(await api.evaluate(v=>v.stats().prompts)).toBe(0);
});
test("a cancelled biometric prompt still allows a password and does not loop",async({page})=>{
  const api=await walletPanel(page,"unlock","ios");
  await expect.poll(()=>api.evaluate(v=>v.stats().prompts)).toBe(1);
  await page.getByRole("button",{name:"Use wallet password"}).click();
  await expect(page.locator('input[type="password"]:visible')).toHaveCount(1);
  await api.evaluate(()=>window.dispatchEvent(new Event("arket-wake")));
  expect(await api.evaluate(v=>v.stats().prompts)).toBe(1);
});
test("the wallet routes shared input to the existing payment parser without submitting",async({page})=>{
  const api=await walletPanel(page,"pay","android");
  const dialog=page.getByRole("dialog",{name:"Send Bitcoin"});
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/Shared request/)).toBeVisible();
  await expect.poll(()=>api.evaluate(v=>v.trace)).toEqual(["parse"]);
});

test("a new shared request waits until a saved withdrawal clears the send dialog",async({page})=>{
  const api=await walletPanel(page,"settling","android");
  await expect(page.getByText("Waiting on a saved withdrawal").first()).toBeVisible();
  await api.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  const dialog=page.getByRole("dialog",{name:"Send Bitcoin"});
  await expect(dialog).toHaveCount(0);
  expect(await api.evaluate(v=>v.trace)).toEqual([]);
  await api.evaluate(v=>v.settle());
  await expect(dialog.getByText(/Shared request/)).toBeVisible();
  await expect.poll(()=>api.evaluate(v=>v.trace)).toEqual(["parse"]);
});

test("the desktop Receive shortcut still works while an outgoing request waits",async({page})=>{
  const api=await walletPanel(page,"settling","desktop");
  await expect(page.getByText("Waiting on a saved withdrawal").first()).toBeVisible();
  await api.evaluate(()=>window.dispatchEvent(new Event("arket-receive")));
  await expect(page.getByRole("dialog",{name:"Receive Bitcoin"})).toBeVisible();
  expect(await api.evaluate(v=>v.trace)).toEqual([]);
});

test("an unavailable launch probe stays quiet until the next wake",async({page})=>{
  const api=await mount(page,"ios");
  await api.evaluate(v=>{v.arrive("lightning:later@example.org");v.failOnce();});
  await page.getByText("Unlock",{exact:true}).click();
  await expect.poll(()=>api.evaluate(v=>v.stats().takes)).toBe(1);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await api.evaluate(v=>v.signal("wake"));
  await expect(page.getByLabel("Recipient")).toHaveValue("lightning:later@example.org");
  expect(await api.evaluate(v=>v.stats().takes)).toBe(2);
});

test("an interrupted import survives connectivity changes but never crosses unlocks",async({page})=>{
  const api=await mount(page,"android");
  await page.getByText("Unlock",{exact:true}).click();
  const reads=()=>api.evaluate(v=>v.stats().takes);
  await expect.poll(reads).toBe(1);
  await api.evaluate(v=>{v.hold();v.arrive("lightning:old@example.org");});
  await expect.poll(reads).toBe(2);
  await page.getByText("Disconnect",{exact:true}).click();
  await api.evaluate(v=>v.resume());
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByText("Connect",{exact:true}).click();
  await expect(page.getByLabel("Recipient")).toHaveValue("lightning:old@example.org");
  expect(await reads()).toBe(2);
  await page.keyboard.press("Escape");
  await api.evaluate(v=>{v.hold();v.arrive("lightning:second@example.org");});
  await expect.poll(reads).toBe(3);
  await page.getByText("Lock",{exact:true}).click();
  await api.evaluate(v=>v.resume());
  await page.getByText("Unlock",{exact:true}).click();
  await expect.poll(reads).toBe(4);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("switching to a bank app copies only the agreed values and never marks a payment sent",async({page})=>{
  await page.setViewportSize({width:375,height:690});
  await page.addInitScript(()=>{
    const copies:string[]=[];
    Object.assign(window,{
      arketMobileShell:true,
      __ARKET_NATIVE_IDENTITY__:{network:"mutinynet",coordinator:"native-test",service:"a".repeat(64)},
      __TAURI__:{core:{invoke:async(command:string,args:{text:string})=>{
        if(command==="copy_private")copies.push(args.text);
      }}},
      copies,
    });
  });
  const room="/trade-lab.html?frame=1&state=funded&maker=seller&viewer=";
  const amount=page.getByRole("button",{name:"Copy payment amount"});
  const message=page.getByRole("button",{name:"Copy payment details from message"});
  const copies=()=>page.evaluate(()=>(window as unknown as {copies:string[]}).copies);
  await page.goto(room+"buyer");
  await amount.click();
  await expect.poll(copies).toEqual(["100.00"]);
  await expect(message).toHaveCount(1);
  await message.click();
  const text="The agreed amount is $100.00 USD. Please use the reference from our trade.";
  await expect.poll(copies).toEqual(["100.00",text]);
  await page.getByText(text,{exact:true}).evaluate(node=>{
    const range=new Range();
    range.setStart(node.firstChild!,4);range.setEnd(node.firstChild!,17);
    const selection=window.getSelection()!;
    selection.removeAllRanges();selection.addRange(range);
    node.dispatchEvent(new ClipboardEvent("copy",{bubbles:true,cancelable:true}));
  });
  await expect.poll(copies).toEqual(["100.00",text,"agreed amount"]);
  const place=await page.evaluate(()=>{
    window.scrollTo({top:126,behavior:"instant"});
    window.dispatchEvent(new Event("arket-suspend"));
    const saved=Object.entries(localStorage).find(([k])=>k.endsWith(".mobile-return"))?.[1];
    window.dispatchEvent(new Event("arket-wake"));
    return saved;
  });
  expect(place).toBeTruthy();
  expect(place).not.toMatch(/lab-only|lab-account|agreed amount|100\.00/);
  await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","funded");
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  // Reopen with a fresh document, so browser scroll restoration can't
  // accidentally satisfy the wallet's own bookmark test.
  await page.goto("about:blank");
  await page.goto(room+"buyer");
  await expect(amount).toBeVisible();
  const target=JSON.parse(place!).y;
  expect(target).toBeGreaterThan(0);
  await expect.poll(()=>page.evaluate(()=>window.scrollY)).toBe(target);
  await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","funded");
  for(const who of ["seller","buyer&scenario=stale"]){
    await page.goto(room+who);
    await expect(page.getByText(text,{exact:true})).toBeVisible();
    await expect(amount).toHaveCount(0);
    await expect(message).toHaveCount(0);
  }
});

for(const shell of ["arketAndroidShell","arketMobileShell"]){
  test(`the installed ${shell} shares the exact payment request`,async({page})=>{
    await page.goto("/wasm_exec.js");
    const request=await page.evaluate(async shell=>{
      Object.assign(window,{
        [shell]:true,
        __ARKET_NATIVE_IDENTITY__:{network:"mutinynet",coordinator:"native-test",service:"a".repeat(64)},
        __TAURI__:{core:{invoke:async(command:string,args:object)=>{
          document.body.dataset.nativeShare=JSON.stringify({command,args});
        }}},
      });
      const fixture=await import(/* @vite-ignore */ "/test/"+"receive-tools-fixture.tsx");
      fixture.mount();
      return fixture.request;
    },shell);
    await page.getByRole("button",{name:"Share address",exact:true}).click();
    await expect(page.locator("body")).toHaveAttribute("data-native-share",JSON.stringify({command:"share_payment_request",args:{text:request}}));
    await expect(page.getByText("Share address",{exact:true})).toHaveCount(0);
  });
}

for(const shell of ["arketAndroidShell","arketMobileShell","browser"]){
  test(`trade feedback uses one haptic path and reserves confirmation for completion on ${shell}`,async({page})=>{
    await page.addInitScript(shell=>{
      const pulses:unknown[]=[];
      Object.assign(window,{pulses,__ARKET_NATIVE_IDENTITY__:{network:"mutinynet",coordinator:"native-test",service:"a".repeat(64)}});
      if(shell!=="browser")Object.assign(window,{
        [shell]:true,
        __TAURI__:{core:{invoke:async(command:string,args:{kind:string})=>pulses.push([command,args.kind])}},
      });
      Object.defineProperty(navigator,"vibrate",{value:(pattern:unknown)=>pulses.push(pattern)});
    },shell);
    const pulses=()=>page.evaluate(()=>(window as typeof window & {pulses:unknown[]}).pulses);
    await page.goto("/trade-lab.html?frame=1&state=payment_sent&maker=buyer&viewer=seller");
    await page.getByRole("button",{name:"Release Bitcoin",exact:true}).click();
    const native=shell!=="browser";
    expect(await pulses()).toEqual(native?[["trade_haptic","tick"]]:[6]);
    // Model the time spent reviewing the confirmation.
    await page.waitForTimeout(120);
    await page.getByRole("button",{name:"Confirm payment and release",exact:true}).click();
    await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","completed");
    await expect.poll(pulses).toEqual(native
      ? ["tick","press","confirm"].map(kind=>["trade_haptic",kind])
      : [6,12,[9,52,16]]);
  });
}
