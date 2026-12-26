import {shellCommands} from "./commands.ts";
import {format} from "./prompt.ts";
import {resultReads,type Read} from "./read-links.ts";
import {heading,terminalText as text} from "./terminal.ts";

type Row=Record<string,unknown>;
type Args=Record<string,string>;
const record=(value:unknown):value is Row=>!!value&&typeof value==="object"&&!Array.isArray(value);
const title=(value:string)=>value.charAt(0).toUpperCase()+value.slice(1);
const label=(key:string)=>title(text(key).replace(/([a-z])([A-Z])/g,"$1 $2").replaceAll("_"," ").toLowerCase()
  .replace(/\b(ids?|txid|lnurl)\b/g,s=>s==="ids"?"IDs":s.toUpperCase()));
export const sats=(value:unknown)=>text(value).replace(/\B(?=(\d{3})+(?!\d))/g,",")+" sats";
function time(value:unknown){
  if(typeof value==="number"&&value>0){
    const date=new Date(value<1e12?value*1000:value);
    if(Number.isFinite(date.getTime()))return date.toISOString().replace("T"," ").replace(".000Z"," UTC");
  }
  return text(value);
}
function scalar(key:string,value:unknown){
  if(typeof value==="boolean")return value?"yes":"no";
  if(value===null)return "—";
  if(/At$|Until$|[Dd]eadline$/.test(key))return time(value);
  if(key==="text"||key==="description")return format(value,true);
  if(/Sats$/.test(key)||["sats","amount","fee","fundAmount","expectedAmount","payAmount","refundedAmount"].includes(key))
    return sats(value);
  if(key==="premium")return text(value)+"%";
  if(["fundingWindow","duration","seconds","chatSeconds"].includes(key))return text(value)+" s";
  return text(value);
}

// Preserve nested receipt fields and full IDs. Only the explicit list views
// below summarize rows. Reviews take a separate, lossless path.
export function fields(row:Row,indent="  "):string[]{
  const lines:string[]=[];
  for(const [key,value] of Object.entries(row)){
    if(value===undefined)continue;
    const name=key==="sats"?"Bitcoin":label(key.replace(/Sats$/,""));
    if(record(value)){
      lines.push(indent+label(key),...fields(value,indent+"  "));
    }else if(Array.isArray(value)&&value.some(record)){
      lines.push(indent+name);
      value.forEach((v,i)=>{
        const prefix=indent+"  "+(i+1)+". ";
        const [first,...rest]=fields(record(v)?v:{value:v}," ".repeat(prefix.length));
        lines.push(prefix+(first?.trimStart()??"—"),...rest);
      });
    }else{
      const display=(key==="amount"||key==="minimum")&&row.currency?text(value)+" "+text(row.currency):
        Array.isArray(value)?value.map(text).join(", ")||"none":scalar(key,value);
      lines.push(indent+name.padEnd(19)+"  "+display);
    }
  }
  return lines;
}
// The market describes the maker. Show the visitor's side, as the app does.
export function tradeSide(row:Row){
  if(row.role)return row.role==="buyer"?"Buy":row.role==="seller"?"Sell":"—";
  return row.makerRole==="buyer"?"Sell":row.makerRole==="seller"?"Buy":"—";
}
export function fiat(row:Row){
  return (row.minimum&&row.minimum!==row.amount?text(row.minimum)+"–":"")+text(row.amount??"—")+" "+text(row.currency);
}
function tradeSummary(row:Row){
  const amount=fiat(row);
  const role=title(text(row.role??row.makerRole))+(row.role?" (you)":" (maker)");
  const methods=row.method?text(row.method):Array.isArray(row.methods)?row.methods.map(text).join(", "):"";
  return [
    [tradeSide(row)+"  "+amount,(row.estimated?"≈ ":"")+sats(row.sats),role,text(row.state).replaceAll("_"," ")].join("  ·  "),
    [methods,row.premium===undefined?"":text(row.premium)+"% premium","ID "+text(row.id)].filter(Boolean).join("  ·  "),
  ];
}
function entry(row:Row){
  const {kind,direction,status,createdAt,amount,id,txid,tradeID,lightningReceiptID,fee,refundTxid}=row;
  return [
    [time(createdAt),text(kind),text(direction)+" "+sats(amount),text(status)].filter(Boolean).join("  ·  "),
    "ID "+text(id),
    ...fields({txid,tradeID,lightningReceiptID,fee,refundTxid},""),
  ];
}

