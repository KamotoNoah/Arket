import type {Page} from "@playwright/test";
import {mkdir} from "node:fs/promises";
// Opt-in evidence from the normal product journeys; never touches wallet data
// or substitutes business state. Recovery words stay in concealed controls.
export async function uiCapture(page:Page,flow:string,state:string,viewportOnly=false){
  const pass=process.env.ARKET_UI_REVIEW;if(!pass||page.isClosed())return;
  const directory=`.local/ui-rebuild/${pass}/${flow}`;
  await mkdir(directory,{recursive:true});
  const original=page.viewportSize();
  // Capture the actual post-click viewport before resizing, scrolling or a
  // locator screenshot can make an off-screen result appear reachable.
  const filename=state.replaceAll(/[^a-z0-9-]/gi,"-");
  await page.screenshot({path:`${directory}/${filename}-native-${original?.width??"unknown"}-viewport.png`,fullPage:false});
  if(viewportOnly||process.env.ARKET_UI_REVIEW_NATIVE_ONLY)return;
  const scroll=await page.evaluate(()=>scrollY);
  for(const width of [1440,390]){
    await page.setViewportSize({width,height:width===1440?900:844});
    await page.evaluate(async()=>{await Promise.all([...document.images].map(image=>image.decode().catch(()=>{})));});
    await page.screenshot({path:`${directory}/${filename}-${width}-viewport.png`,fullPage:false});
    await page.screenshot({path:`${directory}/${filename}-${width}.png`,fullPage:true});
  }
  const room=page.getByRole("complementary",{name:"Trade room"});
  if(await room.isVisible())await room.screenshot({path:`${directory}/${state.replaceAll(/[^a-z0-9-]/gi,"-")}-room.png`});
  if(original)await page.setViewportSize(original);
  await page.evaluate(y=>scrollTo(0,y),scroll);
}

// A 720×450 CSS viewport exercises a 1440×900 layout at 200% reflow.
// This checks layout/keyboard access, not physical paint or OS magnification.
export async function uiReflow(page:Page,flow:string,state:string){
  // A separate native recording keeps its viewport fixed. Ordinary journeys
  // retain the complete reflow matrix below.
  if(process.env.ARKET_UI_REVIEW_NATIVE_ONLY)return;
  const original=page.viewportSize(),scroll=await page.evaluate(()=>scrollY);
  for(const [width,height] of [[320,844],[768,900],[720,450]]){
    await page.setViewportSize({width,height});
    if(!await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))throw new Error(`Horizontal overflow at ${width}px`);
    if(process.env.ARKET_UI_REVIEW){
      const directory=`.local/ui-rebuild/${process.env.ARKET_UI_REVIEW}/${flow}`;await mkdir(directory,{recursive:true});
      await page.screenshot({path:`${directory}/${state}-${width}.png`,fullPage:true});
    }
  }
  if(original)await page.setViewportSize(original);
  await page.evaluate(y=>scrollTo(0,y),scroll);
}
