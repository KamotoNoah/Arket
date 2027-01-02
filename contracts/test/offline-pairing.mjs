// Construct synthetic PSBTs entirely offline. The Go test runs them through
// the same emulator service used by the operator before signing.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {RawWitness, ScriptNum} from "@scure/btc-signer";
import {
  arkade, buildOffchainTx, CSVMultisigTapscript, DefaultVtxo, EmulatorPacket, Extension,
  HDDescriptorProvider, InMemoryWalletRepository, resolveDescriptorSigner,
  PrevArkTxField, Proof, setArkPsbtField, SingleKey, Transaction, VtxoScript,
} from "@arkade-os/sdk";
import {COORDINATOR, NETWORK, hex} from "../../web/src/protocol.ts";
import {deriveKeys, newPhrase} from "../../web/src/wallet/keys.ts";
import {escrowTree, offerTree} from "../../web/src/wallet/contracts.gen.ts";
import {offlinePairing} from "../../web/src/wallet/offline-pairing.gen.ts";
import {offlineOperation, offlinePairingProgram, permissionHash, pairingInputs, pairingTree,
  jointFunding, jointOperation} from "../../web/src/wallet/offline-pairing-contract.ts";

const [maker, platform, operator, taker, other] = Array.from({length:5}, () => SingleKey.fromRandomBytes());
const [seller, arbiter, provider, buyer, next] = await Promise.all(
  [maker, platform, operator, taker, other].map(key => key.xOnlyPublicKey()));
const {bitcoin} = deriveKeys(newPhrase());
const descriptors = await HDDescriptorProvider.create(bitcoin,new InMemoryWalletRepository());
const hdSigner = index => resolveDescriptorSigner(descriptors.materializeDescriptorAt(index),bitcoin,descriptors);
const primary = await hdSigner(0), owner = await primary.xOnlyPublicKey();
const program = arkade.parseProgram(offlinePairing);
const scope = createHash("sha256").update(["arket.offline-pairing.v2",NETWORK,COORDINATOR].join("|")).digest();
const psbt = tx => Buffer.from(tx.toPSBT()).toString("base64");
const num = n => ScriptNum().encode(n);
const maximum = 110000n;
const future = BigInt(Math.floor(Date.now()/1000)+3600);
const cases = [];
let sequence = 0;

function mint(script,amount) {
  const tx = new Transaction({version:3});
  tx.addInput({txid:(++sequence).toString(16).padStart(64,"0"),index:0});
  tx.addOutput({script,amount});
  return tx;
}

