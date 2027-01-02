import process from "node:process";
import {emitKeypressEvents,type Key} from "node:readline";
import {commands} from "./commands.ts";
import {bold,cells,clear,clip,cursor,dim,accent,paint,normal,terminalText,wrap} from "./terminal.ts";

type Args=Record<string,string>;
type Choice={label:string;value:string};
type Field={
  name:string;label:string;hint:string;required:boolean;choices?:Choice[];
  text:string[];at:number;replace:boolean;
};
const idleMs=30*60_000;
const labels:Args={
  name:"Wallet name",address:"Address",offline:"Address",invoice:"Invoice or address",currency:"Currency",
  minimum:"Minimum",premium:"Premium %",duration:"Listing seconds",funding:"Funding seconds",
  description:"Public terms",history:"Show trades",disclosure:"Share chat",automatic:"On match",instructions:"Payment note",
};

function fieldLabel(op:string,name:string){
  if(name==="role")return op==="book"?"Maker role":"Your role";
  if(name==="amount")return op==="offer.create"?"Maximum fiat":op==="offer.take"?"Fiat amount":"Amount in sats";
  if(name==="method")return op==="offer.create"?"Payment methods":"Payment method";
  if(name==="text")return op==="trade.evidence"?"Statement":"Message";
  if(name==="id"&&op==="bitcoin.status")return "Withdrawal ID";
  if(name==="id")return op.startsWith("trade.")?"Trade ID":op.startsWith("offer.")?"Offer ID":"Payment ID";
  return labels[name]??name;
}
function choices(name:string,required:boolean):Choice[]|undefined{
  if(name==="role")return [
    ...required?[]:[{label:"Any",value:""}],
    {label:"Buyer",value:"buyer"},{label:"Seller",value:"seller"},
  ];
  if(name==="history")return [{label:"Active",value:""},{label:"Past",value:"true"}];
  if(name==="automatic")return [{label:"Automatic",value:""},{label:"Manual",value:"false"}];
  if(name==="offline")return [{label:"Regular",value:""},{label:"Offline",value:"true"}];
  if(name==="disclosure")return [{label:"None",value:""},{label:"All",value:"all"}];
}
function field(op:string,name:string,hint:string,required:boolean,initial=""):Field{
  const options=choices(name,required);
  const value=options&&!options.some(choice=>choice.value===initial)?"":terminalText(initial);
  const text=[...value];
  return {name,label:fieldLabel(op,name),hint,required,choices:options,text,at:text.length,replace:!!value};
}
const value=(f:Field)=>f.text.join("").trim();
function set(f:Field,text:string){
  f.text=[...text];f.at=f.text.length;f.replace=false;
}

// Only printable input is inserted. A bracketed paste is a single edit, even
// when a clipboard copied from another application includes a trailing Enter.
function insert(f:Field,text:string){
  if(!text)return;
  if(f.choices){
    const needle=text.trim().toLowerCase();
    const choice=f.choices.find(c=>c.value===needle||c.label.toLowerCase().startsWith(needle));
    if(choice)set(f,choice.value);
    return;
  }
  if(f.replace)set(f,"");
  const chars=[...text];
  if(chars.length===1&&f.at===f.text.length)f.text.push(chars[0]);
  else f.text=f.text.slice(0,f.at).concat(chars,f.text.slice(f.at));
  f.at+=chars.length;
}
function edit(f:Field,text:string|undefined,key:Key){
  const {name,ctrl,meta}=key;
  if(ctrl&&name==="u")return set(f,"");
  if(!ctrl&&!meta&&text&&terminalText(text)===text&&!(f.choices&&name==="space"))return insert(f,text);
  const replace=f.replace;
  f.replace=false;
  if(name==="backspace"||name==="delete"){
    if(f.choices||replace)return set(f,"");
    if(name==="delete")f.text.splice(f.at,1);
    else if(f.at>0)f.text.splice(--f.at,1);
  }else if(f.choices){
    if(name!=="left"&&name!=="right"&&name!=="space")return;
    const options=f.choices,index=options.findIndex(option=>option.value===value(f));
    const next=name==="left"?(index<0?options.length-1:index-1+options.length):index+1;
    set(f,options[next%options.length].value);
  }else if(name==="left")f.at=Math.max(0,f.at-1);
  else if(name==="right")f.at=Math.min(f.text.length,f.at+1);
  else if(name==="home"||ctrl&&name==="a")f.at=0;
  else if(name==="end"||ctrl&&name==="e")f.at=f.text.length;
  else if(ctrl&&name==="k")f.text.splice(f.at);
  else if(ctrl&&name==="w"){
    const removed=f.text.slice(0,f.at).join("").match(/\S*\s*$/u)?.[0]??"";
    const count=[...removed].length;
    f.at-=count;f.text.splice(f.at,count);
  }
}

