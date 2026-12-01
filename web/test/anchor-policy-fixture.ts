import assert from "node:assert/strict";
import {CSVMultisigTapscript,OnchainWallet,P2A,SingleKey,Transaction,timelockToSequence,type OnchainProvider} from "@arkade-os/sdk";
import {bitcoinCoreFixture} from "./bitcoin-core-fixture";
import {tradeCryptoFixture} from "./trade-fixture";
import {arkOnly} from "../src/wallet/ark";
import {escrowContract} from "../src/wallet/contracts";
import {escrowKey} from "../src/wallet/keys";
import {binding,participant} from "../src/trade/model";
import {hex} from "../src/protocol";

// Consumed over a pipe by the Go test: public transaction vectors only, never
// phrases, keys or recovery archives. This does not grant production authority.
const bytes=(value:string)=>Uint8Array.from(Buffer.from(value,"hex"));
const roles=["buyer","seller"] as const;

// A process-level safety net: this helper uses no external SDK transport.
globalThis.fetch=async()=>{throw new Error("external transport disabled in anchor fixture");};
const node=await bitcoinCoreFixture(),vectors:unknown[]=[],measurements:unknown[]=[];
try{
  for(const maker of roles)for(const owner of roles){
    // The same executor role can sponsor either owner's return; the other
    // participant supplies no fee key or callback after fixed preparation.
    const f=await tradeCryptoFixture(maker),sponsor=maker;
    try{
      const contract=escrowContract(binding(f.trade,owner===maker?"maker_bond":"taker_bond"));
      const leaf=CSVMultisigTapscript.encode({pubkeys:[bytes(participant(f.trade,owner).key),bytes(f.data.arbiter)],timelock:{type:"seconds",value:2048n}});
      let feeRoot:Transaction,funding:Transaction;
      const provider:OnchainProvider={...arkOnly,async getCoins(){return [{txid:feeRoot.id,vout:feeIndex,value:10000,
        status:{confirmed:true,block_height:1,block_time:1}}];}};
      const destination=await OnchainWallet.create(f[owner].bitcoin,"regtest",provider),wallet=await OnchainWallet.create(f[sponsor].bitcoin,"regtest",provider);
      let index=0,feeIndex=0;
      if(node){
        const address=(await node.rpc("decodescript",hex(contract.pkScript))).address;assert.equal(typeof address,"string");
        const txid=await node.rpc("sendmany","",{[address]:0.0001,[wallet.address]:0.0001});
        await node.rpc("generatetoaddress",1,node.miner);
        funding=Transaction.fromRaw(bytes(await node.rpc("getrawtransaction",txid)));feeRoot=funding;
        index=Array.from({length:funding.outputsLength},(_,i)=>i).find(i=>hex(funding.getOutput(i).script!)===hex(contract.pkScript))!;
        feeIndex=Array.from({length:funding.outputsLength},(_,i)=>i).find(i=>hex(funding.getOutput(i).script!)===hex(wallet.onchainP2TR.script!))!;
        assert.ok(Number.isInteger(index)&&Number.isInteger(feeIndex));
      }else{
        funding=new Transaction();funding.addInput({txid:hex(crypto.getRandomValues(new Uint8Array(32))),index:0});funding.addOutput({script:contract.pkScript,amount:10000n});
        feeRoot=new Transaction();feeRoot.addInput({txid:hex(crypto.getRandomValues(new Uint8Array(32))),index:0});feeRoot.addOutput({script:wallet.onchainP2TR.script!,amount:10000n});
      }
      const started=performance.now(),parent=new Transaction({version:3});
      parent.addInput({txid:funding.id,index,sequence:timelockToSequence(leaf.params.timelock),witnessUtxo:{script:contract.pkScript,amount:10000n},
        tapLeafScript:[contract.findLeaf(hex(leaf.script))]});
      parent.addOutput({script:destination.onchainP2TR.script!,amount:10000n});parent.addOutput(P2A);
      const key=escrowKey(f[owner],f.trade.id,f.data.generation);let signed:Transaction,ownerSigner:SingleKey;
      try{ownerSigner=SingleKey.fromPrivateKey(key.slice());signed=await f.arbiter.sign(await ownerSigner.sign(parent,[0]),[0]);}finally{key.fill(0);}
      signed.finalize();ownerSigner.sign=async()=>{throw new Error("bond owner unavailable after preparation");};
      f.arbiter.sign=async()=>{throw new Error("arbiter unavailable after preparation");};
      if(owner!==sponsor)f[owner].bitcoin.sign=async()=>{throw new Error("losing peer unavailable");};
      const [unchanged,childHex]=await wallet.bumpAnchor(signed.hex,1);assert.equal(unchanged,signed.hex);
      const child=Transaction.fromRaw(bytes(childHex)),preparationMs=performance.now()-started;
      assert.equal(child.version,3);assert.equal(child.inputsLength,2);assert.equal(hex(child.getInput(0).txid!),signed.id);
      assert.equal(child.getInput(0).index,1);assert.equal(hex(child.getInput(1).txid!),feeRoot.id);assert.equal(child.getInput(1).index,feeIndex);
      const fee=10000-Number(child.getOutput(0).amount);assert.ok(fee>0&&fee<10000);
      const roots={[funding.id]:funding.hex,[feeRoot.id]:feeRoot.hex};
      vectors.push({maker,owner,parent:signed.hex,child:childHex,roots});
      const result:Record<string,unknown>={maker,owner,executor:sponsor,preparationMs:+preparationMs.toFixed(2),feeSats:fee,fullBondReturnSats:10000,
        parentBytes:signed.hex.length/2,childBytes:childHex.length/2};
      if(node){
        const before=performance.now(),immature=await node.rpc("submitpackage",[signed.hex,childHex]);
        assert.notEqual(immature.package_msg,"success");assert.match(JSON.stringify(immature),/non-BIP68-final/);
        assert.equal((await node.rpc("getrawmempool")).includes(signed.id),false);
        // Use actual Core MTP/sequence-lock enforcement, not the device clock.
        let time=(await node.rpc("getblockchaininfo")).mediantime;
        for(let i=0;i<12;i++){time+=512;await node.rpc("setmocktime",time+7200);await node.rpc("generatetoaddress",1,node.miner);}
        const alone=(await node.rpc("testmempoolaccept",[signed.hex]))[0];assert.equal(alone.allowed,false);
        assert.match(alone["reject-reason"],/min relay fee not met/);
        const accepted=await node.rpc("submitpackage",[signed.hex,childHex]);assert.equal(accepted.package_msg,"success",JSON.stringify(accepted));
        const repeated=await node.rpc("submitpackage",[signed.hex,childHex]);assert.equal(repeated.package_msg,"success");
        assert.equal((await node.rpc("getrawmempool")).filter((id:string)=>[signed.id,child.id].includes(id)).length,2);
        const block=(await node.rpc("generatetoaddress",1,node.miner))[0];
        const transactions=(await node.rpc("getblock",block)).tx;assert.ok(transactions.includes(signed.id)&&transactions.includes(child.id));
        assert.equal((await node.rpc("gettxout",signed.id,0)).value,0.0001);
        assert.equal(await node.rpc("gettxout",signed.id,1),"");
        Object.assign(result,{immatureRejected:true,zeroFeeParentRejected:true,packageAccepted:true,exactRepeatAccepted:true,
          parentAndChildConfirmed:true,corePolicyMs:+(performance.now()-before).toFixed(2)});
      }
      measurements.push(result);
    }finally{f.close();}
  }
  process.stdout.write(JSON.stringify({vectors,measurements,core:node?"29.2 isolated regtest":"not run",productionEnabled:false}));
}finally{await node?.close();}
