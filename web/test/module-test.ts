import {test as base} from "@playwright/test";
import {createServer} from "vite";

// Share only the module server. Each test still gets a fresh browser context.
// Loading a static asset gives the page a local origin without starting the app.
export const test=base.extend<{}, {moduleURL:string;native:boolean}>({
  native:[false,{scope:"worker",option:true}],
  moduleURL:[async({native},use)=>{
    const server=await createServer({configFile:"web/vite.config.ts",
      // These pages import modules directly. Discover dependencies before a
      // fresh context opens so Vite never reloads mid-recovery.
      mode:native?"native":"development",
      cacheDir:native?"../.local/vite-module-native":"../.local/vite-module-test",
      optimizeDeps:{entries:[
        "test/receive-tools-fixture.tsx","src/wallet/worker.ts","src/wallet/lnurl-payer.worker.ts",
        ...native?["test/installed-tools-fixture.tsx","test/trade-notifications-browser.tsx","trade-lab.html"]:[
          "test/funding-review-browser.tsx","test/help-tip-browser.tsx","test/market-read-browser.tsx",
          "test/receiving-order-browser.ts","test/pending-activity-browser.tsx",
          "src/wallet/keys.ts","src/wallet/recovery.ts","src/trade/browser-notifications.ts",
        ],
      ]},
      server:{host:"127.0.0.1",port:0,strictPort:false,hmr:false}});
    try{
      await server.listen();
      const address=server.httpServer?.address();
      if(!address||typeof address==="string")throw new Error("Missing fixture port.");
      await use(`http://127.0.0.1:${address.port}/wasm_exec.js`);
    }finally{
      await server.close();
    }
  },{scope:"worker"}],
  baseURL:async({moduleURL},use)=>use(new URL(moduleURL).origin),
});
