import {expect,type Page} from "@playwright/test";
import {test} from "./module-test";
import {noticeTag} from "../src/trade/notice-target";
import type {NoticeScene} from "./trade-notifications-browser";

test.use({native:true});
// A portrait can still be in flight after the last notification assertion.
// Finish serving it before Playwright disposes the context's fetch responses.
test.afterEach(async({page})=>{await page.unrouteAll({behavior:"wait"});});

type BrowserPermission=NotificationPermission|"unsupported";

async function mount(page:Page,shell:"desktop"|"android"|"ios"|{browser:BrowserPermission},start:NoticeScene="funded",tor=false){
  // Serve the local fixture through Playwright so a host network change
  // cannot interrupt Chromium midway through importing the module graph.
  await page.route("/**",async route=>route.fulfill({response:await route.fetch()}));
  // On Tor the client starts its inspect worker at import, before our wallet
  // stubs run. Keep that bootstrap local too, without Vite worker sockets.
  if(tor)await page.route("/src/wallet/worker.ts*",route=>route.fulfill({
    contentType:"text/javascript",body:"self.onmessage=({data})=>postMessage({id:data.id,result:{}})",
  }));
  await page.goto("/wasm_exec.js");
  const probe=await page.evaluateHandle(async({shell,start,tor})=>{
    const calls:{kind:string;portrait?:string;tag?:string}[]=[];
    let pending="",channel="enabled";
    const schedules:import("../src/trade/installed-reminders").LocalReminder[][]=[];
    let unavailable=false,scheduling=true,failedPlans=0;
    const notices:BrowserNotice[]=[];
    let prompts=0;
    class BrowserNotice extends EventTarget {
      static permission:NotificationPermission;
      static async requestPermission(){prompts++;return this.permission="granted";}
      closed=false;
      onclick?: (event:Event)=>void;
      constructor(readonly title:string,readonly options:NotificationOptions={}){
        super();notices.push(this);
      }
      close(){this.closed=true;}
      click(){
        const event=new Event("click");
        this.dispatchEvent(event);
        this.onclick?.(event);
      }
    }
    if(typeof shell==="object"){
      if(shell.browser==="unsupported")Reflect.deleteProperty(window,"Notification");
      else{
        BrowserNotice.permission=shell.browser;
        Object.assign(window,{Notification:BrowserNotice});
      }
    }else Object.assign(window,{
      __ARKET_NATIVE_IDENTITY__:{network:"mainnet",coordinator:"notifications-test",service:"a".repeat(64)},
      arketTorRoute:tor,
      ...(shell==="android"?{arketAndroidShell:true}:shell==="ios"?{arketMobileShell:true}:{}),
      __TAURI__:{core:{invoke:async(command:string,args:{kind:string;portrait?:string})=>{
        if(command==="sync_reminders"){
          if(!scheduling){failedPlans++;throw Error("No alarms available");}
          schedules.push((args as unknown as {events:typeof schedules[number]}).events);
          return;
        }
        if(command==="trade_notification")calls.push(args);
        if(args.kind==="discreet"){
          if(unavailable)throw Error("Privacy change failed");
          schedules.push([]);
        }
        if(args.kind==="activation"){const tag=pending;pending="";return {tag};}
        if(args.kind==="status")return {status:channel};
        if(unavailable&&args.kind==="reported")throw Error("Local notifications unavailable");
      }}},
    });
    let focused=true,hidden=false;
    Object.defineProperties(document,{
      visibilityState:{get:()=>hidden?"hidden":"visible"},hidden:{get:()=>hidden},hasFocus:{value:()=>focused},
    });
    const fixture:typeof import("./trade-notifications-browser")=await import(/* @vite-ignore */ "/test/"+"trade-notifications-browser.tsx");
    return {...fixture.mountNotifications(start),calls,notices,schedules,prompts:()=>prompts,
      noAlarms(disabled=true){scheduling=!disabled;},
      failedPlans:()=>failedPlans,
      disableDelivery(){unavailable=true;},
      alerts:()=>calls.filter(call=>!["prepare","clear","stop","status","activation","test","settings","discreet"].includes(call.kind)),
      tap(tag="inbox"){pending=tag;window.dispatchEvent(new Event("arket-notice-tap"));},
      channel(value:string,event="focus"){channel=value;window.dispatchEvent(new Event(event));},
      view(mode:"hidden"|"blurred"|"focused"){
        focused=mode==="focused";hidden=mode==="hidden";
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event(focused?"focus":"blur"));
      },
    };
  },{shell,start,tor});
  await expect.poll(()=>probe.evaluate(p=>p.ready())).toBe(true);
  if(typeof shell==="string")expect(await probe.evaluate(p=>[p.network,p.nativeTor])).toEqual(["mainnet",tor]);
  return probe;
}

