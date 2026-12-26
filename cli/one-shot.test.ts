import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test,type TestContext} from "node:test";
import {fileURLToPath} from "node:url";
import {commands,parse,searchCommands,shellCommands} from "./commands.ts";
import {help} from "./help.ts";
import {fields,humanOutput} from "./human.ts";
import {format} from "./prompt.ts";

const executable=fileURLToPath(new URL("../arket-cli",import.meta.url));
function shell(t:TestContext,origin="invalid"){
  const home=mkdtempSync(join(tmpdir(),"arket-one-shot-"));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const env:NodeJS.ProcessEnv={...process.env,ARKET_CLI_HOME:home,ARKET_CLI_ORIGIN:origin};
  delete env.ARKET_WEB_RELEASE;
  return (...args:string[])=>spawnSync(executable,args,{encoding:"utf8",env,input:"",timeout:15_000});
}

test("shell help and group discovery expose runnable one-shot commands without loading a deployment",t=>{
  const cli=shell(t);
  const homePage=cli();
  assert.equal(homePage.status,0,homePage.stderr);
  assert.match(homePage.stdout,/help --search/);
  const lines=homePage.stdout.trimEnd().split("\n");
  assert.ok(lines.length<=22&&lines.every(line=>line.length<80));
  assert.equal(cli("trade").stdout,help(["trade"],false)+"\n");
  assert.equal(cli("send","ADDRESS","15000","--help").stdout,help(["send"],false)+"\n");
  assert.equal(cli("help","--json").stdout,format({commands:shellCommands},true)+"\n");
  const groups=new Set(shellCommands.filter(c=>c.argv.length>1).map(c=>c.argv[0]));
  for(const group of groups){
    const result=cli(group,"--json");
    assert.equal(result.status,0,result.stderr);
    assert.equal(result.stdout,format({commands:shellCommands.filter(c=>c.argv[0]===group)},true)+"\n");
  }
});

test("session controls stay in the interactive catalog and give actionable shell errors",t=>{
  const cli=shell(t,"http://127.0.0.1:1");
  assert.deepEqual(commands.filter(c=>!shellCommands.includes(c)).map(c=>c.name).sort(),["wallet.lock","wallet.unlock"]);
  assert.doesNotMatch(help(["wallet"],false),/wallet (un)?lock/);
  const search=help(["--search","lock"],true);
  assert.doesNotMatch(search,/wallet\.(un)?lock/);
  assert.match(search,/trade\.lock/);
  for(const action of ["lock","unlock"]){
    const result=cli("wallet",action);
    assert.equal(result.status,1);
    assert.equal(result.stdout,"");
    assert.match(result.stderr,action==="lock"?/Ctrl\+L.*active arket-cli tui/:/unlock on demand.*arket-cli tui/);
    for(const args of [["wallet",action],["wallet",action,"--help"],["help","wallet",action]]){
      const json=cli(...args,"--json");
      assert.equal(json.status,1);
      assert.equal(json.stdout,"");
      assert.deepEqual(JSON.parse(json.stderr),{error:result.stderr.trim().replace(/^arket-cli  /,""),code:"INVALID_ARGUMENT"});
    }
  }
});

test("argument errors report a stable JSON code on stderr and never echo credentials",t=>{
  const cli=shell(t);
  const bad=cli("wallet","import","daily","--phrase","never-echo-me","--json");
  assert.equal(bad.status,1);
  assert.equal(bad.stdout,"");
  assert.doesNotMatch(bad.stderr,/never-echo-me/);
  assert.match(JSON.parse(bad.stderr).error,/help wallet import/);
  assert.equal(JSON.parse(bad.stderr).code,"INVALID_ARGUMENT");
  for(const args of [["help","--search"],["wallet","list","--password-fd","2"],["wallet","import","--wallet"],["send","ADDRESS","0"]]){
    const result=cli(...args,"--json");
    assert.equal(result.status,1);
    assert.equal(result.stdout,"");
    assert.equal(JSON.parse(result.stderr).code,"INVALID_ARGUMENT");
  }
  for(const args of [["unknown"],["help","unknown"]]){
    const result=cli(...args,"--json");
    assert.equal(result.status,1);
    assert.equal(result.stdout,"");
    assert.equal(JSON.parse(result.stderr).code,"UNKNOWN_COMMAND");
  }
  const missing=cli("trade","show");
  assert.equal(missing.status,1);
  assert.equal(missing.stdout,"");
  assert.match(missing.stderr,/--id.*help trade show/);
});

