import {expect,test} from "@playwright/test";
import {navigate} from "../../scripts/live-browser";
import {boardingFixture} from "./boarding-fixture";
import {createConnectedWallet,unlockWallet} from "./helpers";

test.use({channel:"chromium",launchOptions:{args:["--disable-features=NativeNotifications"]}});

test("closed-app alerts require separate consent and can be revoked after opening the inbox through unlock",async({context,page})=>{
  test.setTimeout(90_000);
  const f=await boardingFixture({webPush:true});
  try{
    await context.route("https://**",route=>route.abort());
    await context.grantPermissions(["notifications"],{origin:f.url});
    const endpoint="https://fcm.googleapis.com/fcm/send/disposable-fixture";
    const changes:{action:string;endpoint?:string}[]=[];
    const observed=new Set<string>();
    f.serviceHook(async(request,phase)=>{
      if(phase!=="request"||request.operation!=="web_push"||observed.has(request.id))return;
      observed.add(request.id);
      changes.push(JSON.parse(JSON.parse(request.payload).request));
    });

    // Only the vendor subscription is simulated. Keep its state outside page
    // storage, like a browser that remembers its subscription across tabs.
    let active=false,delay:Promise<void>|undefined;
    const provider:{action:string;key?:string;visible?:boolean}[]=[];
    await context.exposeFunction("fixturePush",async(action:string,key?:string,visible?:boolean)=>{
      if(action==="get")return active;
      provider.push({action,key,visible});
      if(action==="subscribe")await delay;
      active=action==="subscribe";
      return true;
    });
    await context.addInitScript(endpoint=>{
      const browser=window as unknown as {
        fixturePush:(action:string,key?:string,visible?:boolean)=>Promise<boolean>;
      };
      const subscription={endpoint,unsubscribe:()=>browser.fixturePush("unsubscribe")};
      Object.defineProperty(ServiceWorkerRegistration.prototype,"pushManager",{get:()=>({
        getSubscription:async()=>await browser.fixturePush("get")?subscription:null,
        async subscribe(options:PushSubscriptionOptionsInit){
          await browser.fixturePush("subscribe",String(options.applicationServerKey),options.userVisibleOnly);
          return subscription;
        },
      })});
    },endpoint);

    await page.goto(f.url);
    await createConnectedWallet(page);
    await page.getByRole("button",{name:"Trade updates",exact:true}).click();
    const optIn=page.getByRole("button",{name:"Alert me when Arket is closed",exact:true});
    await expect(optIn).toBeVisible({timeout:20_000});
    expect(provider).toEqual([]);
    expect(changes).toContainEqual({action:"status"});
    expect(changes.every(request=>request.action==="status")).toBe(true);

    await optIn.click();
    await expect(page.getByText("Alerts are on, even when Arket is closed.")).toBeVisible({timeout:20_000});
    expect(provider).toEqual([{action:"subscribe",visible:true,key:expect.stringMatching(/^B[\w-]{86}$/)}]);
    expect(changes).toContainEqual({action:"subscribe",endpoint});
    expect(await page.evaluate(()=>navigator.serviceWorker.controller===null)).toBe(true);
    expect(await page.evaluate(value=>JSON.stringify(localStorage).includes(value),endpoint)).toBe(false);
    // A normal close preserves the existing unlock until the idle deadline.
    // Lock explicitly to exercise the cold notification path.
    await page.getByRole("button",{name:"Close trade updates"}).click();
    await navigate(page,"Settings");
    await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
    await expect(page.getByLabel("Wallet password",{exact:true})).toBeVisible();
    await page.close();

    const reopened=await context.newPage();
    await reopened.goto(new URL("/#updates",f.url).href);
    await expect(reopened.getByLabel("Wallet password",{exact:true})).toBeVisible();
    await expect(reopened.getByRole("link",{name:"Open in Arket app"})).toHaveCount(0);
    const inbox=reopened.getByRole("dialog",{name:"Trade updates"});
    await expect(inbox).toBeHidden();
    await unlockWallet(reopened,false);
    const revoke=inbox.getByRole("button",{name:"Turn off closed-app alerts"});
    await expect(revoke).toBeVisible({timeout:20_000});
    expect(new URL(reopened.url()).hash).toBe("");
    expect(changes).toContainEqual({action:"status",endpoint});
    await revoke.click();
    await expect(inbox.getByText("Closed-app alerts are off.")).toBeVisible({timeout:20_000});
    expect(provider.map(p=>p.action)).toEqual(["subscribe","unsubscribe"]);
    expect(changes).toContainEqual({action:"unsubscribe",endpoint});
    expect(active).toBe(false);

    // A permission prompt can finish after a lock and a fresh unlock. The
    // old tab must discard the endpoint without asking the new signer.
    let resume!:()=>void;
    delay=new Promise<void>(resolve=>{resume=resolve;});
    await inbox.getByRole("button",{name:"Close trade updates"}).click();
    await reopened.getByRole("button",{name:"Trade updates",exact:true}).click();
    await inbox.getByRole("button",{name:"Alert me when Arket is closed"}).click();
    await expect.poll(()=>provider.length).toBe(3);
    await inbox.getByRole("button",{name:"Close trade updates"}).click();
    await navigate(reopened,"Settings");
    await reopened.getByRole("button",{name:"Lock wallet",exact:true}).click();
    await expect(reopened.getByLabel("Wallet password",{exact:true})).toBeVisible();
    await unlockWallet(reopened,false);
    resume();
    await expect.poll(()=>provider.map(p=>p.action)).toEqual(["subscribe","unsubscribe","subscribe","unsubscribe"]);
    expect(active).toBe(false);

    // A stale provider record alone cannot restore the revoked server grant.
    await expect(inbox).toBeHidden();
    active=true;
    await reopened.getByRole("button",{name:"Trade updates",exact:true}).click();
    await expect(inbox.getByRole("button",{name:"Clear expired alerts"})).toBeVisible({timeout:20_000});
    expect(changes.filter(r=>r.action!=="status")).toEqual([{action:"subscribe",endpoint},{action:"unsubscribe",endpoint}]);

    // Removing the local sign-in also clears the device, even if the
    // coordinator subscription is already gone.
    await inbox.getByRole("button",{name:"Close trade updates"}).click();
    await navigate(reopened,"Settings");
    await reopened.getByRole("navigation",{name:"Settings sections"}).getByRole("button",{name:"Wallet lock"}).click();
    const label="Remove saved sign-in";
    await reopened.getByRole("region",{name:"Wallet session"}).getByRole("button",{name:label,exact:true}).click();
    const dialog=reopened.getByRole("dialog",{name:label,exact:true});
    await dialog.getByRole("checkbox",{name:"My recovery phrase is safely backed up."}).check();
    await dialog.getByRole("button",{name:label,exact:true}).click();
    await expect(reopened.getByRole("heading",{name:"Trade bitcoin. Keep your keys."})).toBeVisible();
    expect(active).toBe(false);
    expect(provider.map(p=>p.action)).toEqual(["subscribe","unsubscribe","subscribe","unsubscribe","unsubscribe"]);
  }finally{await f.close();}
});
