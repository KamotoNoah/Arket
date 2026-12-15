import {test,expect} from "@playwright/test";
import {createServer} from "vite";

test("native SDK IndexedDB observation ordering preserves the latest Lightning completion",async({page})=>{
 test.setTimeout(60000);
 // The page imports this fixture directly. Discover its dependencies up
 // front so a cold optimizer cannot reload the page during the import.
 const server=await createServer({configFile:"web/vite.config.ts",
  cacheDir:"../.local/vite-receiving-order",optimizeDeps:{entries:["test/receiving-order-browser.ts"]},
  server:{host:"127.0.0.1",port:0,strictPort:false,hmr:false}});
 try{
  await server.listen();const address=server.httpServer!.address();if(!address||typeof address==="string")throw new Error("No isolated module fixture port");
  await page.goto(`http://127.0.0.1:${address.port}/wasm_exec.js`);
  const result=await page.evaluate(async()=>{
   const {probeLightningOrdering}=await import(/* @vite-ignore */ "/test/"+"receiving-order-browser.ts");return probeLightningOrdering();
  });
  console.info(JSON.stringify(result));expect(result.regressions).toBe(0);expect(result.reads).toBe(300);
 }finally{await server.close();}
});