test("open chat keeps incoming messages in the inbox without prompting to open the same trade",async({page})=>{
  const probe=await mount(page,"android");
  const notice=page.getByRole("complementary",{name:"New trade update"});
  await probe.evaluate(p=>p.emit(11,"chat"));
  await expect(notice).toContainText("New message");
  await probe.evaluate(p=>p.openRoom());
  await expect(notice).toHaveCount(0);
  await probe.evaluate(p=>{p.emit(12,"chat");p.emit(13,"chat");});
  await expect.poll(()=>probe.evaluate(p=>p.latest())).toBe("13");
  await expect(notice).toHaveCount(0);
  expect(await probe.evaluate(p=>p.alerts())).toEqual([]);
  await probe.evaluate(p=>{p.view("hidden");p.emit(14,"chat");});
  await expect.poll(()=>probe.evaluate(p=>p.alerts().map(call=>call.kind))).toEqual(["message"]);
});

for(const shell of ["desktop","android"] as const)test(`${shell} trade alerts respect focus, replay and the wallet lock`,async({page})=>{
  const probe=await mount(page,shell);
  // The portrait check covers a cached peer. A slow first load has its own
  // deadline test and must never delay the notification.
  if(shell==="android")await probe.evaluate(p=>p.loadPortrait());
  const alerts=()=>probe.evaluate(p=>p.alerts().map(call=>call.kind));
  await expect.poll(()=>probe.evaluate(p=>p.calls.some(c=>c.kind==="prepare"))).toBe(true);
  await probe.evaluate(p=>p.emit(11,"chat"));
  await expect(page.getByRole("complementary",{name:"New trade update"})).toContainText("New message");
  await probe.evaluate(async p=>{
    p.view("hidden");
    await p.history();
    p.emit(11,"chat"); // A foreground message must stay quiet on replay.
    p.emit(12,"chat","you");
    p.emit(13,"chat");
    p.emit(13,"chat");
  });
  await expect.poll(alerts).toEqual(["message"]);
  await probe.evaluate(p=>{p.view("blurred");p.emit(14,"paid");});
  await expect.poll(alerts).toEqual(["message","reported"]);
  if(shell==="android"){
    const call=await probe.evaluate(p=>p.alerts()[1]);
    expect(Object.keys(call).sort()).toEqual(["kind","portrait","tag"]);
    expect(call.tag).toMatch(/^[a-f0-9]{64}$/);
    expect(call.portrait).toMatch(/^iVBORw0KGgo/);
    expect(call.portrait!.length).toBeLessThanOrEqual(65536);
    const png=Buffer.from(call.portrait!,"base64");
    expect([png.readUInt32BE(16),png.readUInt32BE(20)]).toEqual([96,96]);
  }
  const before=await probe.evaluate(p=>p.calls.length);
  expect(await probe.evaluate(p=>p.alerts()[1].tag)).toMatch(/^[a-f0-9]{64}$/);
  await probe.evaluate(p=>{p.view("focused");p.tap(p.alerts()[1].tag);});
  await expect.poll(()=>probe.evaluate(p=>p.opened)).toEqual([await probe.evaluate(p=>p.tradeID)]);
  await expect(page.getByRole("dialog",{name:"Trade updates"})).toHaveCount(0);
  await expect.poll(()=>probe.evaluate((p,before)=>p.calls.slice(before).map(c=>c.kind),before)).toContain("clear");
  expect(await probe.evaluate(p=>p.calls.filter(c=>c.kind==="prepare").length)).toBe(1);
  await probe.evaluate(p=>p.lock());
  await expect(page.getByRole("button",{name:/Trade updates/})).toHaveCount(0);
  if(shell==="android")await expect.poll(()=>probe.evaluate(p=>p.calls.at(-1)?.kind)).toBe("stop");
  await probe.evaluate(p=>{p.view("hidden");p.emit(15,"chat");window.dispatchEvent(new Event("arket-open-updates"));});
  await expect(page.getByRole("dialog",{name:"Trade updates"})).toHaveCount(0);
  expect(await alerts()).toEqual(["message","reported"]);
});

