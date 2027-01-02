import assert from "node:assert/strict";
import {test} from "node:test";
import {commands,inputSchema,parse,publicReads,shellCommands,validate} from "./commands.ts";
import {CommandError} from "./errors.ts";

const draft={role:"buyer",currency:"eur",amount:"100.50",method:"sepa"};
function schema(op:string){
  const command=commands.find(c=>c.name===op);
  assert.ok(command);
  return inputSchema(command);
}
function invalid(run:()=>unknown,reason:RegExp){
  assert.throws(run,error=>{
    assert.ok(error instanceof CommandError);
    assert.equal(error.code,"INVALID_ARGUMENT");
    assert.match(error.message,reason);
    return true;
  });
}

test("each input schema describes exactly the user arguments, independent of access or approval",()=>{
  for(const command of commands){
    const spec=inputSchema(command);
    assert.equal(spec.type,"object");
    assert.equal(spec.additionalProperties,false);
    assert.deepEqual(spec.required,command.required);
    assert.deepEqual(Object.keys(spec.properties),Object.keys(command.params));
    for(const [key,field] of Object.entries(spec.properties)){
      assert.doesNotMatch(key,/approval|confirm|password|phrase|secret/i);
      assert.equal(field.description,command.params[key]);
      assert.equal(field.type,"string");
      assert.equal(new RegExp(field.pattern).test("  "),false);
    }
  }
  const preview=schema("send");
  Object.assign(preview.properties,{approval:{}});
  assert.ok(!Object.hasOwn(schema("send").properties,"approval"));
});

test("only a publication can select the funding mode, without supplying its own cap",()=>{
  const args=parse(["offer","publish","draft","--automatic","true"]).args;
  assert.deepEqual({...args},{id:"draft",automatic:"true"});
  assert.equal(parse(["offer","publish","draft"]).args.automatic,undefined);
  assert.equal(parse(["offer","publish","draft","--automatic","false"]).args.automatic,"false");
  invalid(()=>validate("offer.publish",{...args,automatic:"yes"}),/true or false/);
  invalid(()=>validate("offer.publish",{...args,autoPairLimitSats:"42"}),/Unexpected argument/);
  invalid(()=>validate("trade.lock",args),/Unexpected argument/);
  invalid(()=>validate("offer.publish",{id:"draft",instructions:"private"}),/Unexpected argument/);
});

test("only the session can lock and unlock, and public reads never require an action",()=>{
  assert.deepEqual([...publicReads].sort(),["book","market.policy","offer.show"]);
  for(const name of publicReads)assert.equal(shellCommands.find(c=>c.name===name)?.effect,false);
  for(const action of ["lock","unlock"]){
    const cmd=validate("wallet."+action,{});
    assert.equal(cmd.local,true);
    assert.ok(!shellCommands.includes(cmd));
    assert.throws(()=>parse(cmd.argv),{code:"UNKNOWN_COMMAND"});
  }
  assert.throws(()=>validate("missing",{}),{code:"UNKNOWN_COMMAND"});
  assert.throws(()=>parse(["trade","unknown"]),{code:"UNKNOWN_COMMAND",message:/help trade/});
});

test("trade wait is private, read-only and bounded without restricting other cursors",()=>{
  const {op,args}=parse(["trade","wait","t","--after","9007199254740993","--timeout","60"]);
  assert.equal(op,"trade.wait");
  assert.equal(publicReads.has(op),false);
  assert.equal(validate(op,args).effect,false);
  assert.equal(args.after,"9007199254740993");
  validate(op,{id:"t",after:"0",timeout:"1"});
  for(const timeout of ["0","01","61","-4","2.5","1e1"])
    invalid(()=>validate(op,{id:"t",timeout}),/--timeout/);
  for(const after of ["01","1.2","-1","1000000000000000000","message"])
    invalid(()=>validate(op,{id:"t",after}),/--after/);
  validate("trade.chat",{id:"t",after:"message"});
  invalid(()=>validate(op,{id:"t",approval:"token"}),/Unexpected/);
});

