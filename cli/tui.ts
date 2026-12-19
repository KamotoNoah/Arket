import {emitKeypressEvents, type Key} from "node:readline";
import {createInterface} from "node:readline/promises";
import {stdin, stdout} from "node:process";
import {commands} from "./commands.ts";

type Args = Record<string,string>;
type Run = (op:string,args:Args)=>Promise<unknown>;
type Data = Record<string,unknown>;
type Link = {op:string;args?:Args;form?:boolean};
type Row = {label:string;link?:Link;detail?:Data};
type View = {op:string;args:Args;value:unknown;pos:number};
const tabs = ["wallet.list","balance","history","book","trades","commands"];
const names = ["Wallets","Balance","History","Orderbook","Trades","Commands"];
const idleMs=30*60_000;
const readable = new Set([...tabs.slice(0,5),"wallet.status","payment","bitcoin.status","lightning.status","offer.show","trade.show","trade.chat","trade.case","market.policy"]);
const rails=commands.map(c=>c.name).filter(name=>["receive","send","payment"].includes(name)||/^(lightning|bitcoin)\./.test(name));
const walletSelection = new Set(["wallet.list","wallet.create","wallet.import","wallet.switch","wallet.unlock","wallet.lock"]);
const data = (v:unknown):Data => typeof v==="object" && v!==null ? v as Data : {};
const strings = (v:unknown):string[] => Array.isArray(v)?v.filter(s=>typeof s==="string"):[];
const view = (op:string,value:unknown,args:Args={}):View=>({op,args,value,pos:0});
function walletScreen(profile:Data){
  const screen=view("wallet.list",profile);
  screen.pos=Math.max(0,strings(profile.wallets).findIndex(name=>name===profile.active));
  return screen;
}

// Coordinator and peer text must not be able to clear the screen, move the
// cursor, set a clipboard, or reorder a displayed amount with bidi controls.
export const terminalText = (v:unknown) => String(v??"").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu," ");
function wrap(value:unknown,width:number){
  const lines:string[]=[];
  let line="",cells=0;
  for(const char of terminalText(value)){
    // Conservatively allow two terminal cells for non-Latin text.
    const size=char.codePointAt(0)!>255?2:1;
    if(cells+size>width){lines.push(line);line="";cells=0;}
    line+=char;cells+=size;
  }
  lines.push(line);
  return lines;
}

function detailRows(value:unknown,width:number):Row[]{
  if(!value||typeof value!=="object")return wrap(value??"Done",width).map(label=>({label}));
  return Object.entries(value).flatMap(([name,v])=>{
    if(v===undefined)return [];
    const label=name.replace(/([a-z])([A-Z])/g,"$1 $2").replaceAll("_"," ").toLowerCase();
    const time=typeof v==="number"&&/(?:deadline|Until|ExpiresAt|ReadyAt|Deadline|createdAt)$/.test(name);
    const text=time?new Date(v<1e12?v*1000:v).toLocaleString():
      Array.isArray(v)&&v.every(x=>typeof x==="string")?v.join(", "):
      typeof v==="object"?JSON.stringify(v):String(v);
    return wrap(label.padEnd(18)+"  "+text,width).map(label=>({label}));
  });
}

const task = (op:string,args?:Args):Link=>({op,args,form:true});
function menu(ops:string[],args:Args={}):Row[]{
  const rows:Row[]=[];
  for(const name of ops){
    const command=commands.find(c=>c.name===name);
    if(!command)continue;
    const preset=Object.fromEntries(Object.entries(args).filter(([k])=>Object.hasOwn(command.params,k)));
    const direct=preset.id&&["trade.chat","trade.case"].includes(name);
    rows.push({label:command.name.padEnd(24)+command.description,link:{op:name,args:preset,form:!direct}});
  }
  return rows;
}

