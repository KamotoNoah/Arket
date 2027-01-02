import {RequestAssembly} from "./service-request";
import {join,resolve} from "node:path";
import {
  CoordinatorChannel,openService,wrapServiceReply,serviceRequestDigest,replyToken,
  type ServiceRequest,type ServiceResponse,
} from "../src/service";
import {relayFixture} from "./relay-fixture";
import {getPublicKey} from "nostr-tools/pure";
import {rename} from "node:fs/promises";
import {spawn,execFile} from "node:child_process";
import {promisify} from "node:util";
import {createInterface} from "node:readline";
import {createServer,type ServerResponse} from "node:http";
import {once} from "node:events";
import {arkade,Extension,MultisigTapscript,SeedIdentity,SingleKey,Transaction,CSVMultisigTapscript,RestOperatorProvider,type Identity,type UnifiedHTLC,OnchainWallet,P2A,verifyTapscriptSignatures,deserializeExitPackage} from "@arkade-os/sdk";
import {withdrawalScript} from "../src/wallet/destination";
import {arkOnly} from "../src/wallet/ark";
import {finalizeExitTransaction} from "../src/wallet/escrow-exit";
import {pushClaim} from "@arkade-os/swap/protocol";
import {sha256} from "@noble/hashes/sha2.js";
import {schnorr} from "@noble/curves/secp256k1.js";
import {RawWitness} from "@scure/btc-signer/script.js";
import {hex,unhex} from "../src/protocol";
import type {SignedProof,Proof} from "@arkade-os/sdk";
import {arkFixtureInfo} from "./ark-fixture";

const binary=process.env.ARKET_BOARDING_FIXTURE ?? new URL("../../.local/boarding-fixture",import.meta.url).pathname;
const root=new URL("../../",import.meta.url).pathname;
let fixtureBuild:Promise<void>|undefined;
type TreeNode={Txid:string;Tx:string;Children:Record<string,string>};
type Reply={result?:Record<string,any>;trade?:import("../src/protocol").Trade;error?:string;url?:string;adminURL?:string;commitment?:string;tree?:TreeNode[];connectors?:TreeNode[];
  signatures?:Record<string,string>;raw?:string;txid?:string;pubkey?:string;nonces?:Record<string,string>};
const decode=(s:string)=>Transaction.fromPSBT(Uint8Array.from(Buffer.from(s,"base64")));
const encode=(tx:Transaction)=>Buffer.from(tx.toPSBT()).toString("base64");

// Check the input-specific operator tweaks here. The independent contracts/test
// suite executes the programs and verifies both owner approvals in Arkade.
function emulatorEntries(tx:Transaction){
  if(tx.outputsLength>=3&&Extension.isExtension(tx.getOutput(tx.outputsLength-2).script!))
    return Extension.fromTx(tx).getEmulatorPacket()?.entries;
}
export async function signFixtureTransfer(operator:SingleKey,arbiter:string,tx:Transaction,checkpoints:Transaction[],entries=emulatorEntries(tx)){
  if(!entries)return {tx:await operator.sign(tx),signed:await Promise.all(checkpoints.map(cp=>operator.sign(cp)))};
  const joint=tx.inputsLength>entries.length;
  const outputs=entries.length+2; // Maker outputs, emulator packet and anchor.
  if(checkpoints.length!==tx.inputsLength||![1,2].includes(entries.length)||tx.inputsLength<entries.length||
    (joint?![outputs+1,outputs+2].includes(tx.outputsLength):tx.outputsLength!==outputs))
    throw new Error("Unexpected pairing input count");
  if(entries.length===2){
    // Both permissions describe the same fill, even for a sale approved
    // under a different wallet key. Only the permit itself may differ.
    const [bond,sale]=entries.map(entry=>RawWitness.decode(entry.witness!));
    if(bond.length!==7||sale.length!==7||bond[4].length!==64||sale[4].length!==64||
      bond.some((value,i)=>i!==4&&hex(value)!==hex(sale[i])))throw new Error("Pairing approvals disagree");
  }
  const {Fn}=schnorr.Point,key=Fn.fromBytes(unhex(operator.toHex()));
  const even=(await operator.compressedPublicKey())[0]===3?Fn.neg(key):key;
  const signed:Transaction[]=[];
  for(const [i,entry] of entries.entries()){
    const cp=checkpoints[i],input=cp.getInput(0),spend=tx.getInput(i);
    const tweaked=arkade.computeArkadeScriptPublicKey(await operator.xOnlyPublicKey(),entry.script);
    const leaf=MultisigTapscript.encode({pubkeys:[unhex(arbiter),tweaked]}).script;
    // A shared sale may be output 1 beside a sibling offer's deposit.
    const sameParent=hex(input.txid!)===hex(checkpoints[0].getInput(0).txid!);
    if(entry.vin!==i||!entry.witness?.length||cp.id!==hex(spend.txid!)||
      (sameParent?input.index!==i:input.index!==0&&input.index!==1)||
      [input,spend].some(item=>hex(item.tapLeafScript![0][1].slice(0,-1))!==hex(leaf)))
      throw new Error("Unexpected sale checkpoint or covenant");
    verifyTapscriptSignatures(tx,i,[arbiter]);
    if(joint||input.tapScriptSig?.length)verifyTapscriptSignatures(cp,0,[arbiter]);
    const signer=SingleKey.fromPrivateKey(Fn.toBytes(Fn.add(even,Fn.fromBytes(arkade.arkadeScriptHash(entry.script)))));
    if(hex(await signer.xOnlyPublicKey())!==hex(tweaked))throw new Error("Unexpected sale signer");
    tx=await signer.sign(tx,[i]);
    signed.push(await signer.sign(cp,[0]));
  }
  // After the maker's delegated inputs, the taker's HD inputs must
  // already be signed on both transactions for a one-shot submission.
  for(let i=entries.length;i<tx.inputsLength;i++){
    const cp=checkpoints[i],leaf=cp.getInput(0).tapLeafScript![0][1];
    const keys=MultisigTapscript.decode(leaf.slice(0,-1)).params.pubkeys;
    if(cp.id!==hex(tx.getInput(i).txid!)||keys.length!==2||hex(keys[1])!==hex(await operator.xOnlyPublicKey())||
      hex(tx.getInput(i).tapLeafScript![0][1])!==hex(leaf))throw new Error("Unexpected joint taker input");
    verifyTapscriptSignatures(tx,i,[hex(keys[0])]);
    verifyTapscriptSignatures(cp,0,[hex(keys[0])]);
    tx=await operator.sign(tx,[i]);
    signed.push(await operator.sign(cp,[0]));
  }
  return {tx,signed};
}

