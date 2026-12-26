import {shellCommands} from "./commands.ts";

type Args=Record<string,string>;
type Result=Record<string,unknown>;
export type Read={op:string;args:Args};
const reads=new Map(shellCommands.filter(c=>!c.effect&&!c.local).map(c=>[c.name,c]));
export const readable=(op:string)=>reads.has(op);

// Only carry fields accepted by the destination read. In particular, a
// conversation returned by a reply must never retain the submitted text.
function read(op:string,source:Result):Read|undefined{
  const command=reads.get(op);
  if(!command)return;
  const args:Args={};
  for(const key of Object.keys(command.params)){
    const value=source[key];
    if(typeof value==="string"&&value.trim())args[key]=value;
  }
  if(command.required.every(key=>Object.hasOwn(args,key)))return {op,args};
}

function status(op:string,result:Result,mode:"session"|"shell"){
  switch(op){
    case "send":return read("payment",result);
    case "lightning.pay":return read("lightning.status",result);
    // Only the issuing wallet session can track its current LNURL invoice.
    case "lightning.receive":return mode==="session"?read("lightning.status",result):read("history",{});
    case "lightning.lnurl":return read("history",{});
    case "bitcoin.withdraw":return read("bitcoin.status",result);
    // A boarding batch ID is not a withdrawal receipt.
    case "bitcoin.convert":
    case "bitcoin.receive":
    case "bitcoin.pause":return read("bitcoin.status",{});
  }
}

export function resultReads(op:string,args:Args,result:Result,mode:"session"|"shell"="session"){
  // Some actions return an updated room or conversation. Refresh those
  // in place. A payment receipt instead links to a separate status read.
  const conversation=op==="trade.chat"||op==="trade.case"||op==="trade.reply";
  let refresh:Read|undefined;
  if(op==="trade.wait")refresh=read("trade.show",args);
  else if(conversation){
    const id=args.id??result.id;
    refresh=op==="trade.reply"?read("trade.case",{id}):read(op,{id,after:args.after});
  }else if(!readable(op)&&/^(trade|offer)\./.test(op)&&typeof result.state==="string"&&Array.isArray(result.actions)){
    refresh=read("trade.show",{id:result.id});
  }else refresh=read(op,args);

  let page:Read|undefined;
  if(refresh){
    const {op,args}=refresh;
    const key=op==="history"?"before":"after";
    const cursor=conversation?result.cursor:
      ["history","book","trades"].includes(op)?result.next:undefined;
    if(typeof cursor==="string"&&cursor.trim()&&cursor!==args[key])
      page={op,args:{...args,[key]:cursor}};
  }
  return {refresh,page,check:status(op,result,mode)};
}