test("escrow follow-ups and private replies open from Updates without a newer trade event",async({page})=>{
  const probe=await mount(page,{browser:"unsupported"});
  const id=await probe.evaluate(p=>p.tradeID);
  await probe.evaluate(p=>p.emit(11,"escrow_follow_up","platform"));
  await page.getByRole("button",{name:"Open trade",exact:true}).click();
  await expect.poll(()=>probe.evaluate(p=>p.opened)).toEqual([id]);
  expect(await probe.evaluate(p=>p.caseReply())).toBeUndefined();

  await probe.evaluate(p=>{p.emit(12,"dispute");p.emit(13,"case_reply","platform");});
  await expect.poll(()=>probe.evaluate(p=>p.caseReply())).toBe("13");
  await page.getByRole("button",{name:/^Trade updates/}).click();
  const inbox=page.getByRole("dialog",{name:"Trade updates"});
  await inbox.getByRole("button",{name:/The arbiter replied to you/}).click();
  await expect.poll(()=>probe.evaluate(p=>p.opened)).toEqual([id,id]);
  await expect(inbox).toBeHidden();
});

test("a hidden offer acceptance alerts Android before the new peer is available",async({page})=>{
  const probe=await mount(page,"android","offer");
  await probe.evaluate(p=>{p.view("hidden");p.emit(11,"match");});
  await expect.poll(()=>probe.evaluate(p=>p.alerts().map(({kind,portrait})=>[kind,!!portrait]))).toEqual([["accepted",false]]);
});

for(const shell of ["android","desktop","ios"] as const)test(shell+" starts detailed, remembers Discreet and restores details when disabled",async({page})=>{
  const box=page.getByRole("checkbox",{name:"Discreet notifications"});
  const p=await mount(page,shell,"offer");
  await expect(box).not.toBeChecked();
  await p.evaluate(p=>{p.view("hidden");p.fundingClock(11);});
  await expect.poll(()=>p.evaluate(p=>p.alerts().map(a=>a.kind))).toEqual(["accepted"]);
  await expect.poll(()=>p.evaluate(p=>p.schedules.at(-1)?.[0]?.kind)).toBe("funding_due");
  await p.evaluate(p=>p.view("focused"));
  await box.check();
  await expect.poll(()=>p.evaluate(p=>p.schedules.at(-1)?.[0]?.kind)).toBe("private");

  const q=await mount(page,shell);
  await expect(box).toBeChecked();
  await q.evaluate(async p=>{await p.loadPortrait();p.view("hidden");p.emit(11,"chat");});
  await expect.poll(()=>q.evaluate(p=>p.alerts().map(a=>[a.kind,!!a.portrait]))).toEqual([["private",false]]);
  await q.evaluate(p=>{p.view("focused");p.tap(p.alerts()[0].tag);});
  await expect.poll(()=>q.evaluate(p=>p.opened)).toEqual([await q.evaluate(p=>p.tradeID)]);
  await box.uncheck();
  await q.evaluate(p=>{p.view("hidden");p.emit(12,"paid");});
  await expect.poll(()=>q.evaluate(p=>p.alerts()[1]?.kind)).toBe("reported");
  if(shell==="android")expect(await q.evaluate(p=>p.alerts()[1].portrait)).toMatch(/^iVBOR/);
});

test("enabling Discreet retires the detailed plan even when replacement fails",async({page})=>{
  const p=await mount(page,"android","offer");
  const box=page.getByRole("checkbox",{name:"Discreet notifications"});
  const kind=()=>p.evaluate(p=>p.schedules.at(-1)?.[0]?.kind);
  await p.evaluate(p=>p.fundingClock(11));
  await expect.poll(kind).toBe("funding_due");
  await p.evaluate(p=>p.noAlarms());
  await box.check();
  await expect.poll(()=>p.evaluate(p=>p.failedPlans())).toBeGreaterThan(0);
  expect(await kind()).toBeUndefined();
  await p.evaluate(p=>{p.noAlarms(false);p.channel("enabled","arket-wake");});
  await expect.poll(kind).toBe("private");
  await box.uncheck();
  await expect.poll(kind).toBe("funding_due");
  await p.evaluate(p=>p.disableDelivery());
  await box.click();
  await expect(box).not.toBeChecked();
  await expect(page.getByText("Couldn’t hide existing notifications. Try again.")).toBeVisible();
});

