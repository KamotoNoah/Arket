import {test,expect} from "@playwright/test";
import {createServer} from "vite";
// The headless shell denies Notification.permission even after a test grant.
test.use({channel:"chromium"});

test("mobile fallback displays a local notification without taking over wallet pages",async({page,context,browserName})=>{
  test.skip(browserName!=="chromium","Uses Chromium's local notification permission.");
  const server=await createServer({root:"web",configFile:false,server:{host:"127.0.0.1",port:0,hmr:false},
    optimizeDeps:{noDiscovery:true}});
  try{
    await server.listen();
    const address=server.httpServer!.address();
    if(!address||typeof address==="string")throw Error("No fixture port.");
    const origin="http://127.0.0.1:"+address.port;
    await context.grantPermissions(["notifications"],{origin});
    await page.goto(origin+"/wasm_exec.js");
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
  }finally{await server.close();}
});