test("command choices agree across discovery and validation",()=>{
  for(const [op,key,values,other] of [
    ["book","role",["buyer","seller"],{}],
    ["offer.create","role",["buyer","seller"],draft],
    ["trades","history",["true","false"],{}],
    ["bitcoin.receive","offline",["true","false"],{}],
    ["trade.evidence","disclosure",["none","all"],{id:"trade",text:"statement"}],
  ] as const){
    assert.deepEqual(schema(op).properties[key].enum,values);
    for(const value of values)validate(op,{...other,[key]:value});
    invalid(()=>validate(op,{...other,[key]:"invalid"}),new RegExp("Choose "+values.join(" or ")));
  }
  assert.equal(parse(["bitcoin","receive","--offline","true"]).args.offline,"true");
  invalid(()=>parse(["book","--role","maker"]),/Choose buyer or seller/);
  invalid(()=>parse(["market","policy","--currency","unknown"]),/Choose a currency/);
  assert.equal(parse(["book","--currency","eUr"]).args.currency,"eUr");
});

test("sats are positive whole numbers within the safe integer range",()=>{
  for(const op of ["send","bitcoin.withdraw","lightning.receive","lightning.pay"]){
    const other=op==="lightning.pay"?{invoice:"recipient"}:op==="lightning.receive"?{}:{address:"recipient"};
    const pattern=new RegExp(schema(op).properties.amount.pattern);
    for(const amount of ["0","-1","1.5","01","1e3","2 sats"]){
      assert.ok(!pattern.test(amount));
      invalid(()=>validate(op,{...other,amount}),/whole number of sats/);
    }
    validate(op,{...other,amount:"1"});
    invalid(()=>validate(op,{...other,amount:"9007199254740992"}),/sats/);
  }
  invalid(()=>parse(["send","recipient","1.00"]),/--amount.*sats/);
  validate("lightning.pay",{invoice:"invoice"});
});

test("fiat inputs permit fractional currencies, signed premiums and optional terms",()=>{
  const result=parse(["offer","create","buyer","eur","100.50","sepa","--premium","-2.50","--minimum","0.01"]);
  assert.deepEqual({...result.args},{...draft,premium:"-2.50",minimum:"0.01"});
  validate("offer.create",{...draft,minimum:draft.amount,premium:"+0.5",duration:"3600",funding:"7200"});
  validate("offer.take",{id:"offer",amount:"0.00000001"});
  for(const amount of ["0","0.000","-1","1e3","00.03","1.234567891","1000000001"]){
    invalid(()=>validate("offer.take",{id:"offer",amount}),/--amount/);
    invalid(()=>validate("offer.create",{...draft,minimum:amount}),/--minimum/);
  }
  invalid(()=>validate("offer.create",{...draft,minimum:"100.51"}),/--minimum.*--amount/);
  for(const premium of ["999.01","-100","0.001","2%"])invalid(()=>validate("offer.create",{...draft,premium}),/--premium/);
  for(const key of ["duration","funding"])
    for(const seconds of ["0","-1","2.5"])invalid(()=>validate("offer.create",{...draft,[key]:seconds}),/seconds/);
});

test("invalid arguments identify the field without exposing raw inputs",()=>{
  for(const name of ["../vault","-first","a".repeat(49)])invalid(()=>validate("wallet.create",{name}),/--name/);
  validate("wallet.switch",{name:"a"+"-".repeat(47)});
  invalid(()=>validate("trades",{history:false}),/--history/);
  invalid(()=>validate("trade.message",{id:"a",text:"  "}),/--text/);
  invalid(()=>validate("book",JSON.parse('{"__proto__":{}}')),/Unexpected argument/);
  invalid(()=>validate("trade.release",{id:"a",approval:"hidden"}),/Unexpected argument/);
  invalid(()=>parse(["trade","show"]),/Missing --id.*help trade show/);
  invalid(()=>parse(["trade","show","a","--id","b"]),/Repeated --id/);
  invalid(()=>parse(["offer","take","a","--amount"]),/Missing value for --amount/);
  invalid(()=>parse(["wallet","import","daily","--phrase","hidden"]),/^(?!.*hidden).*help wallet import/);
});
