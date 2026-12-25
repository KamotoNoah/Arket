import {expect} from "@playwright/test";
import {test} from "./module-test";

test("receive shares its exact QR, records distinct payments, and scans without a native detector",async({page,moduleURL})=>{
    await page.goto(moduleURL);
    await page.addStyleTag({url:"/src/ui/screens.css"});
    const mount=(canShare:boolean)=>page.evaluate(async supported=>{
      // Some Android WebViews advertise this API but abort the app on use.
      Object.defineProperty(window,"BarcodeDetector",{get(){
        document.body.dataset.nativeDetector="probed";
        throw new Error("Unsafe barcode provider");
      }});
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
    const normal=(await qr.screenshot()).toString("base64");
    const enlarge=page.getByRole("button",{name:"Enlarge QR code",exact:true});
    await enlarge.click();
    const zoom=page.getByRole("dialog",{name:"Receive QR code"});
    const expanded=(await zoom.getByRole("img",{name:"Receive address QR code"}).screenshot()).toString("base64");
    await page.keyboard.press("Escape");
    await expect(zoom).toHaveCount(0);
    await expect(enlarge).toBeFocused();
    // Start with a blank preview, cancel, then scan both displayed QRs.
    // The branded and enlarged images must resolve to the exact shared text.
    const camera=await page.evaluateHandle(async pngs=>{
      const images=await Promise.all(pngs.map(async png=>{
        const img=new Image();
        img.src="data:image/png;base64,"+png;
        await img.decode();
        return img;
      }));
      let canvas:HTMLCanvasElement;
      const tracks:MediaStreamTrack[]=[];
      Object.defineProperty(navigator.mediaDevices,"getUserMedia",{value:async()=>{
        canvas=document.createElement("canvas");
        canvas.width=canvas.height=320;
        const stream=canvas.captureStream(0);
        tracks.push(...stream.getTracks());
        return stream;
      }});
      return {tracks,scan:(index:number)=>{
        canvas.getContext("2d")!.drawImage(images[index],0,0,320,320);
        (tracks.at(-1) as CanvasCaptureMediaStreamTrack).requestFrame();
      }};
    },[normal,expanded]);
    const states=()=>camera.evaluate(({tracks})=>tracks.map(track=>track.readyState));
    const scan=page.getByRole("button",{name:"Scan",exact:true});
    const recipient=page.getByLabel("Recipient",{exact:true});
    await scan.click();
    await expect.poll(states).toEqual(["live"]);
    await page.getByRole("button",{name:"Stop scanning"}).click();
    await expect.poll(states).toEqual(["ended"]);
    await expect(recipient).toHaveValue("");
    await scan.click();
    await expect.poll(states).toEqual(["ended","live"]);
    await camera.evaluate(({scan})=>scan(0));
    await expect(recipient).toHaveValue(request);
    await expect.poll(states).toEqual(["ended","ended"]);
    await recipient.clear();
    await scan.click();
    await expect.poll(states).toEqual(["ended","ended","live"]);
    await camera.evaluate(({scan})=>scan(1));
    await expect(recipient).toHaveValue(request);
    await expect.poll(states).toEqual(["ended","ended","ended"]);
    await expect(page.getByLabel("Camera preview")).toHaveCount(0);
    await expect(body).not.toHaveAttribute("data-native-detector");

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
    // An ordinary web page cannot opt into native capabilities with flags.
    await expect(share).toHaveCount(0);
    await expect(body).not.toHaveAttribute("data-native-share");
});
