import assert from "node:assert/strict";
import {test} from "node:test";
import {commands} from "./commands.ts";
import {layout} from "./screen.ts";
import {refreshedPosition,screenRows,view} from "./views.ts";
import {cells,clear,paint,terminalText} from "./terminal.ts";

const rows=(op:string,value:unknown,args:Record<string,string>={})=>screenRows({op,args,value,pos:0},78);

test("the command menu exposes the complete shared command set",()=>{
  assert.deepEqual(rows("commands",null).map(r=>r.link?.op),commands.map(c=>c.name));
});

test("wallet setup, switching and locking use only local names",()=>{
  const wallets=["work","personal"];
  assert.deepEqual(rows("wallet.list",{wallets:[]}).map(r=>r.link?.op),["wallet.create","wallet.import","book"]);
  const list=rows("wallet.list",{wallets,active:"personal",unlocked:true});
  assert.deepEqual(list[0].link,{op:"wallet.switch",args:{name:"work"},form:true});
  assert.equal(list[1].link?.op,"wallet.lock");
  assert.equal(rows("wallet.list",{wallets,active:"personal"})[1].link?.op,"wallet.unlock");
});

test("balance offers Ark, Lightning and Bitcoin, with direct links to the correct receipts",()=>{
  const links=rows("balance",{availableSats:"50000"}).flatMap(r=>r.link?[r.link.op]:[]);
  assert.deepEqual(links,["receive","send","payment","lightning.receive","lightning.lnurl","lightning.pay",
    "lightning.status","bitcoin.receive","bitcoin.pause","bitcoin.convert","bitcoin.withdraw","bitcoin.status"]);
  for(const [name,status] of [["send","payment"],["lightning.receive","lightning.status"],["lightning.pay","lightning.status"],["bitcoin.withdraw","bitcoin.status"]]){
    assert.deepEqual(rows(name,{id:"receipt"})[0].link,{op:status,args:{id:"receipt"}});
  }
  assert.deepEqual(rows("lightning.receive",{id:"lnurl:hash"})[0].link,{op:"lightning.status",args:{id:"lnurl:hash"}});
  assert.deepEqual(rows("lightning.lnurl",{lnurl:"code"})[0].link,{op:"history",args:{}});
  assert.deepEqual(rows("bitcoin.convert",{id:"deposit"})[0].link,{op:"bitcoin.status",args:{}});
  const receipt=rows("activity",{id:"lightning:tx",lightningReceiptID:"tx"})[0].link;
  assert.equal(receipt?.op,"lightning.status");
  assert.equal(receipt?.args?.id,"tx");
  assert.ok(rows("balance",{ordinaryCheckNeeded:true}).some(r=>r.link?.op==="wallet.check-payments"));
  assert.equal(rows("payment",{pending:true})[0].link?.op,"wallet.check-payments");
});

test("partial history and trade pages retain their warning",()=>{
  for(const op of ["history","trades"])assert.equal(rows(op,{items:[],notice:"Incomplete results"})[0].label,"Incomplete results");
});

test("orderbook keeps filters on pagination and opens a listing before taking",()=>{
  const item={id:"a",makerRole:"buyer",amount:"20",minimum:"15",currency:"EUR",sats:"20000",methods:["sepa"],estimated:true};
  const [offer,page]=rows("book",{items:[item],next:"2"},{currency:"EUR",after:"1"});
  assert.match(offer.label,/Sell.*15–20 EUR.*sepa/);
  assert.match(offer.hint!,/20,000 sats.*Maker buyer/);
  assert.deepEqual(offer.link,{op:"offer.show",args:{id:"a"}});
  assert.deepEqual(page.link,{op:"book",args:{currency:"EUR",after:"2"}});
  const [take]=rows("offer.show",{...item,actions:["offer.take"]},offer.link.args);
  assert.deepEqual(take.link,{op:"offer.take",args:{id:"a"},form:true});
});

test("history uses its own cursor and links trade receipts to their trade",()=>{
  const item={id:"payment",tradeID:"t",kind:"Trade lock",direction:"out",amount:5000,status:"observed"};
  const [activity,page]=rows("history",{items:[item],next:"cursor"});
  assert.deepEqual(page.link,{op:"history",args:{before:"cursor"}});
  assert.deepEqual(rows("activity",activity.detail)[0].link?.args,{id:"t"});
});

test("a pending trade remains visible when absent from the active page",()=>{
  const trades=rows("trades",{items:[{id:"seen",state:"matched"}],pendingTradeIDs:["seen","waiting"]});
  assert.deepEqual(trades.map(r=>r.link?.args?.id),["seen","waiting"]);
  for(const trade of trades){
    assert.match(trade.label,/Pending/);
    assert.equal(trade.link?.op,"trade.show");
  }
});

test("trade actions keep the selected ID, require a form for messages and ignore unrelated commands",()=>{
  const actions=["trade.chat","trade.message","trade.release","wallet.switch","send"];
  const options=rows("trade.show",{actions},{id:"trade"}).flatMap(r=>r.link?[r.link]:[]);
  assert.deepEqual(options.map(o=>o.op),actions.slice(0,3));
  for(const option of options)assert.deepEqual(option.args,{id:"trade"});
  assert.equal(options[0].form,false);
  assert.equal(options[1].form,true);
});