for(const taker of ["buyer","seller"] as const)test(`hidden ${taker} taker distinguishes escrow verification from payment readiness`,async({page})=>{
  const probe=await mount(page,"android",`${taker}-taker`);
  const alerts=()=>probe.evaluate(p=>p.alerts().map(call=>call.kind));
  await probe.evaluate(p=>{p.view("hidden");p.emit(11,"pair_bond");p.emit(12,"complete");});
  await expect.poll(()=>probe.evaluate(p=>p.latest())).toBe("12");
  const list=page.locator(".trade-updates-list");
  if(taker==="buyer"){
    await expect.poll(alerts).toEqual(["paired"]);
    await expect(list).toContainText("Open your trade to verify escrow");
  }else expect(await alerts()).toEqual([]);
  await expect(list).not.toContainText("Trade ready for payment");
  await probe.evaluate((p,role)=>p.emit(13,"payout",role==="buyer"?"you":"peer"),taker);
  await expect.poll(alerts).toEqual(taker==="buyer"?["paired","ready"]:["ready"]);
  await expect(list).toContainText("Trade ready for payment");
});

test("web trade buttons need no browser alert permission and only open owned trades",async({page})=>{
  const probe=await mount(page,{browser:"unsupported"});
  const id=await probe.evaluate(p=>p.tradeID);
  await page.evaluate(tag=>{
    location.hash="trade/"+tag;
    // The new entry has its own state. Set it before hashchange is delivered.
    history.replaceState({preserved:true},"","?keep=1"+location.hash);
  },noticeTag(id));
  await expect.poll(()=>probe.evaluate(p=>p.opened)).toEqual([id]);
  expect(await page.evaluate(()=>[location.search,location.hash,history.state])).toEqual(["?keep=1","",{preserved:true}]);
  await page.evaluate(tag=>{location.hash="trade/"+tag;},noticeTag("another-wallet"));
  await expect(page.getByRole("dialog",{name:"Trade updates"})).toBeVisible();
  expect(await probe.evaluate(p=>p.opened)).toEqual([id]);
});

for(const shell of ["desktop","ios","android"] as const)test(`${shell} queues a trade button through unlock and consumes it once`,async({page})=>{
  const probe=await mount(page,shell);
  const id=await probe.evaluate(p=>p.tradeID);
  await probe.evaluate(p=>p.lock());
  await expect(page.getByRole("button",{name:/Trade updates/})).toHaveCount(0);
  await probe.evaluate((p,tag)=>p.tap(tag),noticeTag(id));
  expect(await probe.evaluate(p=>p.opened)).toEqual([]);
  await probe.evaluate(p=>p.unlock());
  await expect.poll(()=>probe.evaluate(p=>p.opened)).toEqual([id]);
  await probe.evaluate(()=>window.dispatchEvent(new Event("arket-notice-tap")));
  await expect.poll(()=>probe.evaluate(p=>p.calls.filter(c=>c.kind==="activation").length)).toBeGreaterThanOrEqual(3);
  expect(await probe.evaluate(p=>p.opened)).toEqual([id]);
});

test("Android consumes a queued tap once after unlock and a group tap opens the inbox",async({page})=>{
  const probe=await mount(page,"android");
  await probe.evaluate(p=>{p.view("hidden");p.emit(11,"paid");});
  await expect.poll(()=>probe.evaluate(p=>p.alerts().length)).toBe(1);
  await probe.evaluate(p=>p.lock());
  await expect(page.getByRole("button",{name:/Trade updates/})).toHaveCount(0);
  await probe.evaluate(p=>{p.tap(p.alerts()[0].tag);p.view("focused");});
  expect(await probe.evaluate(p=>p.opened.length)).toBe(0);
  await probe.evaluate(p=>p.unlock());
  await expect.poll(()=>probe.evaluate(p=>p.opened.length)).toBe(1);
  await probe.evaluate(p=>{p.tap();});
  const inbox=page.getByRole("dialog",{name:"Trade updates"});
  await expect(inbox).toBeVisible();
  await inbox.getByRole("button",{name:"Send test"}).click();
  await expect(inbox).toContainText("Arket test");
  await inbox.getByRole("button",{name:"Android notifications"}).click();
  expect(await probe.evaluate(p=>p.calls.filter(c=>c.kind==="test"||c.kind==="settings").map(c=>c.kind))).toEqual(["test","settings"]);
  expect(await probe.evaluate(p=>p.opened.length)).toBe(1);
});

