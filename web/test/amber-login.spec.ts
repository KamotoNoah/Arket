import {expect,test} from "@playwright/test";
import {finalizeEvent,generateSecretKey,getPublicKey,verifyEvent} from "nostr-tools/pure";
import {v2} from "nostr-tools/nip44";

for(const method of ["QR","bunker"])test(`Amber dashboard login via ${method}`,async({page})=>{
  const key=generateSecretKey(), pubkey=getPublicKey(key);
  const adminURL=process.env.ARKET_TEST_ADMIN_URL!;
  let loggedIn=false,closed=false;
  let uri:URL|undefined, subscription="", client="", initiated=false;
  if(method==="QR")await page.routeWebSocket("wss://relay.primal.net/**",socket=>socket.close());
  await page.routeWebSocket(method==="QR"?"wss://relay.ditto.pub/**":"wss://relay.nsec.app/**",socket=>{
    socket.onClose(()=>{closed=true;});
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
  await expect.poll(()=>closed,{timeout:3000}).toBe(true);
});

test("restored Amber access keeps its first deadline without a second session request",async({page})=>{
  let reads=0;
  const now=Date.now();
  await page.clock.install({time:new Date(now)});
  await page.route("**/api/admin/session",route=>++reads===1?route.fulfill({json:{expiresAt:now+60_000}}):route.abort());
  await page.route("**/api/admin/query",route=>route.fulfill({status:503,body:"Unavailable"}));
  await page.goto(process.env.ARKET_TEST_ADMIN_URL!);
  await expect(page.getByRole("button",{name:"Sign out of dashboard"})).toBeVisible();
  await page.clock.fastForward(61_000);
  await expect(page.getByRole("heading",{name:"Sign in with Amber"})).toBeVisible({timeout:3000});
  expect(reads).toBe(1);
});

test("sign-in leaves case review and settlement scripts unloaded",async({page})=>{
  await page.goto(process.env.ARKET_TEST_ADMIN_URL!);
  await expect(page.getByRole("heading",{name:"Sign in with Amber"})).toBeVisible();
  const files=await page.evaluate(()=>performance.getEntriesByType("resource")
    .filter(row=>row.name.endsWith(".js")).map(row=>({name:new URL(row.name).pathname,size:(row as PerformanceResourceTiming).decodedBodySize})));
  expect(files.some(file=>/\/(Arbiter|settlement|actions)-/.test(file.name))).toBe(false);
  const bytes=files.reduce((sum,file)=>sum+file.size,0);
  expect(bytes).toBeGreaterThan(0);
  expect(bytes).toBeLessThan(400*1024);
});

test("a missing case workspace leaves operator sign-out available",async({page})=>{
  let logouts=0;
  await page.route("**/api/admin/session",route=>route.fulfill({json:{expiresAt:Date.now()+60_000}}));
  await page.route("**/api/admin/logout",route=>{logouts++;return route.fulfill({status:204});});
  await page.route("**/assets/Arbiter-*.js",route=>route.abort());
  await page.goto(process.env.ARKET_TEST_ADMIN_URL!);
  await expect(page.getByRole("alert")).toContainText("Could not load the dashboard");
  await page.getByRole("button",{name:"Sign out of dashboard"}).click();
  await expect(page.getByRole("heading",{name:"Sign in with Amber"})).toBeVisible();
  expect(logouts).toBe(1);
});

for (const end of ["cancel", "timeout"]) test(`a silent Amber bunker releases its relay on ${end}`, async ({page}) => {
  await page.clock.install();
  const key = getPublicKey(generateSecretKey());
  let accepted = false, closed = false, logins = 0;
  await page.route("**/api/admin/session", route => route.fulfill({status:403}));
  await page.route("**/api/admin/login", route => {logins++; return route.fulfill({status:403});});
  await page.routeWebSocket("wss://relay.nsec.app/**", socket => {
    socket.onClose(()=>{closed=true;});
    socket.onMessage(message => {
      const [type,event] = JSON.parse(String(message));
      if (type !== "EVENT") return;
      accepted=true;
      socket.send(JSON.stringify(["OK",event.id,true,""]));
    });
  });
  await page.goto(process.env.ARKET_TEST_ADMIN_URL!);
  await page.getByLabel(/Desktop bunker URI/).fill(`bunker://${key}?relay=wss%3A%2F%2Frelay.nsec.app`);
  const login = page.getByRole("button",{name:"Sign in with Amber"});
  await login.click();
  await expect.poll(()=>accepted).toBe(true);
  if (end==="cancel") await page.getByRole("button",{name:"Cancel pairing"}).click({timeout:2500});
  else {
    await page.clock.fastForward(121_000);
    await expect(page.getByRole("alert")).toContainText(/expired|timed out/i,{timeout:2500});
  }
  await expect(login).toBeEnabled();
  await expect.poll(()=>closed).toBe(true);
  expect(logins).toBe(0);
});
