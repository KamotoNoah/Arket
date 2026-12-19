import assert from "node:assert/strict";
import process from "node:process";
import {PassThrough} from "node:stream";
import {test,type TestContext} from "node:test";
import {setImmediate} from "node:timers/promises";
import {cursor} from "./terminal.ts";
import {tui} from "./tui.ts";

const wallet={wallets:["test"],active:"test",unlocked:true};
const offers={items:[
  {id:"first",currency:"USD",amount:"10",makerRole:"buyer",methods:["cash"]},
  {id:"second",currency:"EUR",amount:"20",makerRole:"seller",methods:["sepa"]},
]};
function pendingPage(){
  let finish!:(value:typeof offers)=>void;
  const page=new Promise<typeof offers>(resolve=>{finish=resolve;});
  return {page,finish};
}

// Exercise the real input decoder, event loop and redraws. A single write
// delivers a burst of keys before the loop has a chance to handle the first.
async function terminal(t:TestContext,profile:object={wallets:[]},handlers:Record<string,()=>unknown>={}){
  const input=Object.assign(new PassThrough(),{
    isTTY:true,isRaw:false,setRawMode(raw:boolean){this.isRaw=raw;return this;},
  });
  const output=Object.assign(new PassThrough(),{isTTY:true,columns:90,rows:24});
  let transcript="";
  output.on("data",chunk=>{transcript+=chunk;});
  input.pause();
  t.mock.getter(process,"stdin",()=>input as unknown as typeof process.stdin);
  t.mock.getter(process,"stdout",()=>output as unknown as typeof process.stdout);
  const exits=process.listenerCount("exit");
  const calls:{op:string;args:Record<string,string>}[]=[];
  const replies:Record<string,()=>unknown>={"wallet.list":()=>profile,book:()=>offers,history:()=>({items:[]}),...handlers};
  const done=tui(async(op,args)=>{
    if(op!=="wallet.list")calls.push({op,args});
    return replies[op]?.()??{};
  });
  const keys=async(text:string)=>{input.write(text);await setImmediate();};
  t.after(async()=>{
    // The first interrupt may cancel an open form and return to navigation.
    if(input.isRaw)await keys("\x03");
    if(input.isRaw)await keys("\x03");
    await done;
    assert.equal(input.isRaw,false);
    assert.ok(input.isPaused());
    assert.equal(input.listenerCount("keypress"),0);
    assert.equal(output.listenerCount("resize"),0);
    assert.equal(process.listenerCount("exit"),exits);
    assert.ok(transcript.endsWith(cursor+"\x1b[?1049l"));
    input.destroy();output.destroy();
  });
  await setImmediate();
  assert.ok(input.isRaw);
  return {keys,calls,output,transcript:()=>transcript};
}

test("a burst of command search keys prefers the named command and drops extra Enter before a prompt",async t=>{
  const term=await terminal(t,wallet);
  // 'wallet switch' mentions lock and 'wallet unlock' contains it too.
  await term.keys("?wallet lock\r\r");
  assert.deepEqual(term.calls,[{op:"wallet.lock",args:{}}]);
});

test("Tab crosses both setup screens to reach the public market without a wallet",async t=>{
  const term=await terminal(t);
  await term.keys("\t\t");
  assert.deepEqual(term.calls,[]);
  await term.keys("\t");
  assert.deepEqual(term.calls,[{op:"book",args:{}}]);
  await term.keys("\x1b[B\x1b[Ajk\t\x1b[Z");
  term.output.columns=64;term.output.emit("resize");
  await setImmediate();
  assert.deepEqual(term.calls,[{op:"book",args:{}}]);
});

test("a slow market read leaves navigation responsive and cannot repaint a different page",async t=>{
  const slow=pendingPage();
  const term=await terminal(t,wallet,{book:()=>slow.page});
  await term.keys("4rr");
  await term.keys("?wallet status\r");
  const before=term.transcript(),ops=term.calls.map(call=>call.op);
  slow.finish(offers);
  await setImmediate();
  assert.deepEqual(ops,["book","wallet.status"]);
  assert.equal(term.transcript(),before);
});