// Keep the caret in view while editing long addresses and statements. Apply
// styling after measuring untrusted text so escape sequences never get clipped.
function editor(f:Field,width:number){
  if(f.replace)return "\x1b[7m"+clip(f.text.join(""),width)+normal;
  const focus=f.text[f.at]??" ";
  let left=f.at,right=f.at+1,room=width-cells(focus);
  const reserve=Math.floor(room/3);
  while(left&&cells(f.text[left-1])<=room-reserve)room-=cells(f.text[--left]);
  while(right<f.text.length&&cells(f.text[right])<=room)room-=cells(f.text[right++]);
  while(left&&cells(f.text[left-1])<=room)room-=cells(f.text[--left]);
  return f.text.slice(left,f.at).join("")+"\x1b[7m"+clip(focus,width)+normal+f.text.slice(f.at+1,right).join("");
}
function display(f:Field,active:boolean,width:number){
  if(f.choices){
    const chosen=f.choices.find(c=>c.value===value(f));
    const options=f.choices.map(c=>c===chosen?"["+c.label+"]":c.label).join("  ");
    return clip(active&&cells(options)<=width?options:chosen?.label??"Choose",width);
  }
  if(active&&f.text.length)return editor(f,width);
  if(f.text.length)return clip(f.text.join(""),width);
  const caret=active&&width>1?"\x1b[7m "+normal:"";
  return caret+dim+clip(f.required?"Required":"Optional",width-(caret?1:0));
}