test("requesting notification access in an idle Android inbox does not restart trade sync",async({page})=>{
  const probe=await mount(page,"android");
  await probe.evaluate(p=>p.emit(11,"complete"));
  await expect.poll(()=>probe.evaluate(p=>p.calls.some(c=>c.kind==="stop"))).toBe(true);
  await probe.evaluate(p=>p.channel("unknown"));
  await page.getByRole("button",{name:/^Trade updates/}).click();
  await page.getByRole("button",{name:"Allow notifications",exact:true}).click();
  await expect.poll(()=>probe.evaluate(p=>p.calls.filter(c=>["prepare","stop","settings"].includes(c.kind)).map(c=>c.kind)))
    .toEqual(["prepare","stop","settings"]);
  await probe.evaluate(p=>p.channel("enabled"));
  await expect(page.getByRole("button",{name:"Send test"})).toBeEnabled();
});

test("Android explains blocked alerts and checks both channels on return from settings",async({page})=>{
  const probe=await mount(page,"android");
  await probe.evaluate(p=>p.channel("blocked"));
  await page.getByRole("button",{name:/^Trade updates/}).click();
  const inbox=page.getByRole("dialog",{name:"Trade updates"});
  await expect(inbox).toContainText("turned off in Android");
  const send=inbox.getByRole("button",{name:"Send test"});
  await expect(send).toHaveCount(0);
  await inbox.getByRole("button",{name:"Android notifications"}).click();
  await probe.evaluate(p=>p.channel("sync_blocked"));
  await expect(inbox).toContainText("Turn on Trade sync");
  await expect(send).toHaveCount(0);
  // Returning from the Settings activity can restore visibility without
  // dispatching window focus in Android's WebView.
  await probe.evaluate(p=>{p.view("hidden");p.channel("enabled");p.view("blurred");});
  await expect(send).toBeEnabled();
  expect(await probe.evaluate(p=>p.calls.filter(c=>c.kind==="prepare"||c.kind==="test").map(c=>c.kind))).toEqual(["prepare"]);
});

test("a native wake alone refreshes permission and retries a failed schedule once",async({page})=>{
  const probe=await mount(page,"android","offer");
  await probe.evaluate(p=>{p.noAlarms();p.channel("blocked");p.fundingClock(11);});
  await page.getByRole("button",{name:/^Trade updates/}).click();
  await expect(page.getByRole("dialog",{name:"Trade updates"})).toContainText("turned off in Android");
  const count=()=>probe.evaluate(p=>p.schedules.filter(s=>s.length>0).length);
  expect(await count()).toBe(0);
  await probe.evaluate(p=>{p.noAlarms(false);p.channel("enabled","arket-wake");});
  await expect(page.getByRole("button",{name:"Send test"})).toBeEnabled();
  await expect.poll(count).toBe(1);
  await probe.evaluate(p=>{p.channel("enabled","arket-wake");p.view("focused");});
  expect(await count()).toBe(1);
  expect(await probe.evaluate(p=>p.calls.filter(v=>v.kind==="prepare").length)).toBe(1);
});

test("a scheduled funding reminder stays local, suppresses a duplicate and clears at expiry",async({page})=>{
  await page.clock.install();
  const probe=await mount(page,"android","offer");
  const now=await probe.evaluate(p=>{p.view("hidden");return p.fundingClock(11);});
  const scheduled=()=>probe.evaluate(p=>p.schedules.at(-1));
  await expect.poll(scheduled).toEqual([{kind:"funding_due",at:expect.any(Number),until:expect.any(Number),tag:expect.stringMatching(/^[0-9a-f]{64}$/)}]);
  const [entry]=(await scheduled())!;
  expect(entry.at).toBe(now+60);
  expect(entry.until-entry.at).toBe(300);
  await page.clock.fastForward(65_000);
  await expect.poll(()=>probe.evaluate(p=>p.alerts().map(c=>c.kind))).toEqual(["accepted"]);
  await page.clock.fastForward(300_000);
  await expect.poll(scheduled).toEqual([]);
});