export function screenRows({op,value,args}:View,width:number):Row[]{
  const result=data(value);
  const id=args.id||String(result.id??"");
  if(op==="commands")return menu(commands.map(c=>c.name));
  if(op==="wallet.list"){
    const wallets=strings(result.wallets);
    return [...wallets.map(name=>({
      label:name===result.active?"* "+name+(result.unlocked?"  unlocked":"  locked"):"  "+name+"  → switch",
      link:name===result.active?task(result.unlocked?"wallet.lock":"wallet.unlock"):task("wallet.switch",{name}),
    })),...menu(["wallet.create","wallet.import",...(result.active?["wallet.status"]:[])])];
  }
  if(op==="balance"){
    const {availableSats,reservedSats,totalSats,partial,notice,...more}=result;
    const amounts=detailRows({availableSats,reservedSats,totalSats,partial,notice},width);
    const options=more.ordinaryCheckNeeded?["wallet.check-payments",...rails]:rails;
    return [...amounts,...menu(options),...detailRows(more,width)];
  }
  if(op==="payment"&&result.pending)return [...menu(["wallet.check-payments"]),...detailRows(value,width)];
  if(rails.includes(op)&&op!=="receive"&&!readable.has(op)){
    const status=op==="send"?"payment":op.split(".")[0]+".status";
    // Conversion IDs identify boarding batches, never withdrawal receipts.
    const receipt=id&&["send","lightning.pay","lightning.receive","bitcoin.withdraw"].includes(op);
    return [{label:"Check "+status,link:{op:status,args:receipt?{id}:{}}},...detailRows(value,width)];
  }
  if(["book","trades","history"].includes(op)){
    const items=Array.isArray(result.items)?result.items.map(data):[];
    const pending=new Set(strings(result.pendingTradeIDs));
    const rows:Row[]=items.map(item=>{
      if(op==="history"){
        const date=typeof item.createdAt==="number"?new Date(item.createdAt).toLocaleDateString():"";
        const label=[date,item.kind,item.direction,item.amount+" sats",item.status].join("  ");
        return {label,detail:item};
      }
      const label=[
        String(op==="book"?item.makerRole:item.state).padEnd(op==="book"?7:14),
        ((item.estimated?"~":"")+String(item.sats??"—")).padStart(10)+" sats",
        (item.minimum&&item.minimum!==item.amount?item.minimum+"–":"")+String(item.amount??"—")+" "+item.currency,
        item.premium!=null?String(item.premium)+"%":"",
        item.method||strings(item.methods).join(", "),
      ].join("  ");
      const id=String(item.id);
      return {label:(pending.delete(id)?"Pending  ":"")+label,link:{op:op==="book"?"offer.show":"trade.show",args:{id}}};
    });
    if(op==="trades"&&!args.after&&args.history!=="true"){
      for(const id of pending)rows.push({label:"Pending trade  "+id,link:{op:"trade.show",args:{id}}});
    }
    if(!rows.length)rows.push({label:"No results"});
    if(result.notice)rows.unshift(...wrap(result.notice,width).map(label=>({label})));
    if(typeof result.next==="string"&&result.next){
      const cursor=op==="history"?"before":"after";
      rows.push({label:"Next page →",link:{op,args:{...args,[cursor]:result.next}}});
    }
    return rows;
  }
  const {actions,...details}=result;
  const choices=strings(actions).filter(name=>/^(trade|offer)\./.test(name));
  if(["trade.chat","trade.case"].includes(op)&&Array.isArray(result.messages)){
    const rows=menu([...choices,"trade.show"],{id});
    if(result.frozen||result.closed)rows.push({label:"Conversation closed"});
    if(!result.messages.length)rows.push({label:args.after?"No newer messages":"No messages"});
    for(const message of result.messages){
      const {author,text,pending,createdAt}=data(message);
      rows.push({label:[author==="trader"?"you":author,pending?"pending":createdAt].filter(Boolean).join("  ")});
      rows.push(...wrap(text,width-2).map(line=>({label:"  "+line})));
    }
    if(typeof result.cursor==="string"&&result.cursor&&result.cursor!==args.after)
      rows.push({label:"Check newer messages →",link:{op,args:{id,after:result.cursor}}});
    return rows;
  }
  if(op==="activity"){
    const links=typeof result.tradeID==="string"?menu(["trade.show"],{id:result.tradeID}):
      typeof result.lightningReceiptID==="string"?menu(["lightning.status"],{id:result.lightningReceiptID}):
      result.kind==="Bitcoin withdrawal"&&id?menu(["bitcoin.status"],{id}):
      result.kind==="Ark transfer"&&result.direction==="out"&&typeof result.txid==="string"?menu(["payment"],{id:result.txid}):[];
    return [...links,...detailRows(value,width)];
  }
  const body=actions?{next:details.next,...details}:value;
  return [...menu([...new Set(choices)],id?{id}:{}),...detailRows(body,width)];
}

async function parameters(op:string,preset:Args){
  const command=commands.find(c=>c.name===op);
  if(!command)throw new Error("Unknown command");
  const fields=Object.keys(command.params).filter(k=>!Object.hasOwn(preset,k));
  if(!fields.length)return preset;
  const args={...preset};
  const input=createInterface({input:stdin,output:stdout,historySize:0});
  const cancel=new AbortController();
  input.on("SIGINT",()=>cancel.abort());
  input.on("close",()=>cancel.abort());
  try{
    stdout.write(command.description+"\nEnter skips optional fields. A single dot skips the rest. Ctrl+C cancels.\n\n");
    for(const name of fields){
      const required=command.required.includes(name);
      const signal=AbortSignal.any([cancel.signal,AbortSignal.timeout(idleMs)]);
      const answer=await input.question(name+(required?" *":"")+"  "+command.params[name]+"\n> ",{signal});
      if(!required&&answer===".")break;
      if(required&&!answer.trim())return;
      if(answer.trim())args[name]=answer.trim();
    }
    return args;
  }catch(error){if(!cancel.signal.aborted)throw error;}
  finally{input.close();}
}

