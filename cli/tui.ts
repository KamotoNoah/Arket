import process from "node:process";
import {parameters} from "./forms.ts";
import {navigationInput} from "./input.ts";
import {publicReads,walletTabs} from "./commands.ts";
import {readable} from "./read-links.ts";
import {layout} from "./screen.ts";
import {bold,clear,clip,cursor,normal,paint,terminalText,wrap} from "./terminal.ts";
import {data,refreshedPosition,screenRows,tabs,task,view,walletScreen,walletSelection,
  type Args,type Data,type Link,type View} from "./views.ts";

type Run=(op:string,args:Args,background?:boolean)=>Promise<unknown>;
const idleMs=30*60_000,refreshMs=15_000;
const lists=new Set(["history","trades","book","wallet.list","commands"]);
const size=()=>({columns:process.stdout.columns||80,lines:process.stdout.rows||24});
const message=(error:unknown)=>terminalText(error instanceof Error?error.message:"The command could not be completed.");

// In an alternate screen there is no scrollback. Show every line of the
// approval before the common, explicit confirmation prompt.
export async function reviewPages(formatted:string){
  const {stdout}=process;
  const input=navigationInput(),expires=Date.now()+90_000;
  let page=0;
  try{
    while(true){
      const width=Math.max(1,size().columns-2),height=Math.max(1,size().lines-4);
      const lines=formatted.split("\n").flatMap(line=>wrap(line,width));
      const pages=Math.ceil(lines.length/height);
      page=Math.min(page,pages-1);
      stdout.write(clear+"Review  "+(page+1)+" / "+pages+"\n"+lines.slice(page*height,(page+1)*height).join("\n")+"\n");
      if(pages===1)return;
      const last=page===pages-1;
      stdout.write("Enter "+(last?"Continue to confirmation":"Next")+"    ← Previous    Esc Cancel");
      const {name}=await input.next(expires);
      if(["escape","q","ctrl+c","timeout"].includes(name))throw Error("Review cancelled or expired.");
      if(name==="redraw")page=0;
      if(name==="left"||name==="up")page=Math.max(0,page-1);
      if(name==="return"&&last){stdout.write("\n");return;}
      if(!last&&["return","right","down","space"].includes(name))page++;
    }
  }finally{input.pause();}
}

function repaint(v:View,value:unknown){
  // The user can move while a page request is in flight. Match the row
  // selected at completion, never an earlier position or a neighboring offer.
  const width=Math.max(1,size().columns-4);
  const row=screenRows(v,width)[v.pos];
  v.value=value;v.loading=false;v.error=undefined;v.updated=Date.now();
  const rows=screenRows(v,width);
  v.pos=!row&&v.op==="balance"?Math.max(0,rows.findIndex(r=>r.link)):refreshedPosition(row,rows,v.pos);
}