test("if native scheduling fails the live funding reminder fires once and expires",async({page})=>{
  await page.clock.install();
  const probe=await mount(page,"android","offer");
  await probe.evaluate(p=>{p.noAlarms();p.view("hidden");p.fundingClock(11);});
  const kinds=()=>probe.evaluate(p=>p.alerts().map(c=>c.kind));
  await expect.poll(kinds).toEqual(["accepted"]);
  await expect.poll(()=>probe.evaluate(p=>p.ready())).toBe(true);
  await page.clock.fastForward(65_000);
  await expect.poll(kinds).toEqual(["accepted","funding_due"]);
  await probe.evaluate(p=>p.emit(12,"chat"));
  await page.clock.fastForward(300_000);
  await expect.poll(()=>probe.evaluate(p=>p.calls.at(-1)?.kind)).toBe("clear");
  expect(await kinds()).toEqual(["accepted","funding_due"]);
});

test("Tor mode uses the same local bridge without another connection",async({page,baseURL})=>{
  const external:string[]=[];
  page.on("request",request=>{
    if(new URL(request.url()).origin!==baseURL)external.push(request.url());
  });
  page.on("websocket",socket=>external.push(socket.url()));
  const probe=await mount(page,"android","funded",true);
  await probe.evaluate(p=>{p.view("hidden");p.emit(11,"paid");});
  await expect.poll(()=>probe.evaluate(p=>p.alerts().map(c=>c.kind))).toEqual(["reported"]);
  expect(external).toEqual([]);
});

test("a failed notification leaves the inbox usable and a closed trade stops Android sync",async({page})=>{
  const probe=await mount(page,"android");
  await probe.evaluate(p=>{p.disableDelivery();p.view("hidden");p.emit(11,"paid");});
  await expect.poll(()=>probe.evaluate(p=>p.alerts().map(c=>c.kind))).toEqual(["reported"]);
  await expect(page.locator(".trade-updates-list")).toContainText("The buyer reported payment");
  await probe.evaluate(p=>p.emit(12,"complete"));
  await expect.poll(()=>probe.evaluate(p=>p.calls.some(c=>c.kind==="stop"))).toBe(true);
  await expect(page.locator(".trade-updates-list")).toContainText("Bitcoin released");
});

test("a payment missed during reconnect alerts once when the live stream repeats the recovered head",async({page})=>{
  await page.clock.install();
  const probe=await mount(page,"desktop");
  const alerts=()=>probe.evaluate(p=>p.alerts().map(c=>c.kind));
  await probe.evaluate(p=>{p.view("hidden");p.reconnect(15);});
  await expect.poll(alerts).toEqual(["reported"]);
  // Replay beyond the rate limit. Only sequence deduplication can suppress it.
  await probe.evaluate(p=>p.view("focused"));
  await page.clock.fastForward(61_000);
  await probe.evaluate(p=>{p.view("hidden");p.emit(15,"paid");p.emit(16,"chat");});
  await expect.poll(alerts).toEqual(["reported","message"]);
});

test("Android sends a single alert without a portrait when the artwork is slow",async({page})=>{
  const now=Date.now();
  await page.clock.install({time:now});
  const probe=await mount(page,"android");
  await page.clock.pauseAt(now+60_000);
  const requested=page.waitForRequest("**/*.arkid");
  const alerts=()=>probe.evaluate(p=>p.alerts().map(row=>[row.kind,!!row.portrait]));
  await page.route("**/*.arkid",async route=>{
    await page.clock.fastForward(501);
    await expect.poll(alerts).toEqual([["message",false]]);
    await route.abort();
  });
  await probe.evaluate(p=>{p.view("hidden");p.emit(11,"chat");});
  await (await requested).response();
  await page.clock.fastForward(1000);
  expect(await alerts()).toEqual([["message",false]]);
});

test("locking during a portrait read cancels the pending alert",async({page})=>{
  const now=Date.now();
  await page.clock.install({time:now});
  const probe=await mount(page,"android");
  await page.clock.pauseAt(now+60_000);
  const portrait=page.waitForRequest("**/*.arkid");
  await page.route("**/*.arkid",async route=>{
    await probe.evaluate(p=>p.lock());
    await expect.poll(()=>probe.evaluate(p=>p.calls.some(c=>c.kind==="stop"))).toBe(true);
    await route.abort();
  });
  await probe.evaluate(p=>{p.view("hidden");p.emit(11,"chat");});
  await (await portrait).response();
  await page.clock.fastForward(1000);
  expect(await probe.evaluate(p=>p.alerts())).toEqual([]);
});

