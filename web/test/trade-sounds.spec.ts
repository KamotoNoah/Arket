import {expect,test} from "@playwright/test";

test.use({baseURL:process.env.ARKET_TEST_LAB_URL});

for(const mode of ["default","unsupported"]){
  test(`trade lab releases Bitcoin with ${mode} audio`,async({page})=>{
    await page.addInitScript(mode=>{
      if(mode==="unsupported")Object.defineProperty(window,"AudioContext",{value:undefined});
      // Observe the envelope length without depending on a particular note count.
      const lengths:number[]=[];
      Object.assign(window,{soundLengths:lengths});
      const stop=OscillatorNode.prototype.stop;
      OscillatorNode.prototype.stop=function(when=0){
        lengths.push(when-this.context.currentTime);
        stop.call(this,when);
      };
    },mode);
    const longest=()=>page.evaluate(()=>Math.max(0,...(window as typeof window & {soundLengths:number[]}).soundLengths));
    await page.goto("/?frame=1&state=payment_sent&maker=buyer&viewer=seller");
    await page.getByRole("button",{name:"Release Bitcoin",exact:true}).click();
    const tap=await longest();
    if(mode!=="unsupported")expect(tap).toBeGreaterThan(0);
    else expect(tap).toBe(0);
    await page.getByRole("button",{name:"Confirm payment and release",exact:true}).click();
    await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","completed");
    if(mode!=="unsupported")expect(await longest()).toBeGreaterThan(.8);
    else expect(await longest()).toBe(0);
  });
}
