import {expect} from "@playwright/test";
import {test} from "./module-test";
// Full Chromium honors the permission grant. Use its own notification
// backend so a headless Linux host needs no desktop notification service.
test.use({channel:"chromium",launchOptions:{args:["--disable-features=NativeNotifications"]}});

test("mobile fallback displays a local notification without taking over wallet pages",async({page,context,browserName,moduleURL})=>{
  test.skip(browserName!=="chromium","Uses Chromium's local notification permission.");
  const {origin}=new URL(moduleURL);
  await context.grantPermissions(["notifications"],{origin});
  await page.goto(moduleURL);
  const probe=await page.evaluateHandle(async()=>{
    // Mobile implementations reject the page constructor and require
    // ServiceWorkerRegistration.showNotification(). Use the real SW APIs.
    window.Notification=new Proxy(Notification,{
      get:(target,key)=>Reflect.get(target,key,target),
      construct(){throw new TypeError("Use a service worker");},
    });
    const api:typeof import("../src/trade/browser-notifications")=
      await import(/* @vite-ignore */ "/src/trade/"+"browser-notifications.ts");
    const alerts=api.browserNotifications()!;
    if(!alerts.granted()) throw Error("Notification permission is "+Notification.permission);
    const stop=alerts.listen();
    const opened:string[]=[];
    window.addEventListener("arket-open-updates",()=>opened.push("inbox"));
    await alerts.show("reported",undefined,()=>opened.push("first"));
    const [registration]=await navigator.serviceWorker.getRegistrations();
    return {
      controlled:!!navigator.serviceWorker.controller,scope:registration.scope,
      opened:()=>opened,
      titles:async()=>(await registration.getNotifications()).map(item=>item.title),
      async posted(){
        const [notice]=await registration.getNotifications();
        return {tag:notice.tag,data:notice.data};
      },
      async interrupt(action:"reject"|"clear"){
        let posting!:NotificationOptions;
        const original=ServiceWorkerRegistration.prototype.showNotification;
        ServiceWorkerRegistration.prototype.showNotification=async function(title,options){
          posting=options!;
          if(action==="reject")throw Error("Posting failed");
          alerts.clear();
          await original.call(this,title,options);
        };
        try{await alerts.show("ready",undefined,()=>opened.push("interrupted"));}
        finally{ServiceWorkerRegistration.prototype.showNotification=original;}
        return {tag:posting.tag!,data:posting.data};
      },
      replace:()=>alerts.show("ready",undefined,()=>opened.push("second")),
      group:()=>alerts.show("multiple"),
      async subscribed(hint:boolean){
        if(hint)localStorage.setItem(api.pushExpiryKey,String(Date.now()/1000+600));
        else{
          localStorage.removeItem(api.pushExpiryKey);
          Object.defineProperty(PushManager.prototype,"getSubscription",{value:async()=>({})});
        }
        await alerts.show("reported","private-portrait");
        return (await registration.getNotifications({tag:api.pushTag})).map(n=>[n.title,n.body,new URL(n.icon).pathname,n.data]);
      },
      clear:alerts.clear,stop,
    };
  });
  expect(await probe.evaluate(p=>p.controlled)).toBe(false);
  expect(await probe.evaluate(p=>p.scope)).toMatch(/\/trade-alerts\/$/);
  await expect.poll(()=>probe.evaluate(p=>p.titles())).toEqual(["Payment reported"]);
  // Capture a click before replacement, then deliver it to the actual
  // worker late. A synthetic click has no user gesture to focus the tab.
  const tap=(notice:{tag:string;data:unknown})=>context.serviceWorkers()[0].evaluate(async notice=>{
    let handled:Promise<void>|undefined;
    self.dispatchEvent(Object.assign(new Event("notificationclick"),{
      notification:{...notice,close(){}},
      waitUntil(work:Promise<void>){handled=work;},
    }));
    if(!handled)throw Error("Notification click was ignored");
    try{await handled;}
    catch(error){if(!(error instanceof DOMException&&error.name==="InvalidAccessError"))throw error;}
  },notice);
  const opened=()=>probe.evaluate(p=>p.opened());
  const first=await probe.evaluate(p=>p.posted());
  expect(first.data).toEqual({client:expect.any(String),tap:expect.stringMatching(/^[a-f0-9-]{36}$/)});
  await probe.evaluate(p=>p.interrupt("reject"));
  await tap(first);
  await expect.poll(opened).toEqual(["first"]);
  await probe.evaluate(p=>p.replace());
  await expect.poll(()=>probe.evaluate(p=>p.titles())).toEqual(["Payment window open"]);
  const second=await probe.evaluate(p=>p.posted());
  expect(second.tag).toBe(first.tag);
  expect(second.data.tap).not.toBe(first.data.tap);
  await tap(first);
  await expect.poll(opened).toEqual(["first","inbox"]);
  await tap(second);
  await expect.poll(opened).toEqual(["first","inbox","second"]);
  await probe.evaluate(p=>p.clear());
  await expect.poll(()=>probe.evaluate(p=>p.titles())).toEqual([]);
  await tap(second);
  await expect.poll(opened).toEqual(["first","inbox","second","inbox"]);
  await probe.evaluate(p=>p.group());
  await expect.poll(()=>probe.evaluate(p=>p.titles())).toEqual(["New trade updates"]);
  await tap(await probe.evaluate(p=>p.posted()));
  await expect.poll(opened).toEqual(["first","inbox","second","inbox","inbox"]);
  const interrupted=await probe.evaluate(p=>p.interrupt("clear"));
  await expect.poll(()=>probe.evaluate(p=>p.titles())).toEqual([]);
  await tap(interrupted);
  await expect.poll(opened).toEqual(["first","inbox","second","inbox","inbox","inbox"]);
  await probe.evaluate(p=>p.stop?.());
  for(const hint of [true,false]){
    await probe.evaluate(p=>p.clear());
    await expect.poll(()=>probe.evaluate(p=>p.titles())).toEqual([]);
    expect(await probe.evaluate((p,hint)=>p.subscribed(hint),hint)).toEqual([["Arket","Open the app to check your updates.","/assets/brand/arket-192.png",null]]);
  }
});