test("iPhone arms alerts and posts a fixed notification for a new match",async({page})=>{
  const probe=await mount(page,"ios","offer");
  await probe.evaluate(p=>{p.view("hidden");p.emit(11,"match");});
  await expect(page.locator(".trade-updates-list")).toContainText("Your offer was accepted");
  await expect.poll(()=>probe.evaluate(p=>p.alerts().map(({kind})=>kind))).toEqual(["accepted"]);
  expect(await probe.evaluate(p=>p.calls.filter(item=>item.kind==="prepare").length)).toBe(1);
});

test("browser alerts ask permission from the inbox, then clear on lock",async({page})=>{
  const probe=await mount(page,{browser:"default"});
  await probe.evaluate(p=>{p.view("hidden");p.emit(11,"chat");});
  await expect(page.locator(".trade-updates-list")).toContainText("New message in your trade");
  await probe.evaluate(p=>p.view("focused"));
  await page.getByRole("button",{name:/^Trade updates/}).click();
  const allow=page.getByRole("button",{name:"Allow browser notifications"});
  await expect(allow).toBeVisible();
  expect(await probe.evaluate(p=>[p.prompts(),p.notices.length])).toEqual([0,0]);
  await allow.click();
  await expect.poll(()=>probe.evaluate(p=>p.prompts())).toBe(1);
  await expect(allow).not.toBeVisible();
  await page.keyboard.press("Escape");
  await probe.evaluate(p=>{p.view("hidden");p.emit(12,"paid");p.emit(12,"paid");});
  await expect.poll(()=>probe.evaluate(p=>p.notices.map(n=>n.title))).toEqual(["Payment reported"]);
  await probe.evaluate(p=>p.lock());
  await expect.poll(()=>probe.evaluate(p=>p.notices[0].closed)).toBe(true);
  expect(await probe.evaluate(p=>p.prompts())).toBe(1);
});

test("browser notifications stay quiet in focus and open the right trade from a private chat alert",async({page})=>{
  const probe=await mount(page,{browser:"granted"});
  await probe.evaluate(p=>p.loadPortrait());
  await probe.evaluate(p=>p.emit(11,"chat"));
  await expect(page.getByRole("complementary",{name:"New trade update"})).toContainText("New message");
  expect(await probe.evaluate(p=>p.notices.length)).toBe(0);
  await probe.evaluate(async p=>{
    p.view("hidden");
    await p.history();
    p.emit(11,"chat");p.emit(12,"chat","you");p.emit(13,"chat");p.emit(13,"chat");
  });
  await expect.poll(()=>probe.evaluate(p=>p.notices.map(n=>n.title))).toEqual(["New trade message"]);
  const options=await probe.evaluate(p=>p.notices[0].options);
  expect(options).toEqual({
    body:"Your trading partner sent you a message.",
    tag:expect.stringMatching(/^arket-trades-[a-f0-9-]{36}$/),
    icon:expect.stringMatching(/^data:image\/png;base64,iVBORw0KGgo/),
  });
  await probe.evaluate(p=>{p.notices[0].click();p.view("focused");});
  await expect.poll(()=>probe.evaluate(p=>p.opened)).toEqual([await probe.evaluate(p=>p.tradeID)]);
  await expect(page.getByRole("dialog",{name:"Trade updates"})).toHaveCount(0);
  await expect.poll(()=>probe.evaluate(p=>p.notices[0].closed)).toBe(true);
  expect(await probe.evaluate(p=>p.prompts())).toBe(0);
});

test("a stale browser notification opens Trade updates without selecting a room",async({page})=>{
  const probe=await mount(page,{browser:"granted"});
  await probe.evaluate(p=>{p.view("hidden");p.emit(11,"paid");});
  await expect.poll(()=>probe.evaluate(p=>p.notices.length)).toBe(1);
  await probe.evaluate(p=>{
    const tag=p.notices[0].options.tag;
    navigator.serviceWorker.dispatchEvent(new MessageEvent("message",{
      origin:location.origin,data:{tag,tap:crypto.randomUUID()},
    }));
    p.view("focused");
  });
  await expect(page.getByRole("dialog",{name:"Trade updates"})).toBeVisible();
  expect(await probe.evaluate(p=>p.opened)).toEqual([]);
});