test("piped results keep human text separate from the JSON protocol",t=>{
  const cli=shell(t,"http://127.0.0.1:1");
  const list=cli("wallet","list");
  assert.equal(list.status,0,list.stderr);
  assert.match(list.stdout,/No saved wallets[\s\S]*wallet create NAME/);
  assert.equal(list.stderr,"");
  const json=cli("wallet","list","--json");
  assert.equal(json.status,0,json.stderr);
  assert.equal(json.stdout,format({network:"mutinynet",coordinator:"arket-local-v1",wallets:[],unlocked:false},true)+"\n");
});

test("discovery searches across flags and descriptions and all examples parse",()=>{
  assert.deepEqual(searchCommands("  "),commands);
  assert.deepEqual(searchCommands("OFFER --premium").map(c=>c.name),["offer.create"]);
  assert.match(help(["--search","ARBITRATOR","private"],false),/trade reply/);
  assert.match(help(["mcp"],false),/permission to approve actions and spend funds/);
  assert.match(help(["tui"],false),/1 Wallets.*5 Trades/);
  for(const c of shellCommands){
    const page=help(c.argv,false);
    for(const key of Object.keys(c.params))assert.ok(page.includes("--"+key));
    const example=page.match(/Example\n  arket-cli (.+)/)?.[1];
    if(!example){assert.equal(c.required.length,0);continue;}
    if(c.effect)assert.ok(example.endsWith(" --preview"));
    const args=example.replace(/ --preview$/,"").replace(/ --wallet daily$/,"").split(" ");
    assert.equal(parse(args).op,c.name);
  }
});

test("a quiet wait offers a resumable wait and an immediate trade read",()=>{
  const output=humanOutput("trade.wait",{id:"t",changed:false,cursor:"32"},{id:"t",timeout:"1",after:"23"},"daily");
  assert.match(output,/Changed +no/);
  assert.match(output,/trade wait --id t --after 32 --wallet daily/);
  assert.match(output,/trade show --id t --wallet daily/);
  assert.doesNotMatch(output,/--after 23|--timeout|trade sync/);
});

test("human balances, receipts and history show units, warnings and page boundaries",()=>{
  const balance=humanOutput("balance",{availableSats:"10000001",reservedSats:"0",partial:true,notice:"Refresh failed.",
    bitcoin:{pendingSats:"57",conversionEnabled:false}});
  assert.match(balance,/Partial result[\s\S]*Refresh failed[\s\S]*Available +10,000,001 sats/);
  assert.match(balance,/Pending +57 sats/);
  const unknown=humanOutput("payment",{unknown:true,check:"Check history first."});
  assert.match(unknown,/Outcome unknown[\s\S]*Check history first/);
  const invoice="lnbc"+"a".repeat(210);
  assert.ok(humanOutput("lightning.receive",{invoice}).includes(invoice));
  const txid="b".repeat(64);
  const history=humanOutput("history",{items:[{kind:"Ark transfer",direction:"out",amount:500,status:"submitted",id:"1",txid}],
    next:"page-2"},{before:"page-1"},"daily");
  assert.ok(history.includes(txid));
  assert.match(history,/out 500 sats/);
  assert.match(history,/history --before page-2 --wallet daily/);
  assert.doesNotMatch(history,/page-1/);
});

test("one-shot Lightning receipts point to incoming Ark funds after the issuing session closes",()=>{
  for(const [op,result] of [
    ["lightning.receive",{invoice:"invoice",id:"lnurl:hash",lnurl:true}],
    ["lightning.lnurl",{lnurl:"code"}],
  ] as const){
    const output=humanOutput(op,result,{},"daily");
    assert.match(output,/Incoming Ark funds +arket-cli history --wallet daily$/);
    assert.doesNotMatch(output,/arket-cli lightning status/);
  }
});