export async function parameters(op:string,preset:Args,initial:Args={}):Promise<Args|undefined>{
  const command=commands.find(c=>c.name===op);
  if(!command)throw Error("Unknown command.");
  const locked:Args={},fields:Field[]=[];
  for(const [name,hint] of Object.entries(command.params)){
    if(Object.hasOwn(preset,name))locked[name]=preset[name];
    else if(name!=="before"&&name!=="after")
      fields.push(field(op,name,hint,command.required.includes(name),initial[name]));
  }
  if(!fields.length)return locked;

  const {stdin,stdout}=process;
  if(!stdin.isTTY||!stdout.isTTY)throw Error("The interactive interface requires a terminal.");
  const filter=op==="book"||op==="trades";
  const title=op==="book"?"Filter market":op==="trades"?"Filter trades":op==="offer.create"?"New offer":command.description;
  const submit=filter?"Apply":command.effect?"Review":"Continue";
  const nameWidth=Math.max(...fields.map(f=>f.label.length))+1;
  let index=0,notice="",paste:string|undefined;
  const missing=()=>fields.findIndex(f=>f.required&&!value(f));
  let previous:string[]|undefined,lastWidth=0;
  function draw(){
    const width=Math.max(1,(stdout.columns||80)-1),height=Math.max(1,stdout.rows||24);
    const current=fields[index],compact=width<45;
    const heading=accent+bold+clip(`${index+1}/${fields.length}  ${title}`,width)+normal;
    const context=locked.id?"  ID  "+terminalText(locked.id):"";
    const action="Enter "+(missing()<0?submit:"Next");
    const keys=compact?action+(width>=30?"  ↑↓":"")+"  Esc Cancel":action+"    Tab / ↑↓ Move    Esc Cancel";
    const help=current.choices?"← → Choose or type the first letter":
      current.replace?"Type to replace or use ← → to edit":"← → Edit    Ctrl+U Clear field";
    const footer=[bold+clip(keys,width)+normal];
    if(height>=5)footer.unshift(dim+clip(help+(filter?"    Ctrl+R Reset filters":""),width)+normal);
    if(height>=7){
      const hint=notice||current.hint;
      footer.unshift(...wrap(hint,width).slice(0,height>=10?2:1).map(line=>(notice?accent:"")+clip(line,width)+normal));
    }
    const header=height>=3?[heading]:[];
    if(context&&height>=8)header.push(dim+clip(context,width)+normal);
    if(height>=10)header.push("");
    const available=Math.max(1,height-header.length-footer.length);
    const start=Math.max(0,Math.min(index-Math.floor(available/2),fields.length-available));
    const body=fields.slice(start,start+available).map((f,i)=>{
      const active=i+start===index;
      const label=(active?"> ":"  ")+f.label+(f.required?"*":" ");
      const span=Math.min(nameWidth+4,Math.floor(width/2));
      const prefix=clip(label,Math.max(0,span-1)).padEnd(span);
      return (active?accent+bold:dim)+prefix+normal+(active?bold:"")+display(f,active,width-span)+normal;
    });
    if(available>body.length&&height>=7)body.push("");
    const frame=[...header,...body,...footer].slice(0,height);
    stdout.write(paint(frame,lastWidth===width&&previous?.length===frame.length?previous:undefined));
    previous=frame;lastWidth=width;
  }

  const raw=stdin.isRaw,paused=stdin.isPaused();
  emitKeypressEvents(stdin);
  return new Promise<Args|undefined>((resolve,reject)=>{
    let finished=false,queued=false;
    const timer=setTimeout(cancel,idleMs);
    function finish(args?:Args,error?:unknown){
      if(finished)return;
      finished=true;clearTimeout(timer);
      stdin.off("keypress",key);stdin.off("end",cancel);stdin.off("close",cancel);
      stdout.off("resize",redraw);
      try{stdin.setRawMode(raw);}catch(failure){error??=failure;}
      if(paused)stdin.pause();
      try{stdout.write("\x1b[?2004l"+normal+cursor+clear);}catch(failure){error??=failure;}
      if(error)reject(error);else resolve(args);
    }
    function cancel(){finish();}
    function redraw(){
      if(queued||finished)return;
      queued=true;
      queueMicrotask(()=>{
        queued=false;
        if(!finished)try{draw();}catch(error){finish(undefined,error);}
      });
    }
    function key(text:string|undefined,k:Key){
      timer.refresh();
      if(k.ctrl&&["c","d"].includes(k.name??"")||k.name==="escape")return cancel();
      if(k.name==="paste-start"){paste="";return;}
      const current=fields[index];
      notice="";
      if(paste!==undefined){
        if(k.name!=="paste-end"){paste+=k.sequence??text??"";return;}
        const clean=paste.replace(/\r\n?|\n|\t/g," ").trim();
        paste=undefined;
        if(terminalText(clean)!==clean)notice="Paste contains hidden control characters.";
        else insert(current,clean);
      }else if(k.name==="return"||k.name==="enter"){
        const next=missing();
        if(next<0){
          const args={...locked};
          for(const f of fields)if(value(f))args[f.name]=value(f);
          return finish(args);
        }
        if(next===index)notice="Required field. "+current.hint;
        index=next;
      }else if(k.name==="up"||k.name==="down"||k.name==="tab"){
        const back=k.name==="up"||k.name==="tab"&&k.shift;
        index=(index+(back?-1:1)+fields.length)%fields.length;
      }else if(filter&&k.ctrl&&k.name==="r"){
        for(const f of fields)set(f,"");
        index=0;
      }else edit(current,text,k);
      redraw();
    }
    try{
      stdin.setRawMode(true);
      stdout.write("\x1b[?2004h");
      stdin.once("end",cancel);stdin.once("close",cancel);stdin.on("keypress",key);
      stdout.on("resize",redraw);
      draw();stdin.resume();
    }catch(error){finish(undefined,error);}
  });
}
