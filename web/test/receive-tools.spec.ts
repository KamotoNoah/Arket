import {expect,test} from "@playwright/test";
import {createServer} from "vite";

test("receive shares its exact QR, records distinct payments, and scans with the fallback",async({page})=>{
  const server=await createServer({configFile:"web/vite.config.ts",server:{port:0,hmr:false}});
  try{
    await server.listen();
    const address=server.httpServer!.address();
    if(!address||typeof address==="string")throw new Error("Missing fixture port");
    const origin=`http://localhost:${address.port}`;
    await page.goto(`${origin}/wasm_exec.js`);
    await page.addStyleTag({url:`${origin}/src/ui/screens.css`});
    const mount=(canShare:boolean)=>page.evaluate(async supported=>{
      Object.defineProperty(window,"BarcodeDetector",{value:undefined});
      const shared:ShareData[]=[];
      Object.defineProperty(navigator,"share",{value:async(data:ShareData)=>{
        shared.push(data);
        document.body.dataset.shared=JSON.stringify(shared);
        const error=document.body.dataset.shareError;
        if(error)throw new DOMException(error,error);
      }});
      Object.defineProperty(navigator,"canShare",{value:()=>supported});
      const fixture=await import(/* @vite-ignore */ "/test/"+"receive-tools-fixture.tsx");
      fixture.mount();
      return fixture.request;
    },canShare);
    const request=await mount(true);
    const share=page.getByRole("button",{name:"Share address",exact:true});
    const qr=share.locator("svg.payment-qr");
    await expect(share).toHaveCount(1);
    await expect(share).toHaveAttribute("type","button");
    await expect(share).toHaveAttribute("title","Share address");
    await expect(qr).toBeVisible();
    await expect(page.locator("[data-receive-code]")).toHaveText(request);
    await expect(page.getByText("Share address",{exact:true})).toHaveCount(0);
    const body=page.locator("body");
    const expectShares=(count:number)=>expect(body).toHaveAttribute("data-shared",JSON.stringify(Array(count).fill({text:request})));
    await share.click();
    await expectShares(1);
    await share.press("Enter");
    await expectShares(2);
    await share.press("Space");
    await expectShares(3);
    const error=page.getByText("Sharing is unavailable. Use Copy instead.",{exact:true});
    await body.evaluate(el=>{el.dataset.shareError="NotAllowedError";});
    await share.click();
    await expect(error).toBeVisible();
    await body.evaluate(el=>{el.dataset.shareError="AbortError";});
    await share.click();
    await expectShares(5);
    await expect(error).toBeHidden();
    await page.getByText("Observe payments").click();
    await page.getByText("Observe payments").click();
    await expect(page.getByText("100 sats received via Ark.",{exact:true})).toHaveCount(1);
    await expect(page.getByText("200 sats received via Ark.",{exact:true})).toHaveCount(1);
    await expect(page.getByText(/200 sats detected on Bitcoin.*waiting for confirmation/)).toBeVisible();
    const credit=page.locator(".receive-credit").filter({hasText:"200 sats received via Ark."});
    const view=credit.getByRole("button",{name:"View receipt",exact:true});
    await view.click();
    const receipt=page.getByRole("dialog",{name:"Bitcoin received"});
    await expect(receipt.getByText("200 sats",{exact:true})).toBeVisible();
    await receipt.getByRole("button",{name:"Done"}).click();
    await expect(view).toBeFocused();
    await expect(page.locator("[data-receive-code]")).toHaveText(request);
    // Feed the actual rendered QR, including its center logo, to the fallback scanner.
    const image=await qr.screenshot();
    await page.evaluate(async png=>{
      const img=new Image();
      img.src="data:image/png;base64,"+png;
      await img.decode();
      const canvas=document.createElement("canvas");
      canvas.width=canvas.height=320;
      const draw=()=>canvas.getContext("2d")!.drawImage(img,0,0,320,320);
      Object.defineProperty(navigator.mediaDevices,"getUserMedia",{value:async()=>{
        const stream=canvas.captureStream(10);
        const timer=setInterval(draw,100);
        document.querySelector("video")?.addEventListener("emptied",()=>clearInterval(timer),{once:true});
        return stream;
      }});
    },image.toString("base64"));
    await page.getByRole("button",{name:"Scan",exact:true}).click();
    await expect(page.getByLabel("Recipient",{exact:true})).toHaveValue(request);

    await page.reload();
    await mount(false);
    await expect(page.locator("div.receive-symbol svg.payment-qr")).toBeVisible();
    await expect(share).toHaveCount(0);
    await expect(page.getByRole("button",{name:"Copy address",exact:true})).toBeEnabled();

    await page.reload();
    await page.evaluate(()=>{
      Object.defineProperty(window,"arketAndroidShell",{value:true});
      Object.defineProperty(window,"__TAURI__",{value:{core:{invoke:async(command:string,args:object)=>{
        document.body.dataset.nativeShare=JSON.stringify({command,args});
      }}}});
    });
    await mount(false);
    await share.click();
    await expect(body).toHaveAttribute("data-native-share",JSON.stringify({command:"share_payment_request",args:{text:request}}));
    await expect(page.getByText("Share address",{exact:true})).toHaveCount(0);
  }finally{await server.close();}
});