test("list and trade navigation use current IDs, filters and permitted actions",()=>{
  const row={amount:"45.50",currency:"EUR",minimum:"15.00",sats:"62000",state:"listed",id:"trade-1",makerRole:"seller",estimated:true};
  const details=fields(row).join("\n");
  assert.match(details,/Amount +45.50 EUR/);
  assert.match(details,/Minimum +15.00 EUR/);
  assert.match(details,/62,000 sats/);
  const book=humanOutput("book",{items:[row],next:"p2"},{currency:"EUR",after:"p1"});
  assert.match(book,/15.00–45.50 EUR .*≈ 62,000 sats/);
  assert.match(book,/book --currency EUR --after p2/);
  const empty=humanOutput("trades",{items:[],next:"page2"},{},"daily");
  assert.match(empty,/Next page +arket-cli trades --after page2 --wallet daily/);
  assert.doesNotMatch(empty,/Browse offers/);
  const trade=humanOutput("trade.show",{...row,actions:["trade.chat","offer.withdraw","bad"],next:"Check details."},{},"daily");
  assert.match(trade,/Check details\.[\s\S]*trade chat trade-1 --wallet daily/);
  assert.match(trade,/offer withdraw trade-1 --wallet daily --preview/);
  assert.doesNotMatch(trade,/bad|offer take/);
});

test("follow-up commands parse as reads and never carry submitted text or approval fields",()=>{
  const trade={id:"trade-1",state:"funded",actions:["trade.paid"],next:"Check payment details.",currency:"USD",sats:"42000"};
  const chat={id:"trade-1",messages:[{author:"trader",text:"receipt123"}],cursor:"msg-7",actions:["trade.reply"]};
  for(const [op,result,args,target,expected] of [
    ["trade.reply",chat,{id:"trade-1",text:"receipt123"},"trade.case",{id:"trade-1",after:"msg-7"}],
    ["trade.chat",chat,{id:"trade-1",after:"old"},"trade.chat",{id:"trade-1",after:"msg-7"}],
    ["trade.case",chat,{id:"trade-1",after:"old"},"trade.case",{id:"trade-1",after:"msg-7"}],
    ["trade.evidence",trade,{id:"trade-1",text:"statement",disclosure:"all"},"trade.show",{id:"trade-1"}],
    ["offer.create",trade,{amount:"42",method:"sepa"},"trade.show",{id:"trade-1"}],
    ["trades",{items:[],next:"t2"},{history:"true",after:"t1"},"trades",{history:"true",after:"t2"}],
    ["send",{id:"tx"},{address:"dest",amount:"450"},"payment",{id:"tx"}],
    ["lightning.pay",{id:"payment"},{invoice:"inv"},"lightning.status",{id:"payment"}],
    ["bitcoin.withdraw",{id:"withdrawal"},{address:"dest",amount:"5000"},"bitcoin.status",{id:"withdrawal"}],
    ["bitcoin.convert",{id:"batch"},{},"bitcoin.status",{}],
  ] as const){
    const output=humanOutput(op,result,{...args,approval:"private"},"daily");
    const next=output.match(/^(?:New messages|Refresh|Next page|Check payment|Check status) +arket-cli (.+) --wallet daily$/m);
    assert.ok(next,output);
    const command=parse(next[1].split(" "));
    assert.equal(command.op,target);
    assert.equal(shellCommands.find(c=>c.name===command.op)?.effect,false);
    assert.deepEqual({...command.args},expected);
  }
});

test("peer content cannot write terminal controls or shell commands and reviews round-trip",()=>{
  const attack="\x1b[31m\n\r\u202e\u009b\u2028$(touch BAD)";
  const value={id:attack,messages:[{text:attack,author:"peer",pending:true}],actions:["trade.message",attack],cursor:attack};
  const chat=humanOutput("trade.chat",value,{id:attack});
  assert.doesNotMatch(chat,/[\x1b\r\u202e\u009b\u2028]/u);
  assert.ok(chat.includes(format(attack,true)));
  for(const line of chat.split("\n").filter(line=>line.includes("arket-cli")))assert.doesNotMatch(line,/touch BAD/);
  const review={review:{wallet:"alice",action:"trade.message",details:value},execution:"disabled"};
  assert.equal(humanOutput("trade.message",review),format(review));
  assert.deepEqual(JSON.parse(humanOutput("trade.message",review)),review);
});
