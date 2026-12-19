import {commands,searchCommands} from "./commands.ts";
import {fields,fiat,sats,tradeSide} from "./human.ts";
import {wrap} from "./terminal.ts";

export type Args = Record<string,string>;
export type Data = Record<string,unknown>;
export type Link = {op:string;args?:Args;form?:boolean};
export type Row = {label:string;link?:Link;detail?:Data;hint?:string;search?:string;direction?:"in"|"out"};
export type View = {op:string;args:Args;value:unknown;pos:number;query?:string;loading?:boolean;updated?:number;error?:string};
export const tabs = ["wallet.list","balance","history","book","trades"];
export const names = ["Wallets","Balance","Activity","Market","Trades"];
export const readable = new Set([...tabs,"wallet.status","payment","bitcoin.status","lightning.status","offer.show","trade.show","trade.chat","trade.case","market.policy"]);
const rails=commands.map(c=>c.name).filter(name=>["receive","send","payment"].includes(name)||/^(lightning|bitcoin)\./.test(name));
export const walletSelection = new Set(["wallet.list","wallet.create","wallet.import","wallet.switch","wallet.unlock","wallet.lock"]);
export const data = (v:unknown):Data => typeof v==="object" && v!==null ? v as Data : {};
const strings = (v:unknown):string[] => Array.isArray(v)?v.filter(s=>typeof s==="string"):[];
export const view = (op:string,value:unknown,args:Args={}):View=>({op,args,value,pos:0});
export function walletScreen(profile:Data){
  const screen=view("wallet.list",profile);
  screen.pos=Math.max(0,strings(profile.wallets).findIndex(name=>name===profile.active));
  return screen;
}


function detailRows(value:unknown,width:number):Row[]{
  const lines=value&&typeof value==="object"?fields(data(value),""):[value??"Done"];
  return lines.flatMap(line=>wrap(line,width).map(label=>({label})));
}

export const task = (op:string,args?:Args):Link=>({op,args,form:true});
function menu(ops:string[],args:Args={},catalog=false):Row[]{
  const rows:Row[]=[];
  for(const name of ops){
    const command=commands.find(c=>c.name===name);
    if(!command)continue;
    const preset=Object.fromEntries(Object.entries(args).filter(([k])=>Object.hasOwn(command.params,k)));
    const direct=preset.id&&["trade.chat","trade.case"].includes(name);
    const action=command.argv.join(" ");
    const label=catalog?action.padEnd(22)+"  "+command.description:command.description;
    rows.push({label,hint:catalog?command.description:"arket-cli "+action,link:{op:name,args:preset,form:!direct}});
  }
  return rows;
}

function content({op,value,args,query}:View,width:number):Row[]{
  const result=data(value);
  const id=args.id||String(result.id??"");
  if(op==="commands")return menu(searchCommands(query??"").map(c=>c.name),{},true);
  if(op==="wallet.list"){
    const wallets=strings(result.wallets);
    return [...wallets.map(name=>({
      label:name===result.active?name+(result.unlocked?"  ·  Unlocked     Enter to lock":"  ·  Locked     Enter to unlock"):name+"  ·  Switch to this wallet",
      link:name===result.active?task(result.unlocked?"wallet.lock":"wallet.unlock"):task("wallet.switch",{name}),
    })),{label:"Create a wallet",link:task("wallet.create"),hint:"Set up a new encrypted wallet on this device."},
      {label:"Import a wallet",link:task("wallet.import"),hint:"Use your recovery phrase to restore a saved wallet."},
      ...result.active?[{label:"Wallet status",link:task("wallet.status")}]:[{label:"Browse offers",link:{op:"book"},hint:"Explore the market without a wallet."}]];
  }
  if(op==="setup")return [
    {label:"Create a wallet",link:task("wallet.create")},
    {label:"Import a wallet",link:task("wallet.import")},
    {label:"Browse offers without a wallet",link:{op:"book"}},
  ];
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
    const compact=width<60;
    const rows:Row[]=items.map(item=>{
      if(op==="history"){
        const date=typeof item.createdAt==="number"?new Date(item.createdAt).toLocaleDateString():"";
        const incoming=item.direction==="in";
        const amount=sats(item.amount??"—");
        const direction=incoming?"↙ In ":"↗ Out";
        const label=[direction,compact?amount:amount.padStart(17),item.kind,item.status,date].join("  ");
        return {label,detail:item,direction:incoming?"in":"out",search:[item.id,item.txid,item.tradeID].join(" ")};
      }
      const id=String(item.id),market=op==="book";
      const side=tradeSide(item);
      const price=fiat(item);
      const premium=item.premium==null?"":(Number(item.premium)>0?"+":"")+item.premium+"%";
      const methods=String(item.method||strings(item.methods).join(", "));
      const status=market?premium:String(item.state??"").replaceAll("_"," ");
      const label=[side.padEnd(4),compact?price:price.padStart(22),compact?status:status.padStart(market?7:14),methods].join("  ");
      const hint=[item.sats&&(item.estimated?"≈ ":"")+sats(item.sats),methods,market&&item.makerRole&&"Maker "+item.makerRole,id].filter(Boolean).join("  ·  ");
      return {label:(pending.delete(id)?"Pending  ":"")+label,hint,search:hint,
        link:{op:market?"offer.show":"trade.show",args:{id}}};
    });
    if(op==="trades"&&!args.after&&args.history!=="true"){
      for(const id of pending)rows.push({label:"Pending trade  "+id,link:{op:"trade.show",args:{id}}});
    }
    if(!rows.length)rows.push({label:op==="book"?"No offers on this page":op==="trades"?"No trades on this page":"No activity on this page"});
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


// Moving the cursor only changes focus. Reuse the projection for the same
// immutable reply, including receipts with many formatted timestamps.
const rendered=new WeakMap<View,{width:number;value:unknown;query?:string;rows:Row[]}>();
export function screenRows(v:View,width:number):Row[]{
  if(v.value===undefined&&(v.loading||v.error))return [];
  const query=v.op==="commands"?v.query:undefined;
  let entry=rendered.get(v);
  if(!entry||entry.width!==width||entry.value!==v.value||entry.query!==query){
    entry={width,value:v.value,query,rows:content(v,width)};
    rendered.set(v,entry);
  }
  const rows=entry.rows;
  if(v.op==="commands"||!v.query)return rows;
  const terms=v.query.trim().toLowerCase().split(/\s+/);
  return rows.filter(row=>{
    if(!row.detail&&!row.link)return false;
    const text=(row.label+" "+(row.search??"")).toLowerCase();
    return terms.every(term=>text.includes(term));
  });
}

// Every action for a trade has the same ID. Never move the selection to
// another approval just because the action list changed during refresh.
export function refreshedPosition(row:Row|undefined,rows:Row[],previous:number){
  const link=row?.link;
  if(link){
    const index=rows.findIndex(r=>r.link?.op===link.op&&r.link.args?.id===link.args?.id&&r.link.args?.name===link.args?.name);
    if(index>=0)return index;
    const detail=rows.findIndex(r=>!r.link);
    return detail;
  }else if(row?.detail?.id){
    const index=rows.findIndex(r=>r.detail?.id===row.detail?.id);
    if(index>=0)return index;
  }
  return previous;
}