for(const browser of ["denied","unsupported"] as const)test(`the inbox still receives updates when browser notifications are ${browser}`,async({page})=>{
  const probe=await mount(page,{browser},"offer");
  await probe.evaluate(p=>{p.view("hidden");p.emit(11,"match");});
  await expect(page.locator(".trade-updates-list")).toContainText("Your offer was accepted");
  await probe.evaluate(p=>p.view("focused"));
  await page.getByRole("button",{name:/^Trade updates/}).click();
  const inbox=page.getByRole("dialog",{name:"Trade updates"});
  await expect(inbox).toContainText("Your offer was accepted");
  await expect(inbox.getByRole("button",{name:"Allow browser notifications"})).toHaveCount(0);
  expect(await probe.evaluate(p=>[p.prompts(),p.notices.length])).toEqual([0,0]);
});

test("the tray opens the unlocked inbox even if a previous alert targeted a room",async({page})=>{
  const probe=await mount(page,"desktop");
  await probe.evaluate(p=>{p.view("hidden");p.emit(11,"paid");});
  await expect.poll(()=>probe.evaluate(p=>p.alerts().length)).toBe(1);
  await probe.evaluate(p=>{p.view("focused");window.dispatchEvent(new Event("arket-open-inbox"));});
  const inbox=page.getByRole("dialog",{name:"Trade updates"});
  await expect(inbox).toBeVisible();
  expect(await probe.evaluate(p=>p.opened)).toEqual([]);
  await probe.evaluate(p=>p.lock());
  await expect(inbox).toHaveCount(0);
  await probe.evaluate(()=>window.dispatchEvent(new Event("arket-open-inbox")));
  await probe.evaluate(p=>p.unlock());
  await expect(inbox).toBeVisible();
  expect(await probe.evaluate(p=>p.opened)).toEqual([]);
});

for(const platform of ["android","desktop"] as const)test(`${platform} screen lock keeps only generic alerts and manual lock stops them`,async({page})=>{
  const probe=await mount(page,platform);
  const sender=await probe.evaluateHandle(async p=>{
    const {wallet,keepingTradeSync}:typeof import("../src/wallet/client")=await import(/* @vite-ignore */ "/src/"+"wallet/client.ts");
    let ticket:number|undefined,report!:()=>void;
    Object.assign(window,{Worker:class {
      onmessage!:(message:{data:unknown})=>void;
      postMessage({id,command}:{id:string;command:{method:string;notice?:number}}){
        if(command.method==="inspect"){
          this.onmessage({data:{id,result:{state:{status:"unlocked",connected:true,sessionActor:"current",preparation:{phase:"ready"}}}}});
        }else if(command.method==="lock"){
          ticket=command.notice;
          report=()=>this.onmessage({data:{lockedNotice:ticket,updated:true}});
        }
      }
      terminate(){}
    }});
    await wallet.inspect();
    p.view("hidden");
    window.dispatchEvent(new CustomEvent("arket-lock",{detail:true}));
    p.lock();
    return {armed:()=>keepingTradeSync()&&typeof ticket==="number",send:()=>report()};
  });
  expect(await sender.evaluate(s=>s.armed())).toBe(true);
  await sender.evaluate(s=>{window.dispatchEvent(new CustomEvent("arket-lock",{detail:true}));s.send();});
  const alerts=()=>probe.evaluate(p=>p.calls.filter(c=>c.kind==="private"));
  await expect.poll(alerts).toEqual([{kind:"private"}]);
  if(platform==="android"){
    expect(await probe.evaluate(p=>p.calls.map(c=>c.kind))).toContain("locked");
    expect(await probe.evaluate(p=>p.calls.at(-1)?.kind)).toBe("private");
  }
  await sender.evaluate(s=>{window.dispatchEvent(new Event("arket-lock"));s.send();});
  expect(await sender.evaluate(s=>s.armed())).toBe(false);
  expect(await alerts()).toHaveLength(1);
  if(platform==="android")await expect.poll(()=>probe.evaluate(p=>p.calls.at(-1)?.kind)).toBe("stop");
});
