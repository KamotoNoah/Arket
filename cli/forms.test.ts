import assert from "node:assert/strict";
import process from "node:process";
import {PassThrough} from "node:stream";
import {test,type TestContext} from "node:test";
import {parameters} from "./forms.ts";
import {cells,clear,cursor} from "./terminal.ts";

// Send actual terminal key sequences through readline. No wallet, command
// execution, credentials or approval prompts are part of this fixture.
function terminal(t:TestContext){
  const input=Object.assign(new PassThrough(),{
    isTTY:true,isRaw:false,setRawMode(raw:boolean){this.isRaw=raw;return this;},
  });
  const output=Object.assign(new PassThrough(),{isTTY:true,columns:80,rows:24});
  let transcript="";
  output.on("data",chunk=>{transcript+=chunk;});
  input.pause();
  t.after(()=>{input.destroy();output.destroy();});
  t.mock.getter(process,"stdin",()=>input as unknown as typeof process.stdin);
  t.mock.getter(process,"stdout",()=>output as unknown as typeof process.stdout);
  const write=(text:string)=>{input.write(text);};
  const frame=()=>{
    const rows:string[]=[];
    const written=transcript.split(clear).at(-1)!.replace(/\x1b\[[0-9;]*m/g,"");
    for(const [,n,line] of written.matchAll(/\x1b\[(\d+);1H\x1b\[2K(.*?)(?=\x1b\[\d+;1H|$)/gs))rows[Number(n)-1]=line;
    return rows.join("\n");
  };
  const clean=()=>{
    assert.equal(input.isRaw,false);
    assert.ok(input.isPaused());
    assert.equal(input.listenerCount("keypress"),0);
    assert.equal(output.listenerCount("resize"),0);
    assert.ok(transcript.endsWith(cursor+clear));
  };
  return {input,output,write,frame,clean};
}

test("a locked context skips its form, strips private keys and never prompts for a cursor",async()=>{
  assert.deepEqual(await parameters("trade.chat",{id:"trade"},{after:"old"}),{id:"trade"});
  assert.deepEqual(await parameters("history",{},{before:"previous-page"}),{});
  assert.deepEqual(await parameters("wallet.unlock",{password:"private"}),{});
  assert.deepEqual(await parameters("trade.release",{id:"trade",approval:"no",confirm:"true"}),{id:"trade"});
  await assert.rejects(parameters("missing",{}),/Unknown command/);
});

test("a draft needs a deliberate role and Enter skips all optional terms at once",async t=>{
  const term=terminal(t),answer=parameters("offer.create",{});
  assert.match(term.frame(),/Buyer.*Seller/);
  term.write("\r");
  await Promise.resolve();
  assert.match(term.frame(),/Required field/);
  term.write("s\rEUR\r125.50\rsepa\r");
  assert.deepEqual(await answer,{role:"seller",currency:"EUR",amount:"125.50",method:"sepa"});
  term.clean();
});

test("publication starts automatic and manual mode applies to just one review",async t=>{
  const term=terminal(t),id="draft";
  const manual=parameters("offer.publish",{id});
  assert.match(term.frame(),/\[Automatic\].*Manual/);
  term.write("\x1b[C\r");
  assert.deepEqual(await manual,{id,automatic:"false"});
  const automatic=parameters("offer.publish",{id});
  term.write("\r");
  assert.deepEqual(await automatic,{id});
  term.clean();
});

test("offline Bitcoin receiving applies only to the selected request",async t=>{
  const term=terminal(t);
  const offline=parameters("bitcoin.receive",{});
  assert.match(term.frame(),/\[Regular\].*Offline/);
  term.write("\x1b[C\r");
  assert.deepEqual(await offline,{offline:"true"});
  const regular=parameters("bitcoin.receive",{});
  term.write("\r");
  assert.deepEqual(await regular,{});
  term.clean();
});

test("Tab can add optional terms and arrows can correct the required ones",async t=>{
  const term=terminal(t),answer=parameters("offer.create",{});
  term.write("\x1b[C\rEUR\r120\rsepa\t30\t0\x1b[Z\x1b[A\x1b[A\x7f5\r");
  assert.deepEqual(await answer,{role:"buyer",currency:"EUR",amount:"125",method:"sepa",minimum:"30",premium:"0"});
  term.clean();
});

test("filter edits keep other selections and always restart at the first page",async t=>{
  const term=terminal(t);
  const initial={after:"opaque",currency:"EUR",method:"sepa",role:"buyer"};
  const answer=parameters("book",{},initial);
  assert.match(term.frame(),/EUR/);
  assert.doesNotMatch(term.frame(),/opaque|cursor/i);
  term.write("USD\t\x1b[C\r");
  assert.deepEqual(await answer,{currency:"USD",method:"sepa",role:"seller"});
  assert.equal(initial.currency,"EUR");
  const reset=parameters("book",{},initial);
  term.write("\x12\r");
  assert.deepEqual(await reset,{});
  const past=parameters("trades",{},{after:"stale"});
  term.write("p\r");
  assert.deepEqual(await past,{history:"true"});
  term.clean();
});

test("revisiting an address allows in-place editing and clearing a field",async t=>{
  const term=terminal(t),answer=parameters("send",{});
  term.write("aβcd\r42\x1b[A\x01\x1b[C\x1b[3~b\x05e\x1b[B\x151500\r");
  assert.deepEqual(await answer,{address:"abcde",amount:"1500"});
  term.clean();
});

test("a message keeps the selected trade and a bracketed paste cannot submit or change fields",async t=>{
  const term=terminal(t),answer=parameters("trade.message",{id:"selected"},{id:"unexpected-id",password:"hidden"});
  assert.match(term.frame(),/selected/);
  assert.doesNotMatch(term.frame(),/unexpected-id|hidden/);
  term.write("\x1b[200~line one\r\nline two\n\x1b[201~");
  await Promise.resolve();
  assert.match(term.frame(),/line one line two/);
  term.write(".\r\r");
  assert.deepEqual(await answer,{id:"selected",text:"line one line two."});
  term.clean();
});

test("chat disclosure stays off unless explicitly selected",async t=>{
  const term=terminal(t),first=parameters("trade.evidence",{id:"id"});
  term.write("statement\r");
  assert.deepEqual(await first,{id:"id",text:"statement"});
  const second=parameters("trade.evidence",{id:"id"});
  term.write("statement\t \r");
  assert.deepEqual(await second,{id:"id",text:"statement",disclosure:"all"});
  term.clean();
});

test("a paste with a hidden control leaves the original input intact",async t=>{
  const term=terminal(t),answer=parameters("send",{},{address:"recipient"});
  term.write("\x1b[200~spoof\u202eaddress\x1b[201~");
  await Promise.resolve();
  assert.match(term.frame(),/hidden control/);
  assert.doesNotMatch(term.frame(),/spoof|\u202e/);
  term.write("\r100\r");
  assert.deepEqual(await answer,{address:"recipient",amount:"100"});
  term.clean();
});

test("resizing keeps the selected field and instructions in view without terminal control injection",async t=>{
  const term=terminal(t);
  const answer=parameters("offer.create",{},{currency:"\x1b[2J\u202eEUR"});
  assert.doesNotMatch(term.frame(),/\x1b|\u202e/);
  term.write("\x1b[A"+"長".repeat(100));
  term.output.columns=33;term.output.rows=6;term.output.emit("resize");
  await Promise.resolve();
  const frame=term.frame();
  assert.match(frame,/Public terms/);assert.match(frame,/Esc Cancel/);
  assert.ok(frame.split("\n").length<=6);
  for(const line of frame.split("\n"))assert.ok(cells(line)<33);
  term.write("\x03");
  assert.equal(await answer,undefined);
  term.clean();
});

for(const reason of ["escape","closed","idle"])
test(`a form discards edits and restores the terminal on ${reason}`,async t=>{
  if(reason==="idle")t.mock.timers.enable({apis:["setTimeout"]});
  const term=terminal(t),answer=parameters("wallet.create",{});
  term.write("unfinished");
  if(reason==="escape")term.write("\x1b");
  else if(reason==="closed")term.input.end();
  else t.mock.timers.tick(30*60_000);
  assert.equal(await answer,undefined);
  term.clean();
});
