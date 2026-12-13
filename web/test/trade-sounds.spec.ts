import {expect,test} from "@playwright/test";

for(const mode of ["default","legacy mute","unsupported"]){
  test(`trade lab releases Bitcoin with ${mode} audio`,async({page})=>{
    await page.addInitScript(mode=>{
      if(mode==="legacy mute")localStorage.setItem("arket.feedback.v1",JSON.stringify({sound:false}));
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
    await page.goto("/__dev/trade-lab?frame=1&state=payment_sent&maker=buyer&viewer=seller");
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

for(const shell of ["arketAndroidShell","arketMobileShell","browser"]){
  test(`trade feedback uses one haptic path and reserves confirmation for completion on ${shell}`,async({page})=>{
    await page.addInitScript(shell=>{
      const pulses:unknown[]=[];
      Object.assign(window,{pulses});
      if(shell!=="browser")Object.assign(window,{
        [shell]:true,
        __TAURI__:{core:{invoke:async(command:string,args:{kind:string})=>pulses.push([command,args.kind])}},
      });
      Object.defineProperty(navigator,"vibrate",{value:(pattern:unknown)=>pulses.push(pattern)});
    },shell);
    const pulses=()=>page.evaluate(()=>(window as typeof window & {pulses:unknown[]}).pulses);
    await page.goto("/__dev/trade-lab?frame=1&state=payment_sent&maker=buyer&viewer=seller");
    await page.getByRole("button",{name:"Release Bitcoin",exact:true}).click();
    const native=shell!=="browser";
    expect(await pulses()).toEqual(native?[["trade_haptic","tick"]]:[6]);
    // Model the time spent reviewing the confirmation.
    await page.waitForTimeout(120);
    await page.getByRole("button",{name:"Confirm payment and release",exact:true}).click();
    await expect(page.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","completed");
    await expect.poll(pulses).toEqual(native
      ? ["tick","press","confirm"].map(kind=>["trade_haptic",kind])
      : [6,12,[9,52,16]]);
  });
}
