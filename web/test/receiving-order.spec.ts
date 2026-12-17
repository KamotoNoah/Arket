import {expect} from "@playwright/test";
import {test} from "./module-test";

test("native SDK IndexedDB observation ordering preserves the latest Lightning completion",async({page,moduleURL})=>{
  test.setTimeout(60000);
  await page.goto(moduleURL);
  const result=await page.evaluate(async()=>{
   const {probeLightningOrdering}=await import(/* @vite-ignore */ "/test/"+"receiving-order-browser.ts");return probeLightningOrdering();
  });
  console.info(JSON.stringify(result));expect(result.regressions).toBe(0);expect(result.reads).toBe(300);
});