function keypress(expires:number,pollAt=Infinity){
  return new Promise<string>(resolve=>{
    const quit=()=>done("q");
    const timer=setTimeout(()=>done(pollAt<expires?"poll":"q"),Math.max(0,Math.min(expires,pollAt)-Date.now()));
    const resize=()=>done("resize");
    const read=(str:string|undefined,key:Key)=>done(key.ctrl&&key.name==="c"?"q":key.name||str||"");
    function done(value:string){
      clearTimeout(timer);
      stdin.off("end",quit);stdin.off("keypress",read);stdout.off("resize",resize);
      stdin.setRawMode(false);stdin.pause();
      resolve(value);
    }
    stdin.setRawMode(true);stdin.resume();
    stdout.once("resize",resize);stdin.once("end",quit);stdin.once("keypress",read);
  });
}

const clear="\x1b[2J\x1b[H",normal="\x1b[0m",cursor="\x1b[?25h";

// Alternate screens have no scrollback. Show all the terms before handing
// control back to the same confirmation prompt used by a one-shot command.
export async function reviewPages(formatted:string){
  let page=0;
  const expires=Date.now()+90_000;
  while(true){
    const width=Math.max(8,stdout.columns-2),height=Math.max(1,stdout.rows-4);
    const lines=formatted.split("\n").flatMap(line=>wrap(line,width));
    const pages=Math.ceil(lines.length/height);
    page=Math.min(page,pages-1);
    stdout.write(clear+"Review  "+(page+1)+" / "+pages+"\n"+lines.slice(page*height,(page+1)*height).join("\n")+"\n");
    if(pages===1)return;
    const last=page===pages-1;
    stdout.write("Enter "+(last?"Continue to confirmation":"Next")+"    ← Previous    Esc Cancel");
    const key=await keypress(expires);
    if(key==="escape"||key==="q")throw Error("Review cancelled or expired.");
    if(key==="resize")page=0;
    if(key==="left"||key==="up")page=Math.max(0,page-1);
    if(key==="return"&&last){stdout.write("\n");return;}
    if(!last&&(key==="return"||key==="right"||key==="down"||key==="space"))page++;
  }
}

const columns=()=>Math.max(16,stdout.columns-2);
function draw(v:View,profile:Data){
  const width=columns(),height=Math.max(1,stdout.rows-6);
  const rows=screenRows(v,width-2);
  v.pos=Math.min(Math.max(0,v.pos),Math.max(0,rows.length-1));
  const start=Math.max(0,Math.min(v.pos-Math.floor(height/2),rows.length-height));
  const clip=(text:string)=>wrap(text,width)[0];
  const title=names[tabs.indexOf(v.op)]??v.op;
  const body=rows.slice(start,start+height).map((row,i)=>i+start===v.pos?
    "\x1b[7m"+clip("> "+row.label)+normal:clip("  "+row.label));
  const hints=v.op==="book"?"Maker · sats · fiat · premium · methods    f Filter    n New offer    r Refresh":
    v.op==="wallet.list"?"Enter  Switch wallets or lock / unlock the active wallet":
    v.op==="trades"?"Enter  Trade details and actions    f Filter    n New offer":
    readable.has(v.op)?"r Refresh":"";
  const lines=[
    "\x1b[1;38;5;208mARKET"+normal+clip("  "+[profile.network,profile.active,profile.active?(profile.unlocked?"unlocked":"locked"):""].filter(Boolean).join(" · ")).slice(0,width-5),
    clip("1 Wallets   2 Balance   3 History   4 Orderbook   5 Trades   ? Commands"),
    "\x1b[1m"+clip(title+"  "+(rows.length?v.pos+1:0)+"/"+rows.length)+normal,
    ...body,...Array<string>(height-body.length).fill(""),
    clip(hints),clip("↑↓ Move   Enter Open   Esc Back   ? Commands   q Quit"),
  ];
  stdout.write("\x1b[?25l"+clear+lines.join("\n"));
  return {row:rows[v.pos],height};
}

