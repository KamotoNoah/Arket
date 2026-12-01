import {test,expect} from "@playwright/test";
import {ArkAddress,DelegateVtxo,Transaction,SingleKey} from "@arkade-os/sdk";
import {boardingFixture} from "./boarding-fixture";
import {createWallet,unlockWallet,navigate,confirmOffer,prepareOfferReview} from "./helpers";
import {observeWallet,walletState} from "../../scripts/live-lightning";
import {uiCapture} from "./ui-review";

for(const width of [1440,390])test(`default offline renewal, pause and exact reload recovery at ${width}px`,async({browser})=>{
  const f=await boardingFixture({delegate:true}),context=await browser.newContext({viewport:{width,height:900}}),delegate=SingleKey.fromRandomBytes();
  const requests:{proof:string;message:string;forfeits:string[];rejectReplace:boolean}[]=[];
  await observeWallet(context);
  let lose=false;
  await context.route("**/delegate/v1/delegator/info",async route=>route.fulfill({json:{pubkey:"02"+Buffer.from(await delegate.xOnlyPublicKey()).toString("hex"),fee:"0",delegateAddress:await delegateAddress()}}));
  async function delegateAddress(){
    // Fee is zero, but the SDK still requires a valid public address in metadata.
    const key=await delegate.xOnlyPublicKey();
    return new DelegateVtxo.Script({pubKey:key,delegatePubKey:key,serverPubKey:key,csvTimelock:{type:"seconds",value:2048n}}).address("tark",key).encode();
  }
  await context.route("**/delegate/v1/delegate",async route=>{
    const data=route.request().postDataJSON();requests.push({proof:data.intent.proof,message:data.intent.message,forfeits:data.forfeit_txs,rejectReplace:data.reject_replace});
    if(lose){lose=false;return route.abort();}
    return route.fulfill({json:{}});
  });
  await context.route("https://**",route=>route.abort());
  try{
    const page=await context.newPage();await page.goto(f.url);await createWallet(page);
    const setting=page.getByRole("checkbox",{name:"Allow offline renewal",exact:true});await expect(setting).toBeChecked();
    await navigate(page,"Home");await page.getByRole("button",{name:"Create offer",exact:true}).click();
    await prepareOfferReview(page,{method:"Wise"});await confirmOffer(page);
    await expect(page.locator('[data-trade-state="draft"]')).toBeVisible();
    expect(f.calls.submitArk).toBe(0);expect(requests).toHaveLength(0);
    await navigate(page,"Settings");
    await setting.scrollIntoViewIfNeeded();await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await uiCapture(page,"delegation",`settings-${width}`,true);
    await setting.uncheck();await expect(setting).toBeEnabled();await page.getByRole("button",{name:"Lock wallet",exact:true}).click();await unlockWallet(page);await expect(setting).not.toBeChecked();
    await navigate(page,"Home");await page.getByRole("button",{name:"Receive",exact:true}).click();const address=(await page.locator("[data-receive-code]").textContent())!;await page.keyboard.press("Escape");
    await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);
    await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");expect(requests).toHaveLength(0);
    await navigate(page,"Settings");lose=true;await setting.check();
    await expect.poll(()=>requests.length).toBe(1);expect(requests[0].rejectReplace).toBe(false);
    const proof=Transaction.fromPSBT(Buffer.from(requests[0].proof,"base64"));expect(proof.getOutput(0).amount).toBe(42000n);
    await navigate(page,"Home");await expect(page.getByText("42,000 sats awaiting offline renewal confirmation",{exact:true})).toBeVisible();
    await uiCapture(page,"delegation",`pending-home-${width}`,true);
    if(width===1440){
      await page.getByRole("button",{name:"Review renewal",exact:true}).click();
      await page.getByRole("button",{name:"Retry saved renewal"}).click();
    }else{
      await page.reload();await unlockWallet(page);await expect(setting).toBeChecked();
    }
    await expect.poll(()=>requests.length,{timeout:15000}).toBeGreaterThanOrEqual(2);
    expect(requests.every(request=>JSON.stringify(request)===JSON.stringify(requests[0]))).toBe(true);
    expect(requests).toHaveLength(2);
    await navigate(page,"Home");await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
    await uiCapture(page,"delegation",`recovered-home-${width}`,true);
    expect(f.calls.register).toBe(0);expect(f.calls.submitArk).toBe(0);
  }catch(error){const page=context.pages()[0];const state=page?await walletState(page).catch(()=>undefined):undefined;console.info(JSON.stringify({delegateFixture:true,width,requests:requests.length,available:state?.availableSats,total:state?.totalSats,connected:state?.connected,enabled:state?.delegationEnabled,known:state?.inputBindingsKnown,bitcoin:f.calls.bitcoin,vtxos:f.calls.vtxos,unexpected:f.calls.unexpected}));throw error;}
  finally{await context.unrouteAll({behavior:"ignoreErrors"});await context.close();await f.close();}
});