async function publication(value, {cutoff=future,buyerOffer=false,joint=false,shared,separate=false,
  limit=buyerOffer?0n:maximum,bond=5000n,signer=primary,persona=maker}={}) {
  const key = await persona.xOnlyPublicKey(), payout = await signer.xOnlyPublicKey();
  const balance = shared?.balance ?? (buyerOffer ? 0n : limit + 330n);
  const timelock = {type:value < 512n ? "blocks":"seconds", value};
  const delay = value < 512n ? value : 4194304n + value/512n;
  const serverUnrollScript = CSVMultisigTapscript.encode({pubkeys:[provider],timelock});
  const wallet = new DefaultVtxo.Script({pubKey:payout,serverPubKey:provider,csvTimelock:timelock});
  const bound = {owner:hex(payout),maker:hex(key),cutoff:Number(cutoff),joint,
    change:hex(wallet.pkScript.slice(2)),bond:String(bond),maximum:String(limit)};
  const tree = new arkade.ArkadeProgramScript(joint?offlinePairingProgram(true,!buyerOffer):program, {
    owner:payout,arbiter,provider,scope,delay,operatorKey:provider,OPERATOR_EXIT_DELAY:delay,
  }, {operatorKey:provider});
  if (timelock.type === "seconds") {
    assert.deepEqual(tree.pkScript,pairingTree(bound.owner,hex(arbiter),hex(provider),Number(value),joint,!buyerOffer).pkScript);
  }
  assert.deepEqual(tree.scripts.slice(0,2),wallet.scripts);
  const offer = offerTree(key,arbiter,provider,timelock,cutoff);
  const deposit = new VtxoScript([...offer.scripts, tree.scripts[2]]);
  const original = mint(deposit.pkScript,bond), copy = mint(deposit.pkScript,bond);
  const sale = shared ?? {tree,signer,balance,owner:hex(payout),parent:original,copy,vout:1,joint};
  if (!buyerOffer && !shared) {
    if (separate) {
      sale.parent = mint(tree.pkScript,balance);
      sale.copy = mint(tree.pkScript,balance);
      sale.vout = 0;
    } else {
      for (const tx of [original,copy]) tx.addOutput({script:tree.pkScript,amount:balance});
    }
  }
  const source = {saleTxid:shared||separate?sale.parent.id:undefined,
    shared:shared&&{owner:sale.owner,vout:sale.vout,value:Number(balance),joint:sale.joint||undefined}};
  const {inputs,lookup,scripts} = pairingInputs(bound,tree,deposit,original.id,source,sale.tree);
  const {checkpoints} = buildOffchainTx(inputs,[{script:wallet.pkScript,amount:balance+bond}],serverUnrollScript);
  const digest = permissionHash(bound,checkpoints);
  const permit = await signer.signMessage(digest,"schnorr");
  const salePermit = shared ? await sale.signer.signMessage(digest,"schnorr") : permit;
  if (shared) source.shared.permit = hex(salePermit);
  const request = Proof.create({type:"get-pending-tx",expire_at:0},lookup,[]);
  const signedBond = await persona.sign(request,[0,1]);
  const signed = buyerOffer ? signedBond : await sale.signer.sign(signedBond,[2]);
  const proof = psbt(await platform.sign(signed,[0,1]));

  // No seller signature is requested after the offer was prepared.
  async function propose(name,valid,options = {}) {
    const {key:peer=buyer,target=peer,price=buyerOffer?0n:100000n,edit=()=>{},contributions=[],change=0n,
      approval=permit,saleApproval=salePermit,copied=[],cap=limit,deadline=cutoff} = options;
    const escrow = escrowTree(buyerOffer?key:target,buyerOffer?target:key,arbiter,provider,options.delay??timelock);
    const point = Uint8Array.of(2+(escrow.leaves[0][0].version&1),...escrow.pkScript.slice(2));
    const fills=options.secondDeposit?[...scripts,scripts[0]]:scripts;
    const packet = EmulatorPacket.create(fills.map((script,vin)=>({
      vin,script:options.swapPrograms?scripts[1-vin]:script,
      witness:RawWitness.encode([num(cap),num(deadline),key,point,vin?saleApproval:approval,num(price),peer]),
    })));
    const outputs = [{script:escrow.pkScript,amount:bond+price}];
    if(!buyerOffer)outputs.push({script:wallet.pkScript,amount:balance-price});
    const parents = inputs.map((_,i) => copied.includes(i) ? (i?sale.copy:copy) : (i?sale.parent:original));
    const coins = inputs.map((coin,i)=>({...coin,txid:parents[i].id}));
    const signers = inputs.map(()=>platform);
    if(options.secondDeposit) {
      // A second copy of this delegated leaf may not reuse input zero's permit.
      parents.push(copy);
      coins.push({...coins[0],txid:copy.id});
      outputs.splice(1,0,{...outputs[0],amount:bond});
      signers.push(platform);
    }
    if (contributions.length) {
      const amount = contributions.reduce((a,b)=>a+b)-change;
      outputs.splice(1,0,{script:escrow.pkScript,amount});
      for(const value of contributions) {
        const signer = SingleKey.fromRandomBytes();
        const coin = new DefaultVtxo.Script({pubKey:await signer.xOnlyPublicKey(),serverPubKey:provider,csvTimelock:timelock});
        const parent = mint(coin.pkScript,value);
        parents.push(parent);
        coins.push({txid:parent.id,vout:0,value:Number(value),tapTree:coin.encode(),tapLeafScript:coin.forfeit()});
        signers.push(signer);
      }
      if(change)outputs.push({script:parents[inputs.length].getOutput(0).script,amount:change});
    }
    outputs.push(Extension.create([packet]).txOut());
    edit(outputs);
    const tx = buildOffchainTx(coins,outputs,serverUnrollScript);
    if (valid && contributions.length) {
      const args=[{serverUnrollScript},bound,tree,deposit,escrow,original.id,hex(peer),hex(permit)];
      const amounts=[Number(outputs[1].amount),parents[inputs.length].getOutput(0).script,Number(change),String(price)];
      const ids=tx.checkpoints.slice(inputs.length).map(cp=>cp.id);
      const ordinary=coins.slice(inputs.length);
      assert.equal(tx.arkTx.id,jointFunding(...args,ordinary,...amounts).arkTx.id);
      assert.equal(tx.arkTx.id,jointOperation(...args,ids,...amounts));
      assert.throws(()=>jointOperation(...args,[ids[0],ids[0]],...amounts));
      assert.throws(()=>jointFunding(...args,ordinary,...amounts.slice(0,2),Number(change)+330,String(price)));
      if(!buyerOffer)assert.throws(()=>jointFunding(...args,ordinary,...amounts.slice(0,3)));
      if(ids.length>1)assert.notEqual(tx.arkTx.id,jointOperation(...args,ids.reverse(),...amounts));
    } else if (valid) {
      assert.equal(tx.arkTx.id,offlineOperation({serverUnrollScript},bound,tree,deposit,escrow,
        original.id,hex(peer),String(price),hex(permit),source,sale.tree));
    }
    parents.forEach((parent,i)=>setArkPsbtField(tx.arkTx,i,PrevArkTxField,parent.toBytes()));
    let signed = tx.arkTx;
    for(const [i,signer] of signers.entries())signed=await signer.sign(signed,[i]);
    cases.push({name,valid,proof,programs:inputs.length,tx:psbt(signed),
      checkpoints:await Promise.all(tx.checkpoints.map(async (cp,i)=>psbt(await signers[i].sign(cp,[0]))))});
  }
  return {propose,sale,checkpoints,permit,salePermit,change:wallet.pkScript};
}

