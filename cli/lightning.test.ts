import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect} from "@playwright/test";
import {ArkAddress,ArkadeContractHandler,SingleKey} from "@arkade-os/sdk";
import {lightningInvoice} from "../web/src/wallet/invoice";
import {lightningNetwork} from "../web/test/lightning-network";
import {browserFactory,type BrowserWallet} from "./browser.ts";

test("Lightning invoice, approved fee, incoming sats and outgoing receipt",{
  skip:!process.env.ARKET_TEST_DATABASE_URL,timeout:120_000,
},async t=>{
  const network=await lightningNetwork();
  const profile=await mkdtemp(join(tmpdir(),"arket-lightning-"));
  const open=browserFactory({origin:network.url,network:"mutinynet",coordinator:"arket-local-v1",release:null});
  const sessions=new Set<BrowserWallet>();
  t.after(async()=>{
    try{await Promise.all([...sessions].map(s=>s.close()));}
    finally{await network.close();await rm(profile,{recursive:true,force:true});}
  });
  async function wallet(directory:string,password=crypto.randomUUID(),reopen=false){
    const session=await open(directory);
    sessions.add(session);
    await session.context.route("https://**/*",route=>route.abort());
    await network.routes(session.context);
    if(reopen)await session.call("unlock",{password});
    else{
      await session.call("generate");
      await session.call("protect",{password});
    }
    return session;
  }
  const password=crypto.randomUUID(),receiver=await wallet(""),payer=await wallet(profile,password);
  const {address}=await payer.call<{address:string}>("receive");
  const balance=async(s:BrowserWallet)=>(await s.call<{availableSats:string}>("balance")).availableSats;
  await network.fundVirtual(ArkAddress.decode(address).pkScript,42000);
  await expect.poll(()=>balance(payer)).toBe("42000");
  assert.ok((await receiver.call<{lnurl:string}>("lightning.lnurl",{confirm:"true"})).lnurl);
  const {invoice,id,payAmount,expectedAmount,fee}=await receiver.call<{invoice:string;id:string;payAmount:number;expectedAmount:number;fee:number}>("lightning.receive",{amount:"1000",confirm:"true"});
  assert.deepEqual([payAmount,expectedAmount,fee],[1000,900,100]);
  const status=await receiver.call<{lightning:{fee:number}}>("lightning.status",{id});
  assert.equal(status.lightning.fee,fee);
  const hash=lightningInvoice(invoice).paymentHash;
  const {review,bind}=await payer.call<{review:{amount:number;fundAmount:number;fee:number};bind:{quote:string}}>("lightning.pay",{invoice});
  assert.equal(review.amount,1000);
  assert.equal(review.fundAmount,1100);
  assert.equal(review.fee,100);
  assert.equal(network.calls.submitArk,0);
  const result=await payer.call<{phase:string;id:string}>("lightning.pay",{invoice,...bind,confirm:"true"});
  assert.equal(result.phase,"waiting");
  assert.equal(result.id,bind.quote);
  await payer.close();
  sessions.delete(payer);
  const quote=network.solver.quotes.get(hash)!;
  const contract=ArkadeContractHandler.createScript(quote.params!);
  const script=Buffer.from(contract.pkScript).toString("hex");
  await expect.poll(()=>network.coins.some(c=>c.script===script&&!c.isSpent),{timeout:30_000}).toBe(true);
  assert.equal(network.calls.submitArk,1);
  await network.pay(invoice);
  const preimage=Buffer.from(network.invoices.get(hash)!.preimage,"hex");
  try{await network.claimVirtual(contract,SingleKey.fromPrivateKey(network.solver.secretKey),preimage,quote.amount);}
  finally{preimage.fill(0);}
  // The solver's claim uses the same fixture endpoint as the payer's funding.
  assert.equal(network.calls.submitArk,2);
  const reopened=await wallet(profile,password,true);
  type Status={lightning?:{phase:string};lightningSend?:{phase:string}};
  await expect.poll(async()=>(await reopened.call<Status>("lightning.status",{id:bind.quote})).lightningSend?.phase,{timeout:30_000}).toBe("paid");
  await expect.poll(async()=>(await receiver.call<Status>("lightning.status",{id})).lightning?.phase,{timeout:30_000}).toBe("ready");
  await expect.poll(()=>balance(receiver)).toBe("900");
  assert.equal(network.calls.submitArk,2);
  assert.deepEqual(network.errors,[]);
});