// Every action for a trade has the same ID. Never move the selection to
// another approval just because the action list changed during refresh.
export function refreshedPosition(row:Row|undefined,rows:Row[],previous:number){
  const link=row?.link;
  if(link){
    const index=rows.findIndex(r=>r.link?.op===link.op&&r.link.args?.id===link.args?.id);
    if(index>=0)return index;
    const detail=rows.findIndex(r=>!r.link);
    if(detail>=0)return detail;
  }else if(row?.detail?.id){
    const index=rows.findIndex(r=>r.detail?.id===row.detail?.id);
    if(index>=0)return index;
  }
  return previous;
}

export async function tui(run:Run):Promise<void>{
  if(!stdin.isTTY||!stdout.isTTY)throw new Error("The interactive interface requires a terminal.");
  let profile=data(await run("wallet.list",{}));
  let current=walletScreen(profile);
  let expires=Date.now()+idleMs,pollAt=Date.now()+15_000;
  const back:View[]=[];
  function wallets(value:unknown,reset=false){
    const next=data(value);
    const changed=reset||next.active!==profile.active||!!profile.unlocked&&!next.unlocked;
    if(changed){
      current=walletScreen(next);
      back.length=0;
    }
    profile=next;
    return changed;
  }
  const reset=()=>{stdin.setRawMode(false);stdin.pause();stdout.write(normal+cursor+"\x1b[?1049l");};
  emitKeypressEvents(stdin);
  stdout.write("\x1b[?1049h");
  process.once("exit",reset);
  try{
    while(true){
      const {row,height}=draw(current,profile);
      const key=await keypress(expires,profile.unlocked||current.op==="book"?pollAt:Infinity);
      if(key==="q")return;
      if(key==="poll"){
        pollAt=Date.now()+15_000;
        // The worker can expire independently while the user scrolls.
        if(profile.unlocked)wallets(await run("wallet.list",{}));
        if(current.op!=="book")continue;
      }
      if(key!=="resize"&&key!=="poll")expires=Date.now()+idleMs;
      if(key==="up"||key==="k"){current.pos--;continue;}
      if(key==="down"||key==="j"){current.pos++;continue;}
      if(key==="pageup"||key==="pagedown"){current.pos+=key==="pageup"?-height:height;continue;}
      if(key==="home"||key==="end"){current.pos=key==="home"?0:Infinity;continue;}
      if(key==="escape"||key==="left"){current=back.pop()??walletScreen(profile);continue;}
      const open=key==="return"||key==="right";
      if(open&&row?.detail){back.push(current);current=view("activity",row.detail);continue;}
      const refresh=(key==="r"||key==="poll")&&readable.has(current.op);
      const tab=key==="?"?"commands":tabs[Number(key)-1];
      const next:Link|undefined=tab?{op:tab}:refresh?{op:current.op,args:current.args}:
        open?row?.link:key==="n"?task("offer.create"):key==="f"&&["book","trades"].includes(current.op)?task(current.op):undefined;
      if(!next)continue;
      const {op}=next;
      try{
        if(key!=="poll")stdout.write(cursor+clear+op+"\n\n");
        const args=next.form?await parameters(op,next.args??{}):next.args??{};
        if(!args)continue;
        const value=op==="commands"?null:await run(op,args);
        pollAt=Date.now()+15_000;
        if(walletSelection.has(op)){
          wallets(op==="wallet.list"?value:await run("wallet.list",{}),true);
          continue;
        }
        if(profile.active&&key!=="poll"&&wallets(await run("wallet.list",{})))continue;
        // Refresh a receipt through an authenticated read, never by repeating
        // the operation which produced it.
        const result=data(value);
        const room=!readable.has(op)&&typeof result.state==="string"&&Array.isArray(result.actions);
        const updated=room?view("trade.show",value,{id:String(result.id)}):
          op==="trade.reply"&&Array.isArray(result.messages)?view("trade.case",value,{id:args.id}):
          view(op,value,readable.has(op)?args:args.id?{id:args.id}:{});
        const sameRoom=updated.op===current.op&&updated.args.id&&updated.args.id===current.args.id&&!args.after;
        if(tab&&op!=="commands")back.length=0;
        else if(!refresh&&!sameRoom)back.push(current);
        if(op==="balance"&&!refresh)updated.pos=screenRows(updated,columns()-2).findIndex(r=>r.link);
        if(refresh)updated.pos=refreshedPosition(row,screenRows(updated,columns()-2),current.pos);
        current=updated;
      }catch(error){
        // Even an unsuccessful import can have closed the previous wallet.
        if(profile.active||walletSelection.has(op))
          wallets(await run("wallet.list",{}).catch(()=>({})),walletSelection.has(op));
        back.push(current);
        current=view("Error",error instanceof Error?error.message:"The command could not be completed.");
      }
    }
  }finally{process.off("exit",reset);reset();}
}
