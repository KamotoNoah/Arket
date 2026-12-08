import {expect,type Page} from "@playwright/test";
import {finalizeEvent} from "nostr-tools/pure";

// Only the external signer is simulated. Both challenge and login go to the real API.
export async function loginFixtureAdmin(page:Page,key:Uint8Array){
  // The fixture supplies Amber’s signed reply below. Prevent the browser
  // from launching an actual desktop application and taking keyboard focus.
  await page.evaluate(()=>{
    if (!("navigation" in window) || !(window.navigation instanceof EventTarget)) return;
    const navigation=window.navigation;
    function preventNativeLaunch(event:Event){
      const {destination}=event as Event & {destination:{url:string}};
      if(destination.url.startsWith("nostrsigner:")){
        event.preventDefault();
        navigation.removeEventListener("navigate",preventNativeLaunch);
      }
    }
    navigation.addEventListener("navigate",preventNativeLaunch);
  });
  await page.route("**/api/admin/challenge",async route=>{
    const reply=await route.fetch(),{pubkey,origin,challenge}=await reply.json();
    const event=finalizeEvent({kind:27235,created_at:Math.floor(Date.now()/1000),content:"",
      tags:[["u",origin+"/api/admin/login"],["method","POST"],["challenge",challenge]]},key);
    expect(event.pubkey).toBe(pubkey);
    await route.fulfill({response:reply});
    await page.getByLabel("Signed event copied by Amber").fill(JSON.stringify(event));
  },{times:1});
  await page.getByRole("button",{name:"Sign in with Amber",exact:true}).click();
  await expect(page.getByLabel("Signed event copied by Amber")).not.toHaveValue("");
  await page.getByRole("button",{name:"Complete sign-in"}).click();
  await expect(page.getByRole("button",{name:"Sign out of dashboard"})).toBeVisible();
}