for (const value of [1n,16n,17n,127n,128n,144n,2048n,605184n]) {
  await (await publication(value)).propose(`delay ${value}`,true);
}
const first = await publication(86016n);
const {propose} = first;
await propose("ordinary match",true);
await propose("other buyer at cap",true,{key:next,price:maximum});
await propose("lower quote",true,{price:99901n});
await (await publication(86016n,{cutoff:1400000000n})).propose("expired",false);
await propose("over cap",false,{price:maximum+1n});
await propose("below protocol floor",false,{price:989n});
const wrong = await primary.signMessage(new Uint8Array(32),"schnorr");
await propose("wrong approval",false,{approval:wrong});
await propose("copied deposit",false,{copied:[0]});
await propose("copied sale after spending",false,{copied:[1]});
await propose("copied listing",false,{copied:[0,1]});
for (const [role,key] of Object.entries({seller,owner,arbiter,provider,invalid:new Uint8Array(32)})) {
  await propose(`${role} as buyer`,false,{key});
}
await propose("wrong buyer",false,{target:next});
await propose("wrong escrow delay",false,{delay:{type:"seconds",value:2048n}});
await propose("divert change",false,{edit:o=>{o[1].script=o[0].script;}});
await propose("short escrow",false,{edit:o=>{o[0].amount--;o[1].amount++;}});
await propose("short change",false,{edit:o=>{o[0].amount++;o[1].amount--;}});
await propose("extra output",false,{edit:o=>{o[1].amount-=330n;o.push({...o[1],amount:330n});}});
await propose("fee from change",false,{edit:o=>{o[1].amount--;}});
const {propose:pair} = await publication(86016n,{buyerOffer:true});
await pair("buyer deposit only",true);
await pair("buyer deposit with another seller",true,{key:next});
await pair("wrong seller",false,{target:next});
await pair("buyer deposit replay",false,{copied:[0]});
await pair("buyer altered permit",false,{approval:wrong});
await pair("buyer lost one sat",false,{edit:o=>o[0].amount--});
await pair("buyer extra output",false,{edit:o=>{o[0].amount-=330n;o.splice(1,0,{...o[0],amount:330n});}});
await pair("buyer extra principal",false,{price:1n,edit:o=>o[0].amount--});
await (await publication(86016n,{buyerOffer:true,cutoff:1400000000n})).propose("buyer expired",false);

const mixed={contributions:[50000n,56000n],change:1000n};
await pair("existing buyer cannot authorize a joint fill",false,mixed);
for (const delay of [2048n,605184n]) {
  const {propose:fill} = await publication(delay,{buyerOffer:true,joint:true});
  await fill("standalone fallback "+delay,true);
  await fill("joint exact amount "+delay,true,{contributions:[105000n]});
  await fill("joint multiple inputs with change "+delay,true,mixed);
  await fill("joint delegated input in seller position "+delay,false,{secondDeposit:true});
  await fill("joint seller substitution "+delay,false,{...mixed,target:next});
  await fill("joint deposit substitution "+delay,false,{...mixed,copied:[0]});
  await fill("joint changed permit "+delay,false,{...mixed,approval:wrong});
  await fill("joint diverted seller escrow "+delay,false,{...mixed,edit:o=>{o[1].script=o[2].script;}});
  await fill("joint underpaid buyer "+delay,false,{...mixed,edit:o=>{o[0].amount--;o[1].amount++;}});
  await fill("joint small seller escrow "+delay,false,{contributions:[989n]});
  await fill("joint dust change "+delay,false,{...mixed,change:329n});
  await fill("joint extra output "+delay,false,{...mixed,edit:o=>{o[2].amount-=330n;o.splice(3,0,{...o[2],amount:330n});}});
}

