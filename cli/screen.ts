import {accent,bold,brand,cells,clip,dim,negative,normal,positive,selected,terminalText,wrap} from "./terminal.ts";
import {fiat,sats,tradeSide} from "./human.ts";
import {readable} from "./read-links.ts";
import {data,type Data,type View,names,screenRows,tabs} from "./views.ts";

const titles:Record<string,string>={
  setup:"Choose a wallet to continue",commands:"Find a command",activity:"Activity details",
  "trade.show":"Trade details","offer.show":"Offer details","trade.chat":"Trade messages",
  "trade.case":"Dispute messages","market.policy":"Offer limits and methods",
};
const shortNames=["Wallets","Bal","Activity","Market","Trades"];
function sides(left:string,right:string,width:number){
  if(!right||cells(right)+8>width)return clip(left,width);
  const start=clip(left,width-cells(right)-2);
  return start+" ".repeat(width-cells(start)-cells(right))+right;
}
function tabsLine(section:number,width:number){
  const labels=width>=60?names:shortNames;
  const parts=labels.map((label,i)=>(i+1)+" "+label);
  const separator=width>=60?"   ":" ";
  if(parts.join(separator).length>width)
    return accent+bold+clip((section+1)+" "+names[section]+"    Tab Switch   ? Find",width)+normal;
  return parts.map((part,i)=>(section===i?accent+bold:dim)+part+normal).join(separator);
}
function subtitle(v:View,profile:Data,width:number){
  if((v.op==="trade.show"||v.op==="offer.show")&&v.value){
    const item=data(v.value);
    return tradeSide(item)+"  "+fiat(item)+"  ·  "+(item.estimated?"≈ ":"")+sats(item.sats);
  }
  if(v.op==="wallet.list"&&!profile.active&&width>=47)return "Create a wallet, restore one or browse offers.";
  if(v.op==="book"||v.op==="trades"){
    const {currency,role,method,history,after}=v.args;
    const filters=[currency?.toUpperCase(),role&&"Maker "+role,method,history==="true"&&"Past trades",after&&"Later page"]
      .filter(Boolean).join("  ·  ");
    if(filters)return filters;
    if(v.op==="trades")return "Active trades and offers";
    return width>=63?"   You                   Amount  Premium  Payment method":"";
  }
  return "";
}

export function layout(v:View,profile:Data,section:number,searching:boolean,columns:number,lines:number){
  const width=Math.max(1,columns-1);
  const rows=screenRows(v,Math.max(1,width-3));
  const narrow=width<47;
  const title=names[tabs.indexOf(v.op)]??titles[v.op]??v.op.replaceAll("."," ");
  const wallet=profile.active?terminalText(profile.active)+(profile.unlocked?"  ·  Unlocked":"  ·  Locked"):"No wallet selected";
  const mast=sides("Arket   "+terminalText(profile.network),wallet,width);
  const head=[
    brand+bold+mast.slice(0,5)+normal+dim+mast.slice(5)+normal,
    tabsLine(section,width),
  ];
  if(lines>=14)head.push("");
  const pos=Math.min(Math.max(-1,v.pos),rows.length-1);
  const count=v.loading?(v.value===undefined?"Loading…":"Updating…"):rows.length?(pos+1)+" / "+rows.length:"";
  head.push(bold+sides(title,count,width)+normal);
  const filter=searching||!!v.query;
  if(filter)head.push(accent+clip((v.op==="commands"?"Find":"Search page")+"  "+(v.query||"")+(searching?"▏":""),width)+normal);
  else if(lines>=10){
    const note=subtitle(v,profile,width);
    if(note)head.push(dim+clip(note,width)+normal);
  }
  const warning=v.error||(v.query&&data(v.value).notice);
  if(warning)head.push(...wrap(warning,width).slice(0,Math.max(1,Math.min(4,lines-8))).map(s=>negative+clip(s,width)+normal));

  const row=rows[pos];
  const market=v.op==="book"||v.op==="trades";
  const details=market&&lines>=12;
  const height=Math.max(1,lines-head.length-(details?3:2));
  const start=Math.max(0,Math.min(pos-Math.floor(height/2),rows.length-height));
  const body=rows.slice(start,start+height).map((item,i)=>{
    const active=i+start===pos;
    const label=clip(item.label,width-3);
    const tone=item.direction==="in"?positive:item.direction==="out"?negative:"";
    const line=tone?tone+label.slice(0,5)+normal+(active?selected:"")+label.slice(5):label;
    return active?selected+" › "+line+" ".repeat(Math.max(0,width-3-cells(label)))+normal:"   "+line;
  });
  if(!body.length&&!v.error){
    const message=v.loading?"Loading "+title.toLowerCase()+"…":v.op==="commands"?"No matching command. Try a shorter search.":"No matches on this page.";
    body.push(dim+clip("  "+message,width)+normal);
  }
  while(body.length<height)body.push("");
  const hint=v.error?"r Retry   Esc Back":searching?"↑↓ Select   Enter Open   Esc Cancel":
    market?narrow?"f Filter  n New  r Refresh  / Find":"f Filter   n New offer   r Refresh   / Search page":
    v.op==="wallet.list"||v.op==="setup"?row?.hint??"Enter Select   4 Browse offers":
    v.op==="history"?"Enter Details   / Search page   r Refresh":
    row?.hint??(readable(v.op)?"r Refresh":"");
  const foot=searching?"Ctrl+U Clear   PgUp / PgDn Page":narrow?"↵ Open  Esc Back  ? Find  q Quit":
    width<65?"↑↓ Move  Enter Open  Tab Switch  Esc Back  ? Find  q Quit":
    "↑↓ Move   Enter Open   Tab Switch   Esc Back   ? Commands   q Quit";
  const frame=[...head,...body];
  if(details)frame.push(dim+clip(row?.hint,width)+normal);
  frame.push(accent+clip(hint,width)+normal,dim+clip(foot,width)+normal);
  return {frame:frame.slice(0,lines),row,height,pos,length:rows.length};
}
