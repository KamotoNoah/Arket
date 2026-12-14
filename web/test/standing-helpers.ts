import {expect,type Page} from "@playwright/test";
import {walletState} from "../../scripts/live-lightning";

export async function expectStanding(page:Page,count:number,timeout=30000){
  await expect.poll(async()=>(await walletState(page))?.standing?.count,{timeout}).toBe(count);
}