// Only the operator and Bitcoin provider are simulated. The test harness serves
// the production application/API with real SQL writer locks and durable receipts.
export async function boardingFixture(options:{fundingLifetime?:number;executor?:boolean;webRoot?:string;recoveryRelays?:string[];operator?:SingleKey;
  marketConfigFile?:string;indexedFees?:boolean;
  /** Fixture-only business-clock shift in seconds (isolated tests only). */
  clockOffset?:number;extraServiceRelays?:string[];bitcoinDisputes?:boolean;telegram?:boolean;webPush?:boolean;
  verifyArkScripts?:boolean;
  oneShot?:boolean;
  afterArkFinalize?:(txid:string)=>void;
  signedSwapCheckpoint?:(script:string)=>boolean;
  beforeArkFinalize?:()=>Promise<void>;
  beforeVtxoRead?:(outpoints:string[])=>Promise<void|"empty">;
  onCoordinatorRead?:(outpoints:{Txid:string;VOut:number}[])=>void;
  bitcoinHandler?:(request:import("node:http").IncomingMessage,response:import("node:http").ServerResponse)=>Promise<boolean>}={}){
  // The suite runner prebuilds once. Direct SDK/test callers build on first
  // use and publish atomically when several processes share a checkout.
  if(!process.env.ARKET_BOARDING_FIXTURE){
    fixtureBuild??=promisify(execFile)("go",["build","-trimpath","-o",`${binary}.${process.pid}`,"./test/boarding-fixture"],{cwd:root+"server"})
      .then(()=>rename(`${binary}.${process.pid}`,binary)).catch(error=>{fixtureBuild=undefined;throw error;});
    await fixtureBuild;
  }
  // An isolated fixture can shift its business clock so a test obtains a
  // genuinely signed, already-elapsed payment window (never in production).
  const webRoot=resolve(root,options.webRoot||process.env.ARKET_TEST_WEB_ROOT||"web/dist");
  const fundingLifetime=options.fundingLifetime??604672;
  const clockOffset=options.clockOffset??process.env.ARKET_FIXTURE_CLOCK_OFFSET??"";
  const treasury=options.indexedFees?SeedIdentity.fromSeed(crypto.getRandomValues(new Uint8Array(64)),{isMainnet:false}).descriptor:"";
  const serviceRelay=await relayFixture();
  const config=options.marketConfigFile;
  const child=spawn(binary,config?[resolve(config)]:[],{cwd:root,stdio:["pipe","pipe","pipe"],
    env:{...process.env,ARKET_FIXTURE_TREASURY:treasury,
      ...(clockOffset?{ARKET_FIXTURE_CLOCK_OFFSET:String(clockOffset)}:{}),
      ...(config?{ARKET_PAYMENT_POLICY_FILE:"",ARKET_ESCROW_RESERVE_HOURS:"",ARKET_SWIFT_PROFILES:""}:{})}});
  child.stderr.resume();
  const replies:{resolve:(r:Reply)=>void;reject:(e:Error)=>void}[]=[];
  const lines=createInterface({input:child.stdout});
  lines.on("line",line=>{
    const reply=JSON.parse(line) as Reply,waiter=replies.shift();
    if(reply.error) waiter?.reject(new Error(reply.error));else waiter?.resolve(reply);
  });
  child.on("exit",()=>{for(const waiter of replies.splice(0))waiter.reject(new Error("fixture helper exited"));});
  const rpc=(request:Record<string,unknown>)=>new Promise<Reply>((resolve,reject)=>{
    replies.push({resolve,reject});child.stdin.write(JSON.stringify(request)+"\n");
  });
  const arbiterKey=crypto.getRandomValues(new Uint8Array(32)),serviceRecipient=getPublicKey(arbiterKey);
  const operator=options.operator??SingleKey.fromRandomBytes(),forfeit=SingleKey.fromRandomBytes(),signer="02"+hex(await operator.xOnlyPublicKey());
  const info={...arkFixtureInfo(),signerPubkey:signer,forfeitPubkey:"02"+hex(await forfeit.xOnlyPublicKey()),
    checkpointTapscript:hex(CSVMultisigTapscript.encode({pubkeys:[await forfeit.xOnlyPublicKey()],timelock:{type:"seconds",value:4096n}}).script)};
  const status={confirmed:true,block_height:100,block_time:Math.floor(Date.now()/1000)};
  const raw=new Map<string,{hex:string;outputs:number}>(),deposits=new Map<string,{txid:string;vout:number;value:number;status:typeof status;spent:boolean}[]>();
  // Outspends only needs the count. Decoding a large commitment on every
  // request or rehashing it per output blocks every service on this fixture.
  function recordBitcoin(tx:Transaction){
    const id=tx.id;
    raw.set(id,{hex:tx.hex,outputs:tx.outputsLength});
    return id;
  }
  const coins:{outpoint:{txid:string;vout:number};amount:string;script:string;commitmentTxids:string[];createdAt:string;expiresAt:string;
    isPreconfirmed:boolean;isSwept:boolean;isUnrolled:boolean;isSpent:boolean;spentBy:string;settledBy:string;arkTxid:string}[]=[];
  // Ark still allocates a connector to an expired contract coin until it is
  // swept. The indexer can already list that same coin as recoverable.
  const requiresForfeit=(coin:typeof coins[number])=>!coin.isSwept&&!coin.isUnrolled;
  const stream=new Set<ServerResponse>(),hints=new Set<ServerResponse>();
  const bitcoinRequests:string[]=[];
  const calls={register:0,confirm:0,nonces:0,signatures:0,finalize:0,abort:0,bitcoin:0,boardingProbes:0,maturity:0,vtxos:0,coordinatorVtxos:0,submitArk:0,inlineArk:0,finalizeArk:0,pendingArk:0,bitcoinBroadcast:0,unexpected:[] as string[],errors:[] as string[]};
  let medianTime=Math.floor(Date.now()/1000),maturityUnavailable=false,bitcoinUnavailable=false,lostBitcoin=false;
  let lostBitcoinTx:string|undefined;
  const bitcoinSpends=new Map<string,string>();
  let vtxoReadSkip=0,vtxoReadEntered:(()=>void)|undefined,vtxoReadScript:string|undefined;
  let vtxoReadGate:Promise<void>|undefined;
  let boardingReadGate:Promise<void>|undefined,boardingReadEntered:(()=>void)|undefined;
  let interruptArk:{phase:"submit"|"finalize";entered:()=>void}|undefined;
  let arkSubmitGate:Promise<void>|undefined,arkSubmitEntered:(()=>void)|undefined,arkSubmitAmount:number|undefined;
  const virtual=new Map<string,string>(),pending=new Map<string,{arkTxid:string;finalArkTx:string;signedCheckpointTxs:string[]}>();
  const arkTransactions=new Set<string>(),treeTransactions=new Set<string>();
  let dropArkSubmit=false,dropArkFinalize=false,hideArkPending=false;
  let quietHints=false;
  const hint=()=>{if(quietHints)return;for(const response of hints)response.write(`data: ${JSON.stringify({event:{txid:"",scripts:coins.map(coin=>coin.script),newVtxos:coins.filter(c=>!c.isSpent),spentVtxos:coins.filter(c=>c.isSpent)}})}\n\n`);};
  async function fundVirtual(script:Uint8Array,value:number,extraOutputs=0,signedRoot=false,anchorRoot=false){
    let tx=new Transaction({version:anchorRoot?3:2});
    if(signedRoot){
      const wallet=await OnchainWallet.create(operator,"mutinynet",arkOnly),parent=new Transaction({version:2});
      parent.addInput({txid:"01".repeat(32),index:raw.size});parent.addOutput({script:wallet.onchainP2TR.script!,amount:BigInt(value+(anchorRoot?0:1000))});
      tx.addInput({txid:recordBitcoin(parent),index:0,witnessUtxo:{script:wallet.onchainP2TR.script!,amount:BigInt(value+(anchorRoot?0:1000))},tapInternalKey:await operator.xOnlyPublicKey()});
    }else tx.addInput({txid:"01".repeat(32),index:raw.size});
    tx.addOutput({script,amount:BigInt(value)});
    // A large root exercises real saved-graph storage without copying wallet
    // data. Zero-value unrelated outputs do not change the funded test amount.
    for(let i=0;i<extraOutputs;i++)tx.addOutput({script:Uint8Array.from([0x51,0x20,...sha256(new TextEncoder().encode(`fixture root output ${i}`))]),amount:0n});
    if(anchorRoot)tx.addOutput(P2A);
    if(signedRoot){tx=await operator.sign(tx,[0]);tx.finalize();}
    const txid=recordBitcoin(tx),now=Math.floor(Date.now()/1000);
    coins.push({outpoint:{txid,vout:0},amount:String(value),script:hex(script),commitmentTxids:[txid],createdAt:String(now),
      expiresAt:String(now+fundingLifetime),isPreconfirmed:false,isSwept:false,isUnrolled:false,isSpent:false,spentBy:"",settledBy:"",arkTxid:""});
    hint();return txid;
  }
  const forfeitCounts:number[]=[];
  let batch:{id:string;intent:SignedProof<Proof.RegisterMessage>;swept:boolean;pubkey:string;serverPubkey:string;serverNonces:Record<string,string>;commitment:Transaction;tree:TreeNode[];connectors:TreeNode[];events:unknown[]}|undefined;
  const emit=(event:unknown)=>{batch?.events.push(event);for(const response of stream)response.write(`data: ${JSON.stringify(event)}\n\n`);};
  let dropFinalize=false, dropRegister=false, vtxoUnavailable=false, coordinatorVtxoUnavailable=false;
  let loseBatchStream=false,nextBatchExpiry=604672;
  async function deposit(address:string,value=42000){
    address=address.replace(/^bitcoin:/,"");
    const built=await rpc({Kind:"deposit",Address:address,Amount:value});
    if(recordBitcoin(Transaction.fromRaw(unhex(built.raw!)))!==built.txid)throw new Error("Bitcoin fixture deposit differs");
    const list=deposits.get(address)??[];list.push({txid:built.txid!,vout:0,value,status:{...status},spent:false});deposits.set(address,list);
    return list.at(-1)!;
  }
  function acceptBitcoin(encoded:string){
    const transaction=Transaction.fromRaw(Uint8Array.from(Buffer.from(encoded,"hex")));
    calls.bitcoinBroadcast++;
    const id=recordBitcoin(transaction);
    for(let i=0;i<transaction.inputsLength;i++){const input=transaction.getInput(i),point=`${hex(input.txid!)}:${input.index}`;
      if(bitcoinSpends.has(point)&&bitcoinSpends.get(point)!==id)throw new Error("Bitcoin fixture double spend");bitcoinSpends.set(point,id);
    }
    return id;
  }
  async function finishBatch(forfeits:string[],signedCommitmentTx?:string){
    if(!batch)throw new Error("fixture batch unavailable");
    const commitment=signedCommitmentTx?decode(signedCommitmentTx):batch.commitment.clone();
    if(commitment.id!==batch.commitment.id)throw new Error("fixture commitment differs");
    for(const encoded of forfeits){
      const forfeit=decode(encoded),input=forfeit.getInput(0),parent=hex(input.txid!);
      const coin=coins.find(c=>c.outpoint.txid===parent&&c.outpoint.vout===input.index);
      if(!coin)throw new Error("fixture settlement input differs");
      verifyTapscriptSignatures(forfeit,0,[],[signer.slice(2)],[0,0x81]);
      if(options.verifyArkScripts&&batch.intent.message.onchain_output_indexes.length){
        const result=await operator.sign(forfeit,[0]);
        verifyTapscriptSignatures(result,0,[signer.slice(2)],[],[0,0x81]);
        const funding=raw.get(parent)?.hex??decode(virtual.get(parent)!).hex;
        const connectorID=hex(result.getInput(1).txid!);
        const node=batch.connectors.find(node=>node.Txid===connectorID);
        if(!node)throw new Error("fixture settlement connector differs");
        const connector=decode(node.Tx);
        // The previous transaction commits its outputs independently of
        // its witness. This check executes the forfeit, not its ancestors.
        const connectorRaw=connector.unsignedTx;
        result.updateInput(1,{tapInternalKey:await operator.xOnlyPublicKey()});
        const witness=await operator.sign(result,[1]);witness.finalize();
        await rpc({Kind:"verify-ark-script",Proof:witness.hex,Values:{[parent]:funding,[connectorID]:hex(connectorRaw)}});
      }
      coin.isSpent=true;coin.settledBy=commitment.id;
    }
    const proof=decode(batch.intent.proof);
    for(let i=1;i<proof.inputsLength;i++){
      const input=proof.getInput(i),coin=coins.find(c=>c.outpoint.txid===hex(input.txid!)&&c.outpoint.vout===input.index&&!requiresForfeit(c));
      if(coin){coin.isSpent=true;coin.settledBy=commitment.id;}
      else if(batch.swept)throw new Error("autonomous recovery requires swept ordinary fixture inputs");
    }
    calls.finalize++;commitment.finalize();recordBitcoin(commitment);
    for(const list of deposits.values())for(const coin of list)if(Array.from({length:commitment.inputsLength},(_,i)=>commitment.getInput(i)).some(input=>hex(input.txid!)===coin.txid && input.index===coin.vout))coin.spent=true;
    for(const node of batch.tree.filter(node=>!Object.keys(node.Children).length)){
      const tx=decode(node.Tx);
      for(let vout=0;vout<tx.outputsLength;vout++){
        const output=tx.getOutput(vout);if(!output.amount)continue;
        const now=Math.floor(Date.now()/1000);
        coins.push({outpoint:{txid:tx.id,vout},amount:String(output.amount),script:hex(output.script!),commitmentTxids:[commitment.id],
          createdAt:String(now),expiresAt:String(now+nextBatchExpiry),isPreconfirmed:false,isSwept:false,isUnrolled:false,isSpent:false,spentBy:"",settledBy:"",arkTxid:""});
      }
    }
    nextBatchExpiry=604672;
    for(const node of batch.tree){virtual.set(node.Txid,node.Tx);treeTransactions.add(node.Txid);}
    for(const response of hints)response.write(`data: ${JSON.stringify({event:{txid:commitment.id,scripts:coins.map(coin=>coin.script),newVtxos:coins,spentVtxos:[]}})}\n\n`);
    emit({batchFinalized:{id:batch.id,commitmentTxid:commitment.id}});
    if(dropFinalize)throw new Error("fixture lost provider reply");
  }
  const server=createServer(async(request,response)=>{
    response.setHeader("Access-Control-Allow-Origin","*");response.setHeader("Access-Control-Allow-Headers","Content-Type");response.setHeader("Access-Control-Allow-Methods","GET,POST,OPTIONS");
    if(request.method==="OPTIONS"){response.statusCode=204;response.end();return;}
    const url=new URL(request.url!,"http://fixture.invalid");
    const body=async()=>{const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(chunk);return JSON.parse(Buffer.concat(chunks).toString());};
    const json=(value:unknown)=>{response.setHeader("Content-Type","application/json");response.end(JSON.stringify(value));};
    try {
      if(url.pathname==="/v1/batch/registerIntent"){
        const data=await body(),intent:SignedProof<Proof.RegisterMessage>={...data.intent,message:JSON.parse(data.intent.message)};
        const proof=decode(intent.proof),message=intent.message,indices=message.onchain_output_indexes;
        if(message.type!=="register"||proof.inputsLength<2)throw new Error("fixture registration differs");
        calls.register++;
        const points=Array.from({length:proof.inputsLength-1},(_,i)=>proof.getInput(i+1));
        const virtual=points.every(input=>coins.some(c=>c.outpoint.txid===hex(input.txid!)&&c.outpoint.vout===input.index));
        const withdrawal=indices.length>0;
        const outputs=Array.from({length:proof.outputsLength},(_,i)=>({index:i,...proof.getOutput(i)}));
        const offchainOutputs=outputs.filter(out=>out.amount && out.amount>0n&&!indices.includes(out.index)).map(out=>({Script:hex(out.script!),Amount:Number(out.amount!)}));
        const native=outputs.find(out=>indices.includes(out.index));
        const unsweptCount=points.filter(input=>coins.some(c=>c.outpoint.txid===hex(input.txid!)&&c.outpoint.vout===input.index&&requiresForfeit(c))).length;
        const sweep=CSVMultisigTapscript.encode({pubkeys:[await forfeit.xOnlyPublicKey()],timelock:{type:"seconds",value:604672n}}).script;
        const feeWallet=await OnchainWallet.create(operator,"mutinynet",arkOnly);
        const built=await rpc({Renewal:virtual&&!withdrawal,Withdrawal:withdrawal,ConnectorCount:virtual||withdrawal?unsweptCount:0,Outputs:offchainOutputs,NativeScript:native?hex(native.script!):undefined,NativeAmount:Number(native?.amount??0n),Signer:signer,FundingScript:hex(feeWallet.onchainP2TR.script!),Kind:"build",Proof:intent.proof,Pubkey:message.cosigners_public_keys[0],SweepScript:hex(sweep)});
        let commitment=decode(built.commitment!);
        for(let i=0;i<commitment.inputsLength;i++)commitment=await operator.sign(commitment,[i]);
        batch={id:proof.id,intent,swept:virtual&&unsweptCount===0,pubkey:message.cosigners_public_keys[0]??"",serverPubkey:built.pubkey!,serverNonces:built.nonces??{},commitment,tree:built.tree??[],connectors:built.connectors??[],events:[]};
        emit({batchStarted:{id:batch.id,intentIdHashes:[hex(sha256(new TextEncoder().encode(batch.id)))],batchExpiry:"604672"}});
        if(dropRegister)throw new Error("fixture lost registration reply");
        return json({intentId:batch.id});
      }
      if(url.pathname==="/v1/batch/deleteIntent"){
        const data=await body();
        if(JSON.parse(data.intent.message).type!=="delete")throw new Error("fixture cancellation differs");
        calls.abort++;
        return json({});
      }
      if(url.pathname==="/v1/batch/ack"){
        const {intentId}=await body();
        if(!batch||intentId!==batch.id)throw new Error("fixture intent differs");
        calls.confirm++;
        if(loseBatchStream){
          loseBatchStream=false;
          for(const response of stream)response.destroy();
          return json({});
        }
        for(const node of batch.tree)emit({treeTx:{id:batch.id,topic:[],batchIndex:0,txid:node.Txid,tx:node.Tx,children:node.Children}});
        for(const node of batch.connectors)emit({treeTx:{id:batch.id,topic:[],batchIndex:1,txid:node.Txid,tx:node.Tx,children:node.Children}});
        if(batch.tree.length)emit({treeSigningStarted:{id:batch.id,cosignersPubkeys:[batch.pubkey,batch.serverPubkey],unsignedCommitmentTx:encode(batch.commitment)}});
        else emit({batchFinalization:{id:batch.id,commitmentTx:encode(batch.commitment)}});
        return json({});
      }
      if(url.pathname==="/v1/batch/tree/submitNonces"){
        const {batchId,pubkey,treeNonces}=await body();
        if(!batch||batchId!==batch.id)throw new Error("fixture batch differs");
        calls.nonces++;await rpc({Kind:"nonces",Pubkey:pubkey,Values:treeNonces});
        for(const [txid,nonce]of Object.entries(treeNonces))emit({treeNonces:{id:batch.id,topic:[],txid,nonces:{[batch.pubkey.slice(2)]:nonce,[batch.serverPubkey.slice(2)]:batch.serverNonces[txid]}}});
        return json({});
      }
      if(url.pathname==="/v1/batch/tree/submitSignatures"){
        const {batchId,pubkey,treeSignatures}=await body();
        if(!batch||batchId!==batch.id)throw new Error("fixture batch differs");
        calls.signatures++;const signed=await rpc({Kind:"signatures",Pubkey:pubkey,Values:treeSignatures});
        for(const [txid,signature]of Object.entries(signed.signatures!)){
          const node=batch.tree.find(node=>node.Txid===txid)!,tx=decode(node.Tx);
          tx.updateInput(0,{tapKeySig:Uint8Array.from(Buffer.from(signature,"hex"))});node.Tx=encode(tx);
          emit({treeSignature:{id:batch.id,topic:[],batchIndex:0,txid,signature}});
        }
        emit({batchFinalization:{id:batch.id,commitmentTx:encode(batch.commitment)}});
        // A swept-only recovery needs no user forfeits. After accepted MuSig
        // partials the operator can finish without another client submission.
        if(batch.swept)await finishBatch([]);
        return json({});
      }
      if(url.pathname==="/v1/batch/submitForfeitTxs"){
        const {signedForfeitTxs=[],signedCommitmentTx}=await body();
        forfeitCounts.push(signedForfeitTxs.length);
        await finishBatch(signedForfeitTxs,signedCommitmentTx);
        return json({});
      }
      if(url.pathname==="/v1/intent"&&url.searchParams.has("txid")){
        if(batch&&url.searchParams.get("txid")===batch.id)
          return json({intents:[{intentId:batch.id,proof:batch.intent.proof,message:JSON.stringify(batch.intent.message)}]});
        response.statusCode=404;
        return json({code:5,message:"fixture: no matching intent"});
      }
      if(url.pathname==="/v1/tx/submit"||url.pathname==="/v1/tx/finalize"){
        const data=await body();
        if(interruptArk&&url.pathname==="/v1/tx/"+interruptArk.phase){
          interruptArk.entered();
          interruptArk=undefined;
          return response.destroy();
        }
        let inline=false;
        if(url.pathname==="/v1/tx/submit"){
          calls.submitArk++;
          if(arkSubmitGate&&(!arkSubmitAmount||Array.from({length:decode(data.signedArkTx).outputsLength},(_,i)=>decode(data.signedArkTx).getOutput(i).amount).includes(BigInt(arkSubmitAmount)))){arkSubmitEntered?.();await arkSubmitGate;}
          const submitted=decode(data.signedArkTx),entries=emulatorEntries(submitted);
          const joint=entries&&submitted.inputsLength>entries.length;
          const checkpoints:Transaction[]=data.checkpointTxs.map((value:string)=>{
            const checkpoint=decode(value);
            const input=checkpoint.getInput(0);
            if(input.tapScriptSig?.length){
              const swap=input.witnessUtxo&&options.signedSwapCheckpoint?.(hex(input.witnessUtxo.script));
              if(!swap){
                const leaves=input.tapLeafScript;
                const keys=leaves?.length===1?MultisigTapscript.decode(leaves[0][1].slice(0,-1)).params.pubkeys:[];
                if(keys.length!==2||input.tapScriptSig.length!==1)throw new Error("Payout signatures must wait for finalization");
                verifyTapscriptSignatures(checkpoint,0,[hex(keys[0])]);
              }
              if(swap||!options.oneShot&&!joint)checkpoint.updateInput(0,{tapScriptSig:undefined},true);
            }
            return checkpoint;
          });
          const {tx,signed}=await signFixtureTransfer(operator,serviceRecipient,submitted,checkpoints,entries);
          // The public provider may return checkpoints in any order. Exercise
          // transaction-identity matching through the real coordinator route.
          const result={arkTxid:tx.id,finalArkTx:encode(tx),signedCheckpointTxs:signed.map(encode).reverse()};
          pending.set(tx.id,result);virtual.set(tx.id,result.finalArkTx);arkTransactions.add(tx.id);
          inline=checkpoints.every(cp=>cp.getInput(0).tapScriptSig?.length);
          if(!inline){
            if(dropArkSubmit){dropArkSubmit=false;throw new Error("fixture lost Ark submit reply");}
            return json(result);
          }
          data.arkTxid=tx.id;
          data.finalCheckpointTxs=result.signedCheckpointTxs;
        }
        if(options.beforeArkFinalize)await options.beforeArkFinalize();
        if(inline)calls.inlineArk++;else calls.finalizeArk++;
        const result=pending.get(data.arkTxid);
        if(!result)throw new Error("missing pending Ark claim");
        const tx=decode(result.finalArkTx),now=Math.floor(Date.now()/1000);
        if(options.verifyArkScripts){
          const expected=new Set(result.signedCheckpointTxs.map(cp=>decode(cp).id)),roots:Record<string,string>={};
          for(const encoded of data.finalCheckpointTxs){
            const cp=decode(encoded),input=cp.getInput(0),parent=hex(input.txid!);
            const coin=coins.find(c=>c.outpoint.txid===parent&&c.outpoint.vout===input.index);
            if(!expected.delete(cp.id)||!coin||coin.isSpent)throw new Error("Ark checkpoint was not pending or its input was already spent");
            finalizeExitTransaction(cp);
            await rpc({Kind:"verify-ark-script",Proof:cp.hex,Values:{[parent]:raw.get(parent)?.hex??decode(virtual.get(parent)!).hex}});
            roots[cp.id]=cp.hex;
          }
          if(expected.size)throw new Error("Ark finalization omitted a checkpoint");
          finalizeExitTransaction(tx);
          await rpc({Kind:"verify-ark-script",Proof:tx.hex,Values:roots});
        }
        for(const cp of data.finalCheckpointTxs){
          const checkpoint=decode(cp),input=checkpoint.getInput(0);virtual.set(checkpoint.id,cp);
          const coin=coins.find(c=>c.outpoint.txid===hex(input.txid!) && c.outpoint.vout===input.index);
          if(!coin)throw new Error("missing exact claim input");coin.isSpent=true;coin.spentBy=checkpoint.id;coin.arkTxid=tx.id;
        }
        for(let vout=0;vout<tx.outputsLength;vout++){
          const output=tx.getOutput(vout);if(!output.amount)continue;
          coins.push({outpoint:{txid:tx.id,vout},amount:String(output.amount),script:hex(output.script!),commitmentTxids:[],createdAt:String(now),
            // arkTxid identifies the transaction SPENDING this output, not
            // its origin. An unspent output has no spend transaction yet.
            expiresAt:String(now+fundingLifetime),isPreconfirmed:true,isSwept:false,isUnrolled:false,isSpent:false,spentBy:"",settledBy:"",arkTxid:""});
        }
        options.afterArkFinalize?.(tx.id);
        pending.delete(tx.id);hint();
        if(inline){
          if(dropArkSubmit){dropArkSubmit=false;throw new Error("fixture lost Ark submit reply");}
          return json(result);
        }
        if(dropArkFinalize){dropArkFinalize=false;throw new Error("fixture lost Ark finalize reply");}
        return json({});
      }
      if(url.pathname==="/fixture/virtual"){const data=await body();return json({Txs:data.ids.flatMap((id:string)=>virtual.has(id)?[virtual.get(id)]:[])});}
      if(url.pathname==="/v1/indexer/virtualTxs")return json({txs:url.searchParams.getAll("txids").flatMap(id=>virtual.has(id)?[virtual.get(id)]:[])});
      if(url.pathname.endsWith("/chain")){
        const id=url.pathname.split("/").at(-3)!;
        // Unpublishing a Bitcoin transaction does not erase the operator's
        // known commitment identity. Capture still needs its real raw bytes.
        const root=(txid:string)=>raw.has(txid)||coins.some(coin=>coin.commitmentTxids.includes(txid));
        if(root(id))return json({chain:[{txid:id,type:"INDEXER_CHAINED_TX_TYPE_COMMITMENT",spends:[],expiresAt:"0"}]});
        if(virtual.has(id)){
          // Serve the public indexer graph for real SDK transfers. Receiver
          // exit capture has no sender callback or preinstalled recovery data.
          const chain=new Map<string,{txid:string;type:string;spends:string[];expiresAt:string}>();
          const visit=(txid:string)=>{
            if(chain.has(txid))return;
            if(root(txid)){chain.set(txid,{txid,type:"INDEXER_CHAINED_TX_TYPE_COMMITMENT",spends:[],expiresAt:"0"});return;}
            const encoded=virtual.get(txid);if(!encoded)throw new Error("fixture graph parent missing");
            const tx=decode(encoded),spends=Array.from({length:tx.inputsLength},(_,i)=>hex(tx.getInput(i).txid!));
            chain.set(txid,{txid,type:arkTransactions.has(txid)?"INDEXER_CHAINED_TX_TYPE_ARK":treeTransactions.has(txid)?"INDEXER_CHAINED_TX_TYPE_TREE":"INDEXER_CHAINED_TX_TYPE_CHECKPOINT",spends,expiresAt:"0"});
            spends.forEach(visit);
          };
          visit(id);return json({chain:[...chain.values()]});
        }
      }
      if(url.pathname.includes("pending") && request.method==="POST"){
        calls.pendingArk++;
        if(hideArkPending||!pending.size)return json({pendingTxs:[]});
        const data=await body(),proof=decode((data.intent??data).proof);
        const point=(tx:Transaction,i:number)=>{const input=tx.getInput(i);return `${hex(input.txid!)}:${input.index}`;};
        const wanted=new Set(Array.from({length:proof.inputsLength-1},(_,i)=>point(proof,i+1)));
        return json({pendingTxs:[...pending.values()].filter(tx=>
          tx.signedCheckpointTxs.some(cp=>wanted.has(point(decode(cp),0))))});
      }
      if(url.pathname==="/v1/info")return json(info);
      if(url.pathname==="/v1/batch/events"){
        response.setHeader("Content-Type","text/event-stream");response.setHeader("Cache-Control","no-store");
        response.write(`data: ${JSON.stringify({streamStarted:{id:"fixture"}})}\n\n`);stream.add(response);
        if(batch && url.searchParams.getAll("topics").includes(batch.pubkey))for(const event of batch.events)response.write(`data: ${JSON.stringify(event)}\n\n`);
        request.on("close",()=>stream.delete(response));return;
      }
      if(url.pathname==="/v1/indexer/vtxos"){
        if(options.beforeVtxoRead&&await options.beforeVtxoRead(url.searchParams.getAll("outpoints"))==="empty")
          return json({vtxos:[]});
        if(vtxoReadGate && (!vtxoReadScript || url.searchParams.getAll("scripts").includes(vtxoReadScript))){
          if(vtxoReadSkip>0)vtxoReadSkip--;
          else{
            const gate=vtxoReadGate,entered=vtxoReadEntered;
            vtxoReadGate=undefined;vtxoReadEntered=undefined;entered?.();await gate;
          }
        }
        calls.vtxos++;if(vtxoUnavailable){response.statusCode=503;return response.end("private fixture provider detail");}
        return json({vtxos:coins.filter(coin=>{
          const matches=url.searchParams.getAll("scripts").includes(coin.script)||
            url.searchParams.getAll("outpoints").includes(`${coin.outpoint.txid}:${coin.outpoint.vout}`);
          if(!matches||!options.signedSwapCheckpoint?.(coin.script))return matches;
          const expired=Number(coin.expiresAt)<=Math.floor(Date.now()/1000);
          if(url.searchParams.get("spendableOnly")==="true")return !coin.isSpent&&!coin.isSwept&&!expired;
          if(url.searchParams.get("spentOnly")==="true")return coin.isSpent;
          if(url.searchParams.get("recoverableOnly")==="true")return !coin.isSpent&&(coin.isSwept||expired);
          return true;
        })});
      }
      if(url.pathname==="/fixture/vtxos"){
        calls.coordinatorVtxos++;if(vtxoUnavailable||coordinatorVtxoUnavailable){response.statusCode=503;return response.end("private fixture provider detail");}
        const query=await body();
        options.onCoordinatorRead?.(query.Outpoints??[]);
        return json({Vtxos:coins.filter(coin=>query.Scripts?.includes(coin.script) || query.Outpoints?.some((point:{Txid:string;VOut:number})=>point.Txid===coin.outpoint.txid && point.VOut===coin.outpoint.vout)).map(coin=>({Txid:coin.outpoint.txid,VOut:coin.outpoint.vout,Amount:Number(coin.amount),ExpiresAt:new Date(Number(coin.expiresAt)*1000).toISOString(),Script:coin.script,CommitmentTxids:coin.commitmentTxids,SettledBy:coin.settledBy,Spent:coin.isSpent,SpentBy:coin.spentBy,ArkTxid:coin.arkTxid,Swept:coin.isSwept,Unrolled:coin.isUnrolled}))});
      }
      if(url.pathname==="/v1/indexer/script/subscribe")return json({subscriptionId:"fixture"});
      if(url.pathname==="/v1/indexer/script/unsubscribe")return json({});
      if(url.pathname.includes("subscription")){
        response.setHeader("Content-Type","text/event-stream");response.flushHeaders();hints.add(response);request.on("close",()=>hints.delete(response));return;
      }
      if(url.pathname.startsWith("/api/")){
        calls.bitcoin++;bitcoinRequests.push(request.method+" "+url.pathname);
        if(options.bitcoinHandler&&await options.bitcoinHandler(request,response))return;
        if(bitcoinUnavailable){response.statusCode=503;return response.end("Bitcoin fixture outage");}
        if(url.pathname==="/api/fee-estimates")return json({"1":1});
        if(url.pathname==="/api/block-height/99")return response.end("02".repeat(32));
        if(url.pathname==="/api/block-height/100")return response.end("03".repeat(32));
        if(url.pathname.startsWith("/api/block/")){
          const tip=url.pathname.endsWith("03".repeat(32));
          return json({height:tip?100:99,previousblockhash:"02".repeat(32),mediantime:tip?medianTime:status.block_time-512,timestamp:status.block_time});
        }
        if(url.pathname==="/api/tx"&&request.method==="POST"){
          const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(chunk);const id=acceptBitcoin(Buffer.concat(chunks).toString());
          if(lostBitcoin&&(!lostBitcoinTx||lostBitcoinTx===id)){lostBitcoin=false;throw new Error("Bitcoin fixture lost accepted reply");}return response.end(id);
        }
        if(url.pathname==="/api/txs/package"&&request.method==="POST"){
          const values=await body();if(!Array.isArray(values)||values.length!==2)throw new Error("fixture expects a parent and fee child");
          for(const value of values)acceptBitcoin(value);
          if(lostBitcoin&&(!lostBitcoinTx||values.some(value=>Transaction.fromRaw(Uint8Array.from(Buffer.from(value,"hex"))).id===lostBitcoinTx))){lostBitcoin=false;throw new Error("Bitcoin fixture lost accepted package reply");}return json({package_msg:"success"});
        }
        const spends=/^\/api\/tx\/([0-9a-f]{64})\/outspends$/.exec(url.pathname);
        if(spends&&raw.has(spends[1])){
          const id=spends[1];
          return json(Array.from({length:raw.get(id)!.outputs},(_,i)=>{
            const txid=bitcoinSpends.get(`${id}:${i}`);
            return {spent:txid!==undefined,txid};
          }));
        }
        if(url.pathname==="/api/blocks"){
          calls.maturity++;if(maturityUnavailable){response.statusCode=503;return response.end("fixture unavailable");}
          return json([{id:"03".repeat(32),height:100,mediantime:medianTime,timestamp:medianTime+7200}]);
        }
        const match=/^\/api\/address\/([^/]+)\/utxo$/.exec(url.pathname);
        if(match)calls.boardingProbes++;
        if(match&&boardingReadGate){boardingReadEntered?.();await boardingReadGate;}
        if(match)return json((deposits.get(match[1])??[]).filter(coin=>!coin.spent&&!bitcoinSpends.has(`${coin.txid}:${coin.vout}`)).map(({spent,...coin})=>coin));
        if(url.pathname.endsWith("/txs"))return json([]);
        const tx=/^\/api\/tx\/([0-9a-f]{64})(\/hex|\/status)?$/.exec(url.pathname);
        if(tx && raw.has(tx[1])){
          if(tx[2]==="/hex")return response.end(raw.get(tx[1])!.hex);
          const depositStatus=[...deposits.values()].flat().find(coin=>coin.txid===tx[1])?.status??status;
          const txStatus={...depositStatus,...depositStatus.confirmed?{block_hash:"03".repeat(32)}:{}};
          return json(tx[2]==="/status"?txStatus:{status:txStatus});
        }
        if(url.pathname.startsWith("/api/tx/")){response.statusCode=404;return response.end("not found");}
      }
      calls.unexpected.push(url.pathname);response.statusCode=404;response.end("fixture unavailable");
    }catch(error){calls.errors.push(error instanceof Error?error.message.replace(/[A-Za-z0-9+/]{30,}={0,2}/g,"<data>"):"fixture failure");response.statusCode=503;response.end("fixture interrupted");}
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const endpoint=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
  try {
    // Optional backups are offline loopback endpoints unless the case supplies
    // its own relays. Fresh fixture records must never reach public backups.
    const ready=await rpc({Kind:"serve",Endpoint:endpoint,Signer:signer,Script:info.checkpointTapscript,Key:hex(arbiterKey),WebRoot:webRoot,RecoveryRelays:options.recoveryRelays??["ws://127.0.0.1:1","ws://127.0.0.1:2"],ServiceRelays:[serviceRelay.url,...options.extraServiceRelays??[]],Executor:options.executor===true,BitcoinDisputes:options.bitcoinDisputes===true,Telegram:options.telegram===true,WebPush:options.webPush===true});
    let closed=false;
    const assembly=new RequestAssembly(),activeRequests=new Map<string,ServiceRequest>();
    const serviceCalls:{operation:string;action?:string;trade?:string;command?:string;takePhase?:string}[]=[];
    const serviceHooks=new Set<(request:ServiceRequest,phase:"request"|"reply"|"delivered")=>Promise<boolean|void>>();
    serviceRelay.beforeMessage=async message=>{
      if(closed)return false;
      if(message[0]!=="EVENT")return;const event=message[1] as import("nostr-tools/pure").Event;
      // Replies are addressed to the client. The relay still verifies them,
      // but the fixture only needs their reply token to dispatch its hooks.
      const opened=event.tags.some(tag=>tag[0]==="p"&&tag[1]===serviceRecipient)?openService(event,arbiterKey):undefined;
      if(opened){const request=assembly.add(opened.author,opened.part);if(!request)return;
        for(const [id,old]of activeRequests)if(old.expires<Date.now()/1000)activeRequests.delete(id);
        if(activeRequests.size>=1024||[...activeRequests.values()].reduce((n,r)=>n+r.payload.length,request.payload.length)>32*1024*1024)throw new Error("Fixture request budget exceeded");activeRequests.set(replyToken(request.id,0),request);
        const payload=JSON.parse(request.payload);
        const command=payload.command??payload.signed?.command??payload.preparation?.command??payload.completion?.command;
        serviceCalls.push({operation:request.operation,action:command?.action,trade:command?.trade_id,command:command?.command_id,
          ...(request.operation==="take"?{takePhase:payload.phase}:{})});
        for(const hook of serviceHooks)if(await hook(request,"request")===false)return false;
      }
      const id=event.tags.find(tag=>tag[0]==="X")?.[1];
      const request=id?activeRequests.get(id):undefined;
      if(request){for(const hook of serviceHooks)if(await hook(request,"reply")===false)return false;for(const hook of serviceHooks)await hook(request,"delivered");}
    };
    return {webFile:(name:string)=>join(webRoot,name),serviceRelay,serviceCalls,loseServiceAcks(value=true){serviceRelay.loseAcks=value;},pauseService:()=>rpc({Kind:"pause-service"}),resumeService:()=>rpc({Kind:"resume-service"}),disconnectServiceRelay:()=>serviceRelay.disconnect(),commandResult:async(command:unknown)=>(await rpc({Kind:"inspect-command",Command:command})).result!,async fulfillService(request:ServiceRequest,status:number,payload:unknown){const response:ServiceResponse={protocol:"arket.service.v1",network:"mutinynet",service:request.service,id:request.id,operation:request.operation,digest:serviceRequestDigest(request),status,payload:JSON.stringify(payload)};for(const event of wrapServiceReply(response,arbiterKey,request.reply))serviceRelay.publish(event);},waitCommand(action:string){return new Promise<ServiceRequest>(resolve=>{const hook=async(request:ServiceRequest,phase:"request"|"reply"|"delivered")=>{if(phase==="reply"&&request.operation==="command"&&JSON.parse(request.payload).command.action===action){serviceHooks.delete(hook);resolve(request);}};serviceHooks.add(hook);});},serviceHook(hook:(request:ServiceRequest,phase:"request"|"reply"|"delivered")=>Promise<boolean|void>){serviceHooks.add(hook);return ()=>serviceHooks.delete(hook);},configuration:async()=>{const channel=new CoordinatorChannel(await(await fetch(ready.url!+"/service.json")).json());try{const config=await channel.call<import("../src/api.gen").components["schemas"]["WalletNetwork"]>("configuration");if(!config.feeAddress||!config.arbiter)throw new Error("Fixture financial configuration unavailable");return {...config,feeAddress:config.feeAddress,arbiter:config.arbiter};}finally{channel.close();}},trade:async(id:string)=>(await rpc({Kind:"inspect-trade",ID:id})).trade!,bitcoinURL:endpoint+"/api",arbiterKey,url:ready.url!,adminURL:ready.adminURL!,calls,bitcoinRequests,get registration(){return batch?.intent;},forfeitCounts,coins,info,fundVirtual,hint,quietHints:(value:boolean)=>{quietHints=value;},
      vtxoOutage(value:boolean){vtxoUnavailable=value;},
      coordinatorVtxoOutage(value:boolean){coordinatorVtxoUnavailable=value;},
      async arkPreflightOutage(value:boolean){await rpc({Kind:value?"pause-ark":"resume-ark"});},
      interruptNextArkRequest(phase:"submit"|"finalize"){
        return new Promise<void>(entered=>{interruptArk={phase,entered};});
      },
      holdArkSubmit(amount?:number){
        arkSubmitAmount=amount;
        const entered=new Promise<void>(resolve=>{arkSubmitEntered=resolve;});
        let release!:()=>void;arkSubmitGate=new Promise<void>(resolve=>{release=resolve;});
        return {entered,release(){arkSubmitGate=undefined;arkSubmitEntered=undefined;arkSubmitAmount=undefined;release();}};
      },
      holdBoardingReads(){
        const entered=new Promise<void>(resolve=>{boardingReadEntered=resolve;});
        let release!:()=>void;boardingReadGate=new Promise<void>(resolve=>{release=resolve;});
        return {entered,release(){boardingReadGate=undefined;boardingReadEntered=undefined;release();}};
      },
      holdVtxoReadAfter(skip:number,script?:string){
        vtxoReadSkip=skip;const entered=new Promise<void>(resolve=>{vtxoReadEntered=resolve;});
        vtxoReadScript=script;
        let releaseGate!:()=>void;
        vtxoReadGate=new Promise(resolve=>{releaseGate=resolve;});
        return {entered,release:releaseGate};
      },
      bitcoinOutage(value:boolean){bitcoinUnavailable=value;},loseBitcoinReply(id?:string){lostBitcoin=true;lostBitcoinTx=id;},spendBitcoin(point:string){bitcoinSpends.set(point,"ff".repeat(32));},
      unpublishBitcoin(id:string){
        const saved=raw.get(id);raw.delete(id);
        return ()=>{if(saved)raw.set(id,saved);};
      },
      maturity(time:number,unavailable=false){medianTime=time;maturityUnavailable=unavailable;},
      async claimVirtual(script:ReturnType<typeof UnifiedHTLC.script>,receiver:Identity,preimage:Uint8Array,expectedAmount=10000){
        const {receiverScript,minClaimSat}=script.args;
        if(!(receiverScript instanceof Uint8Array)||receiverScript.length!==32||minClaimSat!==BigInt(expectedAmount))
          throw Error("The fixture claim differs from the unified HTLC");
        return pushClaim(new RestOperatorProvider(endpoint),
          {oneShot:false,contract:script,receiver,preimage,expectedAmount,destinationPkScript:new Uint8Array([0x51,0x20,...receiverScript]),
            vtxos:coins.filter(c=>c.script===hex(script.pkScript)&&!c.isSpent).map(c=>({txid:c.outpoint.txid,vout:c.outpoint.vout,value:Number(c.amount),recoverable:false}))});
      },
      loseArkSubmitReply(){dropArkSubmit=true;},loseArkFinalizeReply(){dropArkFinalize=true;},
      hideArkPending(value:boolean){hideArkPending=value;},
      deposit,
      reverseDeposits(address:string){
        const list=deposits.get(address.replace(/^bitcoin:/,""));
        if(!list||list.length<2)throw new Error("Expected at least two deposits to reorder");
        list.reverse();
      },
      indexBitcoinPayout(address:string,txid:string){
        const encoded=raw.get(txid)?.hex;if(!encoded)throw new Error("Bitcoin payout is not published");
        const tx=Transaction.fromRaw(Uint8Array.from(Buffer.from(encoded,"hex"))),script=withdrawalScript(address);
        const list=deposits.get(address)??[];
        for(let vout=0;vout<tx.outputsLength;vout++){
          const out=tx.getOutput(vout);if(!out.amount||hex(out.script!)!==script)continue;
          if(!list.some(coin=>coin.txid===txid&&coin.vout===vout))list.push({txid,vout,value:Number(out.amount),status:{...status},spent:false});
        }
        if(!list.length)throw new Error("No exact Bitcoin payout to this address");
        deposits.set(address,list);
      },
      async startTelegram(token:string){return (await rpc({Kind:"telegram-start",Key:token})).result!.text as string;},
      async expireSessions(){return (await rpc({Kind:"expire-sessions"})).result?.expired as number;},
      async expireWriter(key:string,scope?:{trade_id:string;generation:string}){await rpc({Kind:"expire",Key:key,...(scope?{Writer:{key,scope}}:{})});},
      indexExitGraph(material:import("../src/wallet/exit").ExitMaterial){
        for(const encoded of Object.values(material.roots))recordBitcoin(Transaction.fromRaw(unhex(encoded)));
        for(const step of deserializeExitPackage(material.package).steps)if(step.kind==="bump"){
          const tx=Transaction.fromRaw(Uint8Array.from(Buffer.from(step.parentHex,"hex")));virtual.set(tx.id,encode(tx));
        }
      },
      async installTrade(trade:import("../src/protocol").Trade,options:{fundOutputs?:boolean}={}){
        await rpc({Kind:"trade",Trade:trade});
        if(options.fundOutputs===false)return;
        const now=Math.floor(Date.now()/1000);
        for(const lock of JSON.parse(trade.details!).locks)coins.push({outpoint:{txid:lock.txid,vout:lock.vout},amount:String(lock.value),script:lock.script,
          commitmentTxids:[],createdAt:String(now),expiresAt:String(now+fundingLifetime),isPreconfirmed:true,isSwept:false,isUnrolled:false,isSpent:false,spentBy:"",settledBy:"",arkTxid:""});
      },
      async recentTrades(ids:string[],account:string){return (await rpc({Kind:"recent-trades",Key:account,Values:Object.fromEntries(ids.map(id=>[id,"closed"]))})).result as unknown as import("../src/protocol").Snapshot;},
      loseFinalizeReply(value:boolean){dropFinalize=value;},
      loseRegisterReply(value:boolean){dropRegister=value;},
      loseBatchStream(){loseBatchStream=true;},
      async expireOffer(id:string){await rpc({Kind:"expire-offer",ID:id});},
      async monitorEscrow(id?:string,expiresAt?:number){await rpc({Kind:"monitor-escrow",ID:id,Amount:expiresAt});},
      setNextBatchExpiry(seconds:number){nextBatchExpiry=seconds;},
      async close(){closed=true;await rpc({Kind:"close"});await serviceRelay.close();arbiterKey.fill(0);for(const response of [...stream,...hints])response.destroy();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));child.kill();lines.close();},
    };
  }catch(error){await serviceRelay.close();server.closeAllConnections();server.close();child.kill();lines.close();throw error;}
}


// Fixture-only request attribution. Unique paths stay local; diagnostics contain
// counts, never addresses, transaction IDs or financial payloads.
export function bitcoinRequestCounts(requests:readonly string[]){
 const groups=new Map<string,{requests:number;paths:Set<string>}>();
 for(const request of requests){
  const path=request.slice(request.indexOf(" ")+1);
  const kind=/\/address\/[^/]+$/.test(path)?"addressPolls":path.endsWith("/utxo")?"boardingUtxoReads":
    /\/(?:v1\/)?blocks(?:\/tip\/[^/]+)?$/.test(path)?"maintenanceTipReads":path.endsWith("/hex")?"rawTransactions":
    path.endsWith("/status")?"transactionStatuses":path.endsWith("/outspends")?"outspends":/\/tx\/[^/]+$/.test(path)?"fullTransactions":"otherBitcoin";
  const group=groups.get(kind)??{requests:0,paths:new Set<string>()};group.requests++;group.paths.add(request);groups.set(kind,group);
 }
 return Object.fromEntries([...groups].map(([kind,group])=>[kind,{requests:group.requests,distinct:group.paths.size,repeated:group.requests-group.paths.size}]));
}
