import {expect,test} from "@playwright/test";
import {createServer} from "vite";

test("receive shares its exact QR, records distinct payments, and scans with the fallback",async({page})=>{
  const server=await createServer({configFile:"web/vite.config.ts",server:{port:0,hmr:false}});
  try{
    await server.listen();
    const address=server.httpServer!.address();
    if(!address||typeof address==="string")throw new Error("Missing fixture port");
    await page.goto(`http://localhost:${address.port}/wasm_exec.js`);
    await page.evaluate(async()=>{
      Object.defineProperty(window,"BarcodeDetector",{value:undefined});
      Object.defineProperty(navigator,"share",{value:async(data:ShareData)=>{document.body.dataset.shared=data.text;}});
      Object.defineProperty(navigator,"canShare",{value:()=>true});
      const fixture=await import(/* @vite-ignore */ "/test/"+"receive-tools-fixture.tsx");
      fixture.mount();
    });
    await page.getByRole("button",{name:"Share address"}).click();
    expect(await page.locator("body").getAttribute("data-shared")).toBe(await page.locator("[data-receive-code]").innerText());
    await page.getByText("Observe payments").click();
    await page.getByText("Observe payments").click();
    await expect(page.getByText("100 sats received via Ark.",{exact:true})).toHaveCount(1);
    await expect(page.getByText("200 sats received via Ark.",{exact:true})).toHaveCount(1);
    await expect(page.getByText(/200 sats detected on Bitcoin.*waiting for confirmation/)).toBeVisible();
    await page.evaluate(async()=>{
      const svg=document.querySelector("svg.payment-qr")!;
      const img=new Image();
      img.src="data:image/svg+xml;charset=utf-8,"+encodeURIComponent(new XMLSerializer().serializeToString(svg));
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
    });
    await page.getByRole("button",{name:"Scan",exact:true}).click();
    await expect(page.getByLabel("Recipient",{exact:true})).toHaveValue(await page.locator("[data-receive-code]").innerText());
  }finally{await server.close();}
});