test("a refresh follows the offer selected during the read even when its row moves",async t=>{
  const slow=pendingPage();
  let reading=false;
  const term=await terminal(t,{},{book:()=>reading?slow.page:offers});
  await term.keys("4");
  reading=true;
  await term.keys("r\x1b[B");
  slow.finish({items:[...offers.items].reverse()});
  await setImmediate();
  await term.keys("\r");
  assert.deepEqual(term.calls,[
    {op:"book",args:{}},{op:"book",args:{}},{op:"offer.show",args:{id:"second"}},
  ]);
});

test("Enter opens a locally filtered match directly without another market request",async t=>{
  const term=await terminal(t);
  await term.keys("4");
  await term.keys("/EUR sepa\r");
  assert.deepEqual(term.calls,[{op:"book",args:{}},{op:"offer.show",args:{id:"second"}}]);
});

test("pasted keys never navigate and cancelling a filter returns input to the market",async t=>{
  const term=await terminal(t);
  await term.keys("\x1b[200~4\r\x1b[201~");
  assert.deepEqual(term.calls,[]);
  await term.keys("4f");
  await term.keys("USD\x03");
  await term.keys("\x1b[B\r");
  assert.deepEqual(term.calls,[{op:"book",args:{}},{op:"offer.show",args:{id:"second"}}]);
});

test("unlocked tabs reuse recent results, refresh on demand and forget them on lock",async t=>{
  const term=await terminal(t,wallet);
  await term.keys("2");
  await term.keys("323");
  assert.deepEqual(term.calls.map(c=>c.op),["balance","history"]);
  await term.keys("r");
  await term.keys("\x0c");
  await term.keys("3");
  assert.deepEqual(term.calls.map(c=>c.op),["balance","history","history","wallet.lock","history"]);
});

test("Enter follows empty trade pages until the first available trade",async t=>{
  const pages=[{items:[],next:"a"},{items:[],next:"b"},{items:[{id:"active"}]}];
  const term=await terminal(t,wallet,{trades:()=>pages.shift()});
  for(const key of ["5","\r","\r","\r"])await term.keys(key);
  assert.deepEqual(term.calls,[
    {op:"trades",args:{}},{op:"trades",args:{after:"a"}},{op:"trades",args:{after:"b"}},
    {op:"trade.show",args:{id:"active"}},
  ]);
});

test("a late reply from an unlocked wallet cannot repaint after locking",async t=>{
  const slow=pendingPage();
  const term=await terminal(t,wallet,{history:()=>slow.page});
  await term.keys("3");
  await term.keys("\x0c");
  const before=term.transcript();
  assert.deepEqual(term.calls.map(c=>c.op),["history","wallet.lock"]);
  slow.finish(offers);
  await setImmediate();
  assert.equal(term.transcript(),before);
});

for(const outcome of ["locked","switched","unavailable"]){
  test("the TUI acknowledges an action but hides its receipt if the wallet is "+outcome,async t=>{
    let reads=0;
    const term=await terminal(t,wallet,{
      "wallet.list":()=>{
        if(++reads!==2)return wallet;
        if(outcome==="unavailable")throw Error("Refresh failed.");
        return outcome==="locked"?{...wallet,unlocked:false}:{...wallet,active:"other"};
      },
      "wallet.renew":()=>({id:"sensitive-receipt"}),
    });
    term.output.columns=150;
    await term.keys("?wallet renew\r");
    assert.equal(reads,2);
    const output=term.transcript();
    assert.match(output,/Command finished/);
    assert.match(output,outcome==="locked"?/wallet locked/:outcome==="switched"?/wallet changed/:/Press 1 to reload/);
    assert.match(output,/Check Activity or Trades before repeating/);
    assert.doesNotMatch(output,/sensitive-receipt/);
    await term.keys("r\r1");
    assert.equal(reads,3);
    assert.deepEqual(term.calls.map(c=>c.op),["wallet.renew"]);
  });
}
