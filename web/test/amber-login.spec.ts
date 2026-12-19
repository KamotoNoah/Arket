import {expect,test} from "@playwright/test";
import {finalizeEvent,generateSecretKey,getPublicKey,verifyEvent} from "nostr-tools/pure";
import {v2} from "nostr-tools/nip44";

for(const method of ["QR","bunker"])test(`Amber dashboard login via ${method}`,async({page})=>{
  const key=generateSecretKey(), pubkey=getPublicKey(key);
  const adminURL=process.env.ARKET_TEST_ADMIN_URL!;
  let loggedIn=false;
  let uri:URL|undefined, subscription="", client="", initiated=false;
  if(method==="QR")await page.routeWebSocket("wss://relay.primal.net/**",socket=>socket.close());
  await page.routeWebSocket(method==="QR"?"wss://relay.ditto.pub/**":"wss://relay.nsec.app/**",socket=>{
    function reply(result:string,id:string){
      const conversation=v2.utils.getConversationKey(key,client);
      const event=finalizeEvent({kind:24133,created_at:Math.floor(Date.now()/1000),tags:[["p",client]],
        content:v2.encrypt(JSON.stringify({result,id}),conversation)},key);
      socket.send(JSON.stringify(["EVENT",subscription,event]));
    }
    socket.onMessage(async message=>{
      const [type,id,filter]=JSON.parse(String(message));
      if(type==="REQ"){
        subscription=id;client=filter["#p"][0];
        if(method==="QR"&&!initiated){
          initiated=true;
          uri=new URL(await page.getByRole("link",{name:"Open Nostr Connect in Amber"}).getAttribute("href") as string);
          expect(uri.hostname).toBe(client);
          expect(uri.searchParams.getAll("relay")).toEqual(["wss://relay.ditto.pub"]);
          await new Promise(resolve=>setTimeout(resolve,4000));
          reply(uri.searchParams.get("secret")!,"pair");
        }
      }else if(type==="EVENT"){
        socket.send(JSON.stringify(["OK",id.id,true,""]));
        const request=JSON.parse(v2.decrypt(id.content,v2.utils.getConversationKey(key,id.pubkey)));
        if(request.method==="connect")reply("ack",request.id);
        else if(request.method==="sign_event")reply(JSON.stringify(finalizeEvent(JSON.parse(request.params[0]),key)),request.id);
      }
    });
  });
  await page.route("**/api/admin/session",route=>route.fulfill(loggedIn?{json:{expiresAt:Date.now()+900000}}:{status:403}));
  await page.route("**/api/admin/challenge",route=>route.fulfill({json:{challenge:"local-challenge",pubkey,origin:adminURL}}));
  await page.route("**/api/admin/login",route=>{
    const signed=route.request().postDataJSON();
    expect(verifyEvent(signed)).toBeTruthy();expect(signed.pubkey).toBe(pubkey);expect(signed.kind).toBe(27235);
    expect(signed.tags).toEqual([["u",adminURL+"/api/admin/login"],["method","POST"],["challenge","local-challenge"]]);
    loggedIn=true;
    return route.fulfill({status:204});
  });
  await page.route("**/api/admin/query",route=>route.fulfill({status:503,body:"Fixture dashboard unavailable"}));
  await page.goto(adminURL);
  await expect(page.locator("input[type=file]")).toHaveCount(0);
  if(method==="QR")await page.getByRole("button",{name:"Show Nostr Connect QR code"}).click();
  else{
    await page.getByLabel(/Desktop bunker URI/).fill(`bunker://${pubkey}?relay=wss%3A%2F%2Frelay.nsec.app`);
    await page.getByRole("button",{name:"Sign in with Amber"}).click();
  }
  await expect(page.getByRole("button",{name:"Sign out of dashboard"})).toBeVisible({timeout:15000});
});