const together={contributions:[3000n,4000n],change:2000n};
const sellerJoint=await publication(86016n,{joint:true});
const fillSale=sellerJoint.propose;
await propose("existing sale cannot authorize a joint fill",false,together);
await fillSale("seller standalone fallback",true);
await fillSale("joint sale at cap, exact buyer deposit",true,{price:maximum,contributions:[5000n]});
await fillSale("joint sale with change for each trader",true,together);
await fillSale("joint sale with minimum buyer deposit",true,{contributions:[330n]});
await fillSale("joint sale below minimum buyer deposit",false,{contributions:[329n]});
await fillSale("joint sale with a delegated third input",false,{secondDeposit:true});
await fillSale("joint sale above signed limit",false,{...together,price:maximum+1n});
await fillSale("joint sale with another deposit",false,{...together,copied:[0]});
await fillSale("joint sale with another sale coin",false,{...together,copied:[1]});
await fillSale("joint sale with missing approval",false,{...together,saleApproval:wrong});
await fillSale("joint sale with wrong buyer",false,{...together,target:next});
await fillSale("joint sale with redirected buyer deposit",false,{...together,edit:o=>{o[1].script=o[3].script;}});
await fillSale("joint sale with redirected seller change",false,{...together,edit:o=>{o[2].script=o[3].script;}});
await fillSale("joint sale short seller escrow",false,{...together,edit:o=>{o[0].amount--;o[3].amount++;}});
await fillSale("joint sale short seller change",false,{...together,edit:o=>{o[2].amount--;o[3].amount++;}});
await fillSale("joint sale dust buyer change",false,{...together,change:329n});
await fillSale("joint sale extra output",false,{...together,edit:o=>{o[3].amount-=330n;o.splice(4,0,{...o[3],amount:330n});}});
await (await publication(86016n,{joint:true,separate:true})).propose("new seller approval after a top-up",true);
for (const [source,joint] of [[first,true],[sellerJoint,true],[sellerJoint,false]]) {
  const shared=await publication(86016n,{joint,shared:source.sale,signer:await hdSigner(1),persona:SingleKey.fromRandomBytes()});
  const name=`share sale from joint=${source.sale.joint} with joint=${joint}`;
  await shared.propose(name,true);
  await shared.propose(name+" cannot join",false,together);
}

// A seller may sign distinct grants against one exact output. Each has its
// own maker key, HD payout address, deadline and ceiling. Either can win.
for (const separate of [false,true]) {
  const a = separate ? await publication(86016n,{separate}) : first;
  const b = await publication(86016n,{shared:a.sale,signer:await hdSigner(1),persona:SingleKey.fromRandomBytes(),
    limit:88000n,bond:4000n,cutoff:future-600n});
  assert.notEqual(a.checkpoints[0].id,b.checkpoints[0].id);
  assert.equal(a.checkpoints[1].id,b.checkpoints[1].id);
  assert.notDeepEqual(a.change,b.change);
  const prefix = separate?"shared transfer":"shared publication";
  if (separate) await a.propose("original transfer",true);
  const attempt = (label,valid,options={}) => b.propose(`${prefix} ${label}`,valid,{price:80000n,...options});
  await attempt("at quote",true);
  await attempt("at cap",true,{price:88000n,key:next});
  await attempt("beyond second cap",false,{price:88001n});
  await attempt("raised cap",false,{cap:maximum});
  await attempt("extended deadline",false,{deadline:future});
  await attempt("first grant on second sale",false,{saleApproval:a.salePermit});
  await attempt("swapped approvals",false,{approval:b.salePermit,saleApproval:b.permit});
  await attempt("swapped programs",false,{swapPrograms:true});
  await attempt("sale owner as buyer",false,{key:owner});
  await attempt("first change destination",false,{edit:o=>{o[1].script=a.change;}});
  await attempt("new sale outpoint",false,{copied:[1]});
}
process.stdout.write(JSON.stringify({provider,cases},(k,v)=>v instanceof Uint8Array?hex(v):v));