export async function tui(run:Run):Promise<void>{
  const {stdin,stdout}=process;
  if(!stdin.isTTY||!stdout.isTTY)throw Error("The interactive interface requires a terminal.");
  let profile=data(await run("wallet.list",{})),current=walletScreen(profile);
  let section=0,expires=Date.now()+idleMs,pollAt=Date.now()+refreshMs;
  let searching=false,previous:string[]|undefined,lastWidth=0;
  const back:View[]=[],roots=new Map<number,View>();
  const input=navigationInput();
  function setProfile(next:Data,reset=false){
    const changed=reset||next.active!==profile.active||!!profile.unlocked&&!next.unlocked;
    profile=next;
    if(changed){
      roots.clear();back.length=0;section=0;
      current=walletScreen(profile);searching=false;
    }
    return changed;
  }
  function leave(){
    current=back.pop()??walletScreen(profile);
    if(current.op==="wallet.list")section=0;
    searching=current.op==="commands";
  }
  function push(next:View){
    back.push(current);current=next;
    searching=next.op==="commands";
  }
  function selectTab(index:number,next:View){
    section=index;
    roots.set(index,next);
    current=next;back.length=0;searching=false;
  }
  function refreshPage(target:View){
    if(target.loading)return;
    target.loading=true;target.error=undefined;
    const privateTab=!publicReads.has(target.op);
    void run(target.op,target.args,privateTab).then(value=>repaint(target,value)).catch(error=>{
      target.loading=false;target.error=message(error);
    }).finally(()=>{
      if(target===current)input.redraw();
    });
  }
  function redraw(){
    const {columns,lines}=size();
    const screen=layout(current,profile,section,searching,columns,lines);
    if(lastWidth!==columns||previous?.length!==screen.frame.length)previous=undefined;
    const output=paint(screen.frame,previous);
    if(output)stdout.write(output);
    previous=screen.frame;lastWidth=columns;
    return screen;
  }
  function prompt(){
    input.pause();previous=undefined;
    stdout.write(cursor+clear);
  }
  async function perform(next:Link,tab:number,refresh:boolean,filter:boolean){
    const {op}=next;
    if(op==="commands"){push(view(op,null));return;}
    if(!profile.active&&!walletSelection.has(op)&&!publicReads.has(op)){
      if(tab>=0)selectTab(tab,view("setup",null));
      else if(current.op!=="setup")push(view("setup",null));
      return;
    }
    let args=next.args??{};
    if(next.form){
      prompt();
      const filled=await parameters(op,args,filter?current.args:undefined);
      if(!filled)return;
      args=filled;
    }
    if(op==="book"&&!refresh&&!filter&&!next.form&&!next.args)tab=tabs.indexOf(op);
    if(publicReads.has(op)||profile.unlocked&&walletTabs.has(op)){
      if(tab>=0){
        const root=roots.get(tab)??view(op,undefined,args);
        selectTab(tab,root);
      }else if(filter){
        current=view(op,undefined,args);
        if(!back.length)roots.set(section,current);
      }else if(!refresh)push(view(op,undefined,args));
      if(tab<0||current.error||Date.now()-(current.updated??0)>=refreshMs)refreshPage(current);
      return;
    }
    if(op==="wallet.list"){
      if(!setProfile(data(await run(op,{}))))selectTab(0,walletScreen(profile));
      return;
    }
    // Only the wallet session can own a private prompt. Hold navigation
    // until the request has finished and clear any type-ahead first.
    prompt();
    stdout.write(bold+clip(op.replaceAll("."," ")+"…",size().columns-1)+normal+"\n\n");
    if(!readable(op))for(const root of roots.values())root.updated=undefined;
    const value=await run(op,args);
    pollAt=Date.now()+refreshMs;
    // A second read can fail after the wallet has already acted. Forget
    // private views if the session changed, but acknowledge the first reply.
    const selection=walletSelection.has(op);
    const after=await run("wallet.list",{}).then(data,()=>undefined);
    const issue=!after?"Could not refresh wallets. Press 1 to reload them.":
      selection?undefined:after.active!==profile.active?"The selected wallet changed. Open the original wallet.":
      !after.unlocked&&op!=="wallet.status"?"The wallet locked. Unlock it to continue.":undefined;
    if(setProfile(after??{},selection||!!issue)){
      if(issue){
        const check=selection||readable(op)?"":" Check Activity or Trades before repeating the action.";
        push(view("Command finished",issue+check));
      }
      return;
    }
    if(refresh){repaint(current,value);return;}
    const updated=view(op,value,args);
    if(op==="balance")updated.pos=Math.max(0,screenRows(updated,size().columns-4).findIndex(r=>r.link));
    if(tab>=0){
      updated.updated=Date.now();
      selectTab(tab,updated);
    }else if(updated.op===current.op&&updated.args.id&&updated.args.id===current.args.id&&!args.after){
      current=updated;
    }else push(updated);
  }

  const reset=()=>{input.pause();stdout.write(normal+cursor+"\x1b[?1049l");};
  stdout.write("\x1b[?1049h");
  process.once("exit",reset);
  try{
    while(true){
      const {row,height,pos,length}=redraw();
      const poll=profile.unlocked||current.op==="book";
      const {name:key,char}=await input.next(poll?Math.min(expires,pollAt):expires);
      if(key==="redraw")continue;
      if(key==="timeout"){
        if(Date.now()>=expires)return;
        pollAt=Date.now()+refreshMs;
        if(profile.unlocked)setProfile(data(await run("wallet.list",{}).catch(()=>({}))));
        if(current.op==="book"&&!searching&&Date.now()-(current.updated??0)>=refreshMs)refreshPage(current);
        continue;
      }
      expires=Date.now()+idleMs;
      if(key==="ctrl+c")return;
      if(searching){
        if(key==="escape"){
          if(current.op==="commands")leave();
          else{searching=false;current.query="";current.pos=0;}
          continue;
        }
        const query=current.query??"";
        if(key==="backspace"||key==="ctrl+u"||(char&&terminalText(char)===char&&[...char].length===1)){
          current.query=key==="ctrl+u"?"":key==="backspace"?[...query].slice(0,-1).join(""):(query+char).slice(0,128);
          current.pos=0;continue;
        }
        if(!["up","down","pageup","pagedown","home","end","return","right"].includes(key))continue;
        if(current.op!=="commands"&&(key==="return"||key==="right"))searching=false;
      }
      if(key==="q")return;
      if(key==="up"||key==="k"){current.pos=Math.max(0,pos-1);continue;}
      if(key==="down"||key==="j"){current.pos=Math.max(0,Math.min(pos+1,length-1));continue;}
      if(key==="pageup"||key==="pagedown"){current.pos=Math.max(0,Math.min(length-1,pos+(key==="pageup"?-height:height)));continue;}
      if(key==="home"||key==="end"){current.pos=key==="home"?0:Math.max(0,length-1);continue;}
      if(key==="escape"||key==="left"){
        if(current.query){current.query="";current.pos=0;}
        else leave();
        continue;
      }
      if(char==="/"&&lists.has(current.op)){searching=true;continue;}
      if(char==="?"||char==="/"||key==="ctrl+p"){push(view("commands",null));continue;}
      const open=key==="return"||key==="right";
      if(open&&row?.detail){push(view("activity",row.detail));continue;}
      const refresh=key==="r"&&readable(current.op);
      const filter=key==="f"&&["book","trades"].includes(current.op);
      const tab=key==="tab"?(section+1)%tabs.length:key==="backtab"?(section+tabs.length-1)%tabs.length:
        /^[1-5]$/.test(key)?Number(key)-1:-1;
      const next=tab>=0?{op:tabs[tab]}:refresh?{op:current.op,args:current.args}:open?row?.link:
        key==="n"?task("offer.create"):filter?task(current.op):key==="ctrl+l"&&profile.unlocked?task("wallet.lock"):undefined;
      if(!next)continue;
      try{await perform(next,tab,refresh,filter);}
      catch(error){
        if(profile.active||walletSelection.has(next.op))
          setProfile(data(await run("wallet.list",{}).catch(()=>({}))),walletSelection.has(next.op));
        if(message(error)!=="Cancelled.")push(view("Error",message(error)));
      }
    }
  }finally{process.off("exit",reset);reset();}
}