test("a push with the wallet closed displays only the local inbox prompt",async({page,context,moduleURL})=>{
  const {origin}=new URL(moduleURL);
  await context.grantPermissions(["notifications"],{origin});
  await page.goto(moduleURL);
  const control=await context.newPage();
  const cdp=await context.newCDPSession(control);
  let registrationId="";
  cdp.on("ServiceWorker.workerRegistrationUpdated",({registrations})=>{
    for(const entry of registrations)if(entry.scopeURL.endsWith("/trade-alerts/"))registrationId=entry.registrationId;
  });
  await cdp.send("ServiceWorker.enable");
  await page.evaluate(async()=>{
    const api:typeof import("../src/trade/browser-notifications")=
      await import(/* @vite-ignore */ "/src/trade/"+"browser-notifications.ts");
    await api.notificationWorker();
  });
  await expect.poll(()=>registrationId).not.toBe("");
  await page.close();
  // Push delivery can return before Chromium finishes posting. Reading the
  // notification store during that write can miss the new entry entirely.
  let displayed=false;
  cdp.on("BackgroundService.backgroundServiceEventReceived",({backgroundServiceEvent:event})=>{
    if(event.serviceWorkerRegistrationId===registrationId&&event.eventName==="Notification displayed")displayed=true;
  });
  await cdp.send("BackgroundService.startObserving",{service:"notifications"});
  await cdp.send("BackgroundService.setRecording",{service:"notifications",shouldRecord:true});
  await cdp.send("ServiceWorker.deliverPushMessage",{origin,registrationId,data:"ignore this untrusted trade ID and URL"});
  await expect.poll(()=>displayed).toBe(true);
  const notices=await context.serviceWorkers()[0].evaluate(async()=>{
    const {registration}=globalThis as unknown as {registration:ServiceWorkerRegistration};
    return (await registration.getNotifications()).map(n=>[n.title,n.body,n.tag,n.data]);
  });
  expect(notices).toEqual([["Arket","Open the app to check your updates.","arket-trades-inbox",null]]);
});