// Never turn a peer's ID, cursor or message into shell syntax. Display the
// original separately when a command needs a placeholder.
function argument(value:unknown,placeholder:string){
  return typeof value==="string"&&/^[A-Za-z0-9][A-Za-z0-9_:./+=-]*$/.test(value)?value:placeholder;
}
function readCommand(label:string,{op,args}:Read,walletFlag:string){
  const lines:string[]=[],words=["arket-cli",...op.split(".")];
  for(const [key,value] of Object.entries(args)){
    const cursor=key==="before"||key==="after";
    if(cursor&&!argument(value,""))lines.push("Cursor  "+format(value,true));
    words.push("--"+key,argument(value,cursor?"CURSOR":key.toUpperCase()));
  }
  lines.push(label.padEnd(20)+words.join(" ")+walletFlag);
  return lines;
}
function actions(names:unknown,id:unknown,walletFlag:string){
  const lines:string[]=[];
  if(Array.isArray(names))for(const name of names){
    const c=shellCommands.find(cmd=>cmd.name===name&&cmd.required.includes("id"));
    if(c)lines.push("  arket-cli "+c.argv.join(" ")+" "+argument(id,"ID")+
      (c.required.includes("text")?" TEXT":"")+walletFlag+(c.effect?" --preview":""));
  }
  return lines.length?["","Available commands",...lines]:[];
}
function wallets(row:Row){
  const names=Array.isArray(row.wallets)?row.wallets:[];
  const lines=[heading("Wallets")+"  ·  "+text(row.network)+"  ·  "+text(row.coordinator),""];
  if(!names.length)lines.push("No saved wallets on this deployment.","",
    "  arket-cli wallet create NAME","  arket-cli wallet import NAME");
  else{
    for(const name of names)lines.push("  "+text(name)+(name===row.active?"  ·  selected  ·  "+(row.unlocked?"unlocked":"locked"):""));
    lines.push("","  arket-cli wallet switch NAME","  arket-cli balance --wallet NAME");
  }
  return lines.join("\n");
}
const headings:Record<string,string>={
  "wallet.create":"Wallet created","wallet.import":"Wallet imported","wallet.switch":"Wallet selected",
  balance:"Ark balance",history:"Activity",receive:"Ark address",send:"Ark payment",payment:"Ark payment",
  book:"Market",trades:"Trades","offer.show":"Public offer","trade.show":"Trade",
  "trade.chat":"Trader chat","trade.case":"Arbitrator messages","market.policy":"Market policy",
};
export function humanOutput(op:string,value:unknown,args:Args={},wallet?:string){
  if(!record(value))return text(value);
  if(Object.hasOwn(value,"review"))return format(value);
  if(op==="wallet.list")return wallets(value);
  const walletFlag=wallet?" --wallet "+argument(wallet,"NAME"):"";
  const {partial,notice,...row}=value;
  const {refresh,page,check}=resultReads(op,args,row,"shell");
  const lines=[heading(headings[op]??label(op.replaceAll(/[.-]/g," ")))+(wallet?"  ·  "+text(wallet):"")];
  if(partial)lines.push("Partial result. Some information is unavailable.");
  if(row.unknown)lines.push("Outcome unknown. Check status and history before trying again.");
  else if(row.pending===true)lines.push("Pending. Check status and history before trying again.");
  if(notice)lines.push(text(notice));
  lines.push("");
  if(op==="trade.wait"){
    lines.push(...fields(row));
    if(typeof row.cursor==="string")lines.push("",...readCommand("Wait again",{op,args:{id:args.id,after:row.cursor}},walletFlag));
  }else if(Array.isArray(row.items)){
    const {items,next,...info}=row;
    if(!items.length)lines.push(op==="history"?"No activity on this page.":op==="book"?"No matching offers.":"No trades on this page.");
    for(const item of items)if(record(item)){
      const [first,...rest]=op==="history"?entry(item):tradeSummary(item);
      lines.push(first,...rest.map(line=>"  "+line),"");
    }
    if(lines.at(-1)!=="")lines.push("");
    if(op==="book")lines.push(items.length?"Inspect an offer    arket-cli offer show ID":"Check filters       arket-cli market policy");
    if(op==="trades"&&(items.length||!page))lines.push(items.length?"Open a trade        arket-cli trade show ID"+walletFlag:
      "Browse offers       arket-cli book");
    if(page)lines.push(...readCommand("Next page",page,walletFlag));
    for(const key of Object.keys(info))if(Array.isArray(info[key])&&!info[key].length)delete info[key];
    lines.push(...fields(info));
  }else if(row.state&&row.currency&&row.sats!==undefined){
    const {amount,minimum,currency,sats,estimated,id,role,makerRole,state,method,methods,premium,next,actions:available,...details}=row;
    lines.push(...tradeSummary(row));
    if(next)lines.push("",text(next));
    lines.push(...actions(available,id,walletFlag),"","Terms and timing",...fields(details));
  }else{
    const {actions:available,cursor,...details}=row;
    lines.push(...fields(details),...actions(available,row.id,walletFlag));
    if(page)lines.push(...readCommand("New messages",page,walletFlag));
    if(row.unlocked)lines.push("","The wallet locks on exit. Use arket-cli tui to keep working.");
  }
  if(check){
    const label=check.op==="history"?"Incoming Ark funds":check.op==="payment"?"Check payment":"Check status";
    lines.push("",...readCommand(label,check,walletFlag));
  }
  if(refresh&&refresh.op!==op&&!page)lines.push("",...readCommand("Refresh",refresh,walletFlag));
  return lines.join("\n").trimEnd();
}
