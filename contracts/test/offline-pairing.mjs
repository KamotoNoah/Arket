// Construct synthetic PSBTs entirely offline. The Go test runs them through
// the same emulator service used by the operator before signing.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {schnorr} from "@noble/curves/secp256k1.js";
import {RawWitness, ScriptNum} from "@scure/btc-signer";
import {
  arkade, buildOffchainTx, CSVMultisigTapscript, DefaultVtxo, EmulatorPacket, Extension,
  PrevArkTxField, Proof, setArkPsbtField, SingleKey, Transaction, VtxoScript,
} from "@arkade-os/sdk";
import {hex} from "../../web/src/protocol.ts";
import {escrowTree, offerTree} from "../../web/src/wallet/contracts.gen.ts";
import {offlinePairing} from "../../web/src/wallet/offline-pairing.gen.ts";
import {offlineOperation, permissionHash, pairingInputs, pairingTree} from "../../web/src/wallet/offline-pairing-contract.ts";

const [maker, platform, operator, taker, other] = Array.from({length:5}, () => SingleKey.fromRandomBytes());
const [seller, arbiter, provider, buyer, next] = await Promise.all(
  [maker, platform, operator, taker, other].map(key => key.xOnlyPublicKey()));
const secret = schnorr.utils.randomSecretKey(), owner = schnorr.getPublicKey(secret);
const program = arkade.parseProgram(offlinePairing);
const psbt = tx => Buffer.from(tx.toPSBT()).toString("base64");
const bond = 5000n, maximum = 110000n;
const future = BigInt(Math.floor(Date.now()/1000)+3600);
const cases = [];

async function publication(value, cutoff = future, buyerOffer = false) {
  const limit = buyerOffer ? 0n : maximum, balance = buyerOffer ? 0n : limit + 330n;
  const timelock = {type:value < 512n ? "blocks":"seconds", value};
  const delay = value < 512n ? value : 4194304n + value/512n;
  const serverUnrollScript = CSVMultisigTapscript.encode({pubkeys:[provider],timelock});
  const wallet = new DefaultVtxo.Script({pubKey:owner,serverPubKey:provider,csvTimelock:timelock});
  const scope = createHash("sha256").update(["test",cutoff,limit,delay].join("|")).digest();
  const change = wallet.pkScript.slice(2);
  const bound = {owner:hex(owner),scope:hex(scope),change:hex(change),bond:String(bond),maximum:String(limit)};
  const sale = new arkade.ArkadeProgramScript(program, {
    maker:seller,owner,arbiter,provider,scope,cutoff,bond,maximum:limit,balance,delay,
    "change.program":change,"change.version":1n,operatorKey:provider,OPERATOR_EXIT_DELAY:delay,
  }, {operatorKey:provider});
  if (timelock.type === "seconds") {
    const keys = {buyer:buyerOffer?hex(seller):"",seller:buyerOffer?"":hex(seller),operator:hex(provider),arbiter:hex(arbiter)};
    assert.deepEqual(sale.pkScript, pairingTree(bound,keys,Number(value),Number(cutoff)).pkScript);
  }
  assert.deepEqual(sale.scripts.slice(0,2),wallet.scripts);
  const offer = offerTree(seller,arbiter,provider,timelock,cutoff);
  const deposit = new VtxoScript([...offer.scripts, sale.scripts[2]]);
  function mint(id) {
    const tx = new Transaction({version:3});
    tx.addInput({txid:id.repeat(32),index:0});
    tx.addOutput({script:deposit.pkScript,amount:bond});
    if(balance)tx.addOutput({script:sale.pkScript,amount:balance});
    return tx;
  }
  const original = mint("11"), copy = mint("22");
  const {inputs,lookup,script} = pairingInputs(bound,sale,deposit,original.id);
  const {checkpoints} = buildOffchainTx(inputs,[{script:wallet.pkScript,amount:balance+bond}],serverUnrollScript);
  const permit = schnorr.sign(permissionHash(bound.scope,checkpoints),secret);
  const request = Proof.create({type:"get-pending-tx",expire_at:0},lookup,[]);
  const signedBond=await maker.sign(request,[0,1]);
  const signed = buyerOffer ? signedBond : await SingleKey.fromPrivateKey(secret).sign(signedBond,[2]);
  const proof = psbt(await platform.sign(signed,[0,1]));

  return async function propose(name,valid,options = {}) {
    const {key=buyer, target=key, price=buyerOffer?0n:100000n, edit=()=>{}, approval=permit, copied=[]} = options;
    const escrow = escrowTree(buyerOffer?seller:target,buyerOffer?target:seller,arbiter,provider,options.delay??timelock);
    const point = Uint8Array.of(2+(escrow.leaves[0][0].version&1),...escrow.pkScript.slice(2));
    const witness = RawWitness.encode([point,approval,ScriptNum().encode(price),key]);
    const packet = EmulatorPacket.create(inputs.map((_,vin)=>({vin,script,witness})));
    const outputs = [{script:escrow.pkScript,amount:bond+price}];
    if(!buyerOffer)outputs.push({script:wallet.pkScript,amount:balance-price});
    outputs.push(Extension.create([packet]).txOut());
    edit(outputs);
    const parents = inputs.map((_,i) => copied.includes(i) ? copy : original);
    const coins = inputs.map((coin,i)=>({...coin,txid:parents[i].id}));
    const tx = buildOffchainTx(coins,outputs,serverUnrollScript);
    if (valid) {
      assert.equal(tx.arkTx.id,offlineOperation({serverUnrollScript},bound,sale,deposit,escrow,
        original.id,hex(key),String(price),hex(permit)));
    }
    parents.forEach((parent,i)=>setArkPsbtField(tx.arkTx,i,PrevArkTxField,parent.toBytes()));
    cases.push({name,valid,proof,tx:psbt(await platform.sign(tx.arkTx,inputs.map((_,i)=>i))),
      checkpoints:await Promise.all(tx.checkpoints.map(async cp=>psbt(await platform.sign(cp,[0]))))});
  };
}

for (const value of [1n,16n,17n,127n,128n,144n,2048n,605184n]) {
  await (await publication(value))(`delay ${value}`,true);
}
const propose = await publication(86016n);
await propose("ordinary match",true);
await propose("other buyer at cap",true,{key:next,price:maximum});
await propose("lower quote",true,{price:99901n});
await (await publication(86016n,1400000000n))("expired",false);
await propose("over cap",false,{price:maximum+1n});
await propose("below protocol floor",false,{price:989n});
await propose("wrong approval",false,{approval:schnorr.sign(new Uint8Array(32),secret)});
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
const pair = await publication(86016n,future,true);
await pair("buyer deposit only",true);
await pair("buyer deposit with another seller",true,{key:next});
await pair("wrong seller",false,{target:next});
await pair("buyer deposit replay",false,{copied:[0]});
await pair("buyer altered permit",false,{approval:schnorr.sign(new Uint8Array(32),secret)});
await pair("buyer lost one sat",false,{edit:o=>o[0].amount--});
await pair("buyer extra output",false,{edit:o=>{o[0].amount-=330n;o.splice(1,0,{...o[0],amount:330n});}});
await pair("buyer extra principal",false,{price:1n,edit:o=>o[0].amount--});
await (await publication(86016n,1400000000n,true))("buyer expired",false);
secret.fill(0);
process.stdout.write(JSON.stringify({provider,cases},(k,v)=>v instanceof Uint8Array?hex(v):v));