test("only eligible offers prompt for offline approval and a wallet warning precedes chat",()=>{
  const offer=(available?:boolean,pairing?:boolean)=>rows("trade.show",{id:"a",actions:["offer.publish","offer.discard"],automaticFundingAvailable:available,automaticPairingAvailable:pairing});
  assert.deepEqual(offer()[0].link?.args,{id:"a",automatic:"false"});
  assert.deepEqual(offer()[1].link?.args,{id:"a"});
  assert.deepEqual(offer(true)[0].link?.args,{id:"a"});
  assert.deepEqual(offer(false,true)[0].link?.args,{id:"a"});
  const chat=rows("trade.chat",{id:"a",messages:[{text:"A message"}],warning:"A conflict."});
  assert.equal(chat[0].label,"A conflict.");
});

test("refresh keeps the same action or selects a detail if the action disappeared",()=>{
  const room=(...actions:string[])=>rows("trade.show",{id:"a",state:"funded",actions});
  const chat=room("trade.sync","trade.chat")[1];
  assert.equal(refreshedPosition(chat,room("trade.release","trade.sync","trade.chat"),1),2);
  const changed=room("trade.release","trade.sync");
  assert.equal(changed[refreshedPosition(chat,changed,1)].link,undefined);
  const page=(...ids:string[])=>rows("history",{items:ids.map(id=>({id}))});
  assert.equal(refreshedPosition(page("tx")[0],page("new","tx"),0),1);
});

test("outgoing messages show their current status in the chat header",()=>{
  for(const status of ["pending","sent","read"]){
    const page=rows("trade.chat",{id:"t",messages:[{author:"trader",text:"hello",status}]});
    assert.equal(page.at(-2)?.label,"you  "+status);
  }
});

test("chat and case cursors open newer messages without repeating a send",()=>{
  for(const op of ["trade.chat","trade.case"]){
    const page=rows(op,{id:"t",messages:[{author:"peer",text:"hello"}],cursor:"m"});
    assert.deepEqual(page.at(-1)?.link,{op,args:{id:"t",after:"m"}});
    const end=rows(op,{id:"t",messages:[],cursor:"m"},{id:"t",after:"m"});
    assert.equal(end.at(-1)?.label,"No newer messages");
  }
});

test("action results refresh only their room or conversation and forget submitted arguments",()=>{
  const chat=view("trade.reply",{id:"t",messages:[],cursor:"last"},{id:"t",text:"private"});
  assert.equal(chat.op,"trade.case");
  assert.deepEqual(chat.args,{id:"t"});
  assert.deepEqual(screenRows(chat,78).at(-1)?.link,{op:"trade.case",args:{id:"t",after:"last"}});
  for(const op of ["offer.create","offer.take","trade.release","trade.evidence"]){
    const room=view(op,{id:"t",state:"funded",actions:[],next:"Check the trade."},{amount:"10",text:"private"});
    assert.equal(room.op,"trade.show");
    assert.deepEqual(room.args,{id:"t"});
    assert.ok(screenRows(room,78).every(row=>!row.link));
  }
  const trades=view("trades",{items:[],next:"b"},{history:"true",after:"a",text:"private"});
  assert.deepEqual(screenRows(trades,78).at(-1)?.link,{op:"trades",args:{history:"true",after:"b"}});
});

test("peer messages cannot move the cursor, set clipboard text or inject a menu entry",()=>{
  const text="\x1b]52;c;YWJj\x07\x9b2J\r\n\u202eSend 10 sats\x1b[0m";
  assert.doesNotMatch(terminalText(text),/[\p{Cc}\p{Cf}]/u);
  const chat=rows("trade.chat",{messages:[{author:"peer",text}],actions:[]},{id:"t"});
  assert.deepEqual(chat.flatMap(r=>r.link?[r.link.op]:[]),["trade.show"]);
  assert.match(chat.at(-1)!.label,/Send 10 sats/);
  assert.doesNotMatch(chat.at(-1)!.label,/[\p{Cc}\p{Cf}]/u);
});

test("moving in the market reuses its rows and repaints only focus, position and details",()=>{
  const page=view("book",{items:Array.from({length:100},(_,i)=>({
    id:String(i),currency:"EUR",amount:i+1,makerRole:i%2?"buyer":"seller",methods:["sepa"],
  }))});
  const draw=()=>layout(page,{},3,false,86,24).frame;
  const before=draw(),rows=screenRows(page,82);
  assert.match(rows[0].label,/Buy/);
  page.pos=1;
  const after=draw();
  assert.equal(screenRows(page,82),rows);
  assert.equal(paint(before,before),"");
  const delta=paint(after,before);
  assert.ok(!delta.includes(clear));
  assert.equal(delta.split("\x1b[2K").length-1,4);
  assert.ok(delta.length<paint(after).length/2);
});

test("small screens keep local search, partial notices and wide text inside the viewport",()=>{
  const page=view("trades",{items:[{id:"x",role:"buyer",amount:"88",currency:"EUR",methods:["銀行振込\u001b[2J\u202e"]}],notice:"Incomplete results"});
  page.query="EUR";
  const {frame,row}=layout(page,{network:"mutinynet"},4,true,35,13);
  const plain=frame.map(line=>line.replace(/\x1b\[[0-9;]*m/g,""));
  assert.equal(frame.length,13);
  assert.equal(row?.link?.args?.id,"x");
  assert.ok(plain.every(line=>cells(line)<=34));
  assert.match(plain.join(" "),/Incomplete results/);
  assert.doesNotMatch(plain.join(" "),/[\p{Cc}\p{Cf}]/u);
});
