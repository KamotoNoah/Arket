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
    let opened=false;
    window.addEventListener("arket-open-updates",()=>{opened=true;});
    await alerts.show("reported");
    const [registration]=await navigator.serviceWorker.getRegistrations();
    return {
      controlled:!!navigator.serviceWorker.controller,scope:registration.scope,
      opened:()=>opened,
      titles:async()=>(await registration.getNotifications()).map(item=>item.title),
      replace:()=>alerts.show("multiple"),
      async subscribed(hint:boolean){
        if(hint)localStorage.setItem(api.pushExpiryKey,String(Date.now()/1000+600));
        else{
          localStorage.removeItem(api.pushExpiryKey);
          Object.defineProperty(PushManager.prototype,"getSubscription",{value:async()=>({})});
        }
        await alerts.show("reported","private-portrait");
        return (await registration.getNotifications({tag:api.pushTag})).map(n=>[n.title,n.body,new URL(n.icon).pathname,n.data]);
      },
      clear(){alerts.clear();stop?.();},
    };
  });
  expect(await probe.evaluate(p=>p.controlled)).toBe(false);
  expect(await probe.evaluate(p=>p.scope)).toMatch(/\/trade-alerts\/$/);
  await expect.poll(()=>probe.evaluate(p=>p.titles())).toEqual(["Payment reported"]);
  // Verify the browser-generated client ID resolves the correct tab even
  // though the wallet is outside the worker's control.
  const target=await context.serviceWorkers()[0].evaluate(async()=>{
    const scope=globalThis as unknown as {
      registration:ServiceWorkerRegistration;
      clients:{get:(id:string)=>Promise<{url:string;postMessage:(tag:string)=>void}>};
    };
    const [notice]=await scope.registration.getNotifications();
    const tab=await scope.clients.get(notice.data);
    tab.postMessage(notice.tag);
    return tab.url;
  });
  expect(target).toBe(page.url());
  await expect.poll(()=>probe.evaluate(p=>p.opened())).toBe(true);
  await probe.evaluate(p=>p.replace());
  await expect.poll(()=>probe.evaluate(p=>p.titles())).toEqual(["New trade updates"]);
  await probe.evaluate(p=>p.clear());
  await expect.poll(()=>probe.evaluate(p=>p.titles())).toEqual([]);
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
