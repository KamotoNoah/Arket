import {join,resolve} from "node:path";
import {serviceRequestDigest} from "../src/service";
import {openService,wrapService,ServiceAssembly,replyToken,type ServiceRequest,type ServiceResponse} from "../src/service";
import {relayFixture} from "./relay-fixture";
import {getPublicKey} from "nostr-tools/pure";
import {rename} from "node:fs/promises";
import {spawn,execFile} from "node:child_process";
import {promisify} from "node:util";
import {createInterface} from "node:readline";
import {createServer,type ServerResponse} from "node:http";
import {once} from "node:events";
import {SingleKey,Transaction,CSVMultisigTapscript,RestArkProvider,type Identity,type UnifiedHTLC,OnchainWallet,P2A,verifyTapscriptSignatures,deserializeExitPackage} from "@arkade-os/sdk";
import {withdrawalScript} from "../src/wallet/destination";
import {arkOnly} from "../src/wallet/ark";
import {finalizeExitTransaction} from "../src/wallet/escrow-exit";
import {pushClaim} from "@arkade-os/swap/protocol";
import {sha256} from "@noble/hashes/sha2.js";
import {hex} from "../src/protocol";
import type {BatchRequest} from "../src/wallet/boarding";
import {arkFixtureInfo} from "./ark-fixture";

const binary=process.env.ARKET_BOARDING_FIXTURE ?? new URL("../../.local/boarding-fixture",import.meta.url).pathname;
const root=new URL("../../",import.meta.url).pathname;
let fixtureBuild:Promise<void>|undefined;
type TreeNode={Txid:string;Tx:string;Children:Record<string,string>};
type Reply={result?:Record<string,any>;trade?:import("../src/protocol").Trade;error?:string;url?:string;commitment?:string;tree?:TreeNode[];connectors?:TreeNode[];
  signatures?:Record<string,string>;raw?:string;txid?:string;pubkey?:string;nonces?:Record<string,string>};
const decode=(s:string)=>Transaction.fromPSBT(Uint8Array.from(Buffer.from(s,"base64")));
const encode=(tx:Transaction)=>Buffer.from(tx.toPSBT()).toString("base64");

// Only the operator and Bitcoin provider are simulated. The test harness serves
// the production application/API with real SQL writer locks and durable receipts.
export async function boardingFixture(options:{fundingLifetime?:number;executor?:boolean;webRoot?:string;recoveryRelays?:string[];autonomousSweptRecovery?:boolean;operator?:SingleKey;
  marketConfigFile?:string;
  /** Fixture-only business-clock shift in seconds (isolated tests only). */
  clockOffset?:number;extraServiceRelays?:string[];bitcoinDisputes?:boolean;telegram?:boolean;
  verifyArkScripts?:boolean;
  signedSwapCheckpoint?:(script:string)=>boolean;
  beforeArkFinalize?:()=>Promise<void>;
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
  const serviceRelay=await relayFixture();
  const config=options.marketConfigFile;
  const child=spawn(binary,config?[resolve(config)]:[],{cwd:root,stdio:["pipe","pipe","pipe"],
    env:{...process.env,...(clockOffset?{ARKET_FIXTURE_CLOCK_OFFSET:String(clockOffset)}:{}),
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
  const operator=options.operator??SingleKey.fromRandomBytes(),forfeit=SingleKey.fromRandomBytes(),signer="02"+hex(await operator.xOnlyPublicKey());
  const info={...arkFixtureInfo(),signerPubkey:signer,forfeitPubkey:"02"+hex(await forfeit.xOnlyPublicKey()),
    checkpointTapscript:hex(CSVMultisigTapscript.encode({pubkeys:[await forfeit.xOnlyPublicKey()],timelock:{type:"seconds",value:4096n}}).script)};
  const status={confirmed:true,block_height:100,block_time:Math.floor(Date.now()/1000)};
  const raw=new Map<string,string>(),deposits=new Map<string,{txid:string;vout:number;value:number;status:typeof status;spent:boolean}[]>();
  const coins:{outpoint:{txid:string;vout:number};amount:string;script:string;commitmentTxids:string[];createdAt:string;expiresAt:string;
    isPreconfirmed:boolean;isSwept:boolean;isUnrolled:boolean;isSpent:boolean;spentBy:string;settledBy:string;arkTxid:string}[]=[];
  // Ark still allocates a connector to an expired contract coin until it is
  // swept. The indexer can already list that same coin as recoverable.
  const requiresForfeit=(coin:typeof coins[number])=>!coin.isSwept&&!coin.isUnrolled;
  const historical:typeof coins=[];
  const stream=new Set<ServerResponse>(),hints=new Set<ServerResponse>();
  const bitcoinRequests:string[]=[];
  const calls={register:0,confirm:0,nonces:0,signatures:0,finalize:0,abort:0,bitcoin:0,boardingProbes:0,maturity:0,vtxos:0,coordinatorVtxos:0,submitArk:0,finalizeArk:0,pendingArk:0,bitcoinBroadcast:0,unexpected:[] as string[],errors:[] as string[]};
  let medianTime=Math.floor(Date.now()/1000),maturityUnavailable=false,bitcoinUnavailable=false,lostBitcoin=false;
  let lostBitcoinTx:string|undefined;
  const bitcoinSpends=new Map<string,string>();
  let vtxoReadSkip=0,vtxoReadEntered:(()=>void)|undefined,vtxoReadScript:string|undefined;
  let vtxoReadGate:Promise<void>|undefined;
  let boardingReadGate:Promise<void>|undefined,boardingReadEntered:(()=>void)|undefined;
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
      raw.set(parent.id,parent.hex);
      tx.addInput({txid:parent.id,index:0,witnessUtxo:{script:wallet.onchainP2TR.script!,amount:BigInt(value+(anchorRoot?0:1000))},tapInternalKey:await operator.xOnlyPublicKey()});
    }else tx.addInput({txid:"01".repeat(32),index:raw.size});
    tx.addOutput({script,amount:BigInt(value)});
    // A large root exercises real saved-graph storage without copying wallet
    // data. Zero-value unrelated outputs do not change the funded test amount.
    for(let i=0;i<extraOutputs;i++)tx.addOutput({script:Uint8Array.from([0x51,0x20,...sha256(new TextEncoder().encode(`fixture root output ${i}`))]),amount:0n});
    if(anchorRoot)tx.addOutput(P2A);
    if(signedRoot){tx=await operator.sign(tx,[0]);tx.finalize();}
    raw.set(tx.id,tx.hex);const now=Math.floor(Date.now()/1000);
    coins.push({outpoint:{txid:tx.id,vout:0},amount:String(value),script:hex(script),commitmentTxids:[tx.id],createdAt:String(now),
      expiresAt:String(now+fundingLifetime),isPreconfirmed:false,isSwept:false,isUnrolled:false,isSpent:false,spentBy:"",settledBy:"",arkTxid:""});
    hint();return tx.id;
  }
  const requests:BatchRequest[]=[];
  let batch:{id:string;pubkey:string;serverPubkey:string;serverNonces:Record<string,string>;commitment:Transaction;tree:TreeNode[];connectors:TreeNode[];events:unknown[]}|undefined;
  const emit=(event:unknown)=>{batch?.events.push(event);for(const response of stream)response.write(`data: ${JSON.stringify(event)}\n\n`);};
  let dropFinalize=false, dropRegister=false, dropPartials=false, dropAbort=false, omitSignatures=false, fundOnRead=0,vtxoUnavailable=false;
  let loseBatchStream=false,nextBatchExpiry=604672;
  let lostAbortReply=false,cancelled=false,strictCancellation=false;
  async function deposit(address:string,value=42000){
    address=address.replace(/^bitcoin:/,"");
    const built=await rpc({Kind:"deposit",Address:address,Amount:value});raw.set(built.txid!,built.raw!);
    const list=deposits.get(address)??[];list.push({txid:built.txid!,vout:0,value,status:{...status},spent:false});deposits.set(address,list);
    return list.at(-1)!;
  }
  function acceptBitcoin(encoded:string){
    const transaction=Transaction.fromRaw(Uint8Array.from(Buffer.from(encoded,"hex")));
    calls.bitcoinBroadcast++;raw.set(transaction.id,transaction.hex);
    for(let i=0;i<transaction.inputsLength;i++){const input=transaction.getInput(i),point=`${hex(input.txid!)}:${input.index}`;
      if(bitcoinSpends.has(point)&&bitcoinSpends.get(point)!==transaction.id)throw new Error("Bitcoin fixture double spend");bitcoinSpends.set(point,transaction.id);
    }
    return transaction.id;
  }
  async function execute(request:BatchRequest,operatorCompletion=false){
    if(!operatorCompletion)requests.push(request);
    switch(request.kind){
      case "boarding-register":{
        cancelled=false;
        calls.register++;
        const intent=request.intent!,proof=decode(intent.proof),message=intent.message as {cosigners_public_keys:string[]};
        const indices=request.withdrawal?intent.message.type==="register"?intent.message.onchain_output_indexes:[]:[];
        const outputs=Array.from({length:proof.outputsLength},(_,i)=>({index:i,...proof.getOutput(i)}));
        const offchainOutputs=outputs.filter(out=>out.amount && out.amount>0n&&!indices.includes(out.index)).map(out=>({Script:hex(out.script!),Amount:Number(out.amount!)}));
        const native=outputs.find(out=>indices.includes(out.index));
        const points=Array.from({length:proof.inputsLength-1},(_,i)=>proof.getInput(i+1));
        const unsweptCount=points.filter(input=>coins.some(c=>c.outpoint.txid===hex(input.txid!)&&c.outpoint.vout===input.index&&requiresForfeit(c))).length;
        const sweep=CSVMultisigTapscript.encode({pubkeys:[await forfeit.xOnlyPublicKey()],timelock:{type:"seconds",value:604672n}}).script;
        const feeWallet=await OnchainWallet.create(operator,"mutinynet",arkOnly);
        const built=await rpc({Renewal:request.renewal===true,Withdrawal:request.withdrawal===true,ConnectorCount:request.renewal||request.withdrawal?unsweptCount:0,Outputs:offchainOutputs,NativeScript:native?hex(native.script!):undefined,NativeAmount:Number(native?.amount??0n),Signer:signer,FundingScript:hex(feeWallet.onchainP2TR.script!),Kind:"build",Proof:intent.proof,Pubkey:message.cosigners_public_keys[0],SweepScript:hex(sweep)});
        let commitment=decode(built.commitment!);
        for(let i=0;i<commitment.inputsLength;i++)commitment=await operator.sign(commitment,[i]);
        batch={id:proof.id,pubkey:message.cosigners_public_keys[0]??"",serverPubkey:built.pubkey!,serverNonces:built.nonces??{},commitment,tree:built.tree??[],connectors:built.connectors??[],events:[]};
        emit({batchStarted:{id:batch.id,intentIdHashes:[hex(sha256(new TextEncoder().encode(batch.id)))],batchExpiry:"604672"}});
        if(dropRegister)throw new Error("fixture lost registration reply");
        return {intentId:batch.id};
      }
      case "boarding-confirm":{
        if(request.intentId!==batch?.id)throw new Error("fixture intent differs");
        calls.confirm++;
        if(loseBatchStream){
          loseBatchStream=false;
          for(const response of stream)response.destroy();
          return {};
        }
        for(const node of batch!.tree)emit({treeTx:{id:batch!.id,topic:[],batchIndex:0,txid:node.Txid,tx:node.Tx,children:node.Children}});
        for(const node of batch!.connectors)emit({treeTx:{id:batch!.id,topic:[],batchIndex:1,txid:node.Txid,tx:node.Tx,children:node.Children}});
        if(batch!.tree.length)emit({treeSigningStarted:{id:batch!.id,cosignersPubkeys:[batch!.pubkey,batch!.serverPubkey],unsignedCommitmentTx:encode(batch!.commitment)}});
        else emit({batchFinalization:{id:batch!.id,commitmentTx:encode(batch!.commitment)}});
        return {};
      }
      case "boarding-nonces":{
        if(request.batchId!==batch?.id)throw new Error("fixture batch differs");
        calls.nonces++;await rpc({Kind:"nonces",Pubkey:request.pubkey,Values:request.values});
        for(const [txid,nonce]of Object.entries(request.values!))emit({treeNonces:{id:batch!.id,topic:[],txid,nonces:{[batch!.pubkey.slice(2)]:nonce,[batch!.serverPubkey.slice(2)]:batch!.serverNonces[txid]}}});
        return {};
      }
      case "boarding-signatures":{
        if(request.batchId!==batch?.id)throw new Error("fixture batch differs");
        calls.signatures++;const signed=await rpc({Kind:"signatures",Pubkey:request.pubkey,Values:request.values});
        for(const [txid,signature]of Object.entries(signed.signatures!)){
          const node=batch!.tree.find(node=>node.Txid===txid)!,tx=decode(node.Tx);
          tx.updateInput(0,{tapKeySig:Uint8Array.from(Buffer.from(signature,"hex"))});node.Tx=encode(tx);
          if(!omitSignatures)emit({treeSignature:{id:batch!.id,topic:[],batchIndex:0,txid,signature}});
        }
        emit({batchFinalization:{id:batch!.id,commitmentTx:encode(batch!.commitment)}});
        // A swept-only recovery needs no user forfeits. After accepted MuSig
        // partials the operator can finish without another client submission.
        const latestRegister=requests.findLast(value=>value.kind==="boarding-register");
        if(options.autonomousSweptRecovery||latestRegister?.sweptRecovery){
          const initial=latestRegister!;
          const proof=decode(initial.intent!.proof);
          for(let i=1;i<proof.inputsLength;i++){
            const input=proof.getInput(i),coin=coins.find(value=>value.outpoint.txid===hex(input.txid!)&&value.outpoint.vout===input.index);
            if(!coin || requiresForfeit(coin))throw new Error("autonomous recovery requires swept ordinary fixture inputs");
            coin.isSpent=true;coin.settledBy=batch!.commitment.id;
          }
          await execute({kind:"boarding-finalize",commitmentTx:encode(batch!.commitment),forfeits:[]},true);
        }
        // The operator has verified and accepted the partials, but the caller
        // cannot tell that from a lost reply. Consume once for the next round.
        if(dropPartials){dropPartials=false;throw new Error("fixture lost partial-signature reply");}return {};
      }
      case "boarding-finalize":{
        const commitment=decode(request.signedCommitmentTx||request.commitmentTx!);
        const latestRegister=requests.findLast(value=>value.kind==="boarding-register");
        for(const encoded of request.forfeits??[]){
          const forfeit=decode(encoded),input=forfeit.getInput(0),parent=hex(input.txid!);
          const coin=coins.find(c=>c.outpoint.txid===parent&&c.outpoint.vout===input.index);
          if(!coin)throw new Error("fixture settlement input differs");
          verifyTapscriptSignatures(forfeit,0,[],[signer.slice(2)],[0,0x81]);
          if(options.verifyArkScripts&&latestRegister?.withdrawal){
            const result=await operator.sign(forfeit,[0]);
            verifyTapscriptSignatures(result,0,[signer.slice(2)],[],[0,0x81]);
            const funding=raw.get(parent)??decode(virtual.get(parent)!).hex;
            const connectorID=hex(result.getInput(1).txid!);
            const node=batch?.connectors.find(node=>node.Txid===connectorID);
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
        if(latestRegister?.intent){
          const proof=decode(latestRegister.intent.proof);
          for(let i=1;i<proof.inputsLength;i++){
            const input=proof.getInput(i),coin=coins.find(c=>c.outpoint.txid===hex(input.txid!)&&c.outpoint.vout===input.index&&!requiresForfeit(c));
            if(coin){coin.isSpent=true;coin.settledBy=commitment.id;}
          }
        }
        if(commitment.id!==batch?.commitment.id)throw new Error("fixture commitment differs");
        calls.finalize++;commitment.finalize();raw.set(commitment.id,commitment.hex);
        for(const list of deposits.values())for(const coin of list)if(Array.from({length:commitment.inputsLength},(_,i)=>commitment.getInput(i)).some(input=>hex(input.txid!)===coin.txid && input.index===coin.vout))coin.spent=true;
        for(const node of batch!.tree.filter(node=>!Object.keys(node.Children).length)){
          const tx=decode(node.Tx);
          for(let vout=0;vout<tx.outputsLength;vout++){
            const output=tx.getOutput(vout);if(!output.amount)continue;
            const now=Math.floor(Date.now()/1000);
            coins.push({outpoint:{txid:tx.id,vout},amount:String(output.amount),script:hex(output.script!),commitmentTxids:[commitment.id],
              createdAt:String(now),expiresAt:String(now+nextBatchExpiry),isPreconfirmed:false,isSwept:false,isUnrolled:false,isSpent:false,spentBy:"",settledBy:"",arkTxid:""});
          }
        }
        nextBatchExpiry=604672;
        for(const node of batch!.tree){virtual.set(node.Txid,node.Tx);treeTransactions.add(node.Txid);}
        for(const response of hints)response.write(`data: ${JSON.stringify({event:{txid:commitment.id,scripts:coins.map(coin=>coin.script),newVtxos:coins,spentVtxos:[]}})}\n\n`);
        emit({batchFinalized:{id:batch!.id,commitmentTxid:commitment.id}});
        if(dropFinalize)throw new Error("fixture lost provider reply");return {};
      }
      case "boarding-abort":calls.abort++;
        if(dropAbort)throw new Error("fixture cancellation unavailable");
        if(cancelled&&strictCancellation)throw new Error("no matching intents found for intent proof");
        cancelled=true;
        if(lostAbortReply){lostAbortReply=false;throw new Error("fixture lost accepted cancellation reply");}
        return {};
      default:throw new Error("unknown fixture mutation");
    }
  }
  const server=createServer(async(request,response)=>{
    response.setHeader("Access-Control-Allow-Origin","*");response.setHeader("Access-Control-Allow-Headers","Content-Type");response.setHeader("Access-Control-Allow-Methods","GET,POST,OPTIONS");
    if(request.method==="OPTIONS"){response.statusCode=204;response.end();return;}
    const url=new URL(request.url!,"http://fixture.invalid");
    const body=async()=>{const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(chunk);return JSON.parse(Buffer.concat(chunks).toString());};
    const json=(value:unknown)=>{response.setHeader("Content-Type","application/json");response.end(JSON.stringify(value));};
    try {
      if(url.pathname==="/batch")return json(await execute(await body()));
      // Public SDK batch endpoints exercise ordinary maintenance directly;
      // guarded fixtures keep their existing exact /batch command transport.
      if(url.pathname==="/v1/batch/registerIntent"){
        const data=await body(),intent={...data.intent,message:JSON.parse(data.intent.message)};
        const proof=decode(intent.proof),points=Array.from({length:proof.inputsLength-1},(_,i)=>proof.getInput(i+1));
        const virtual=points.every(input=>coins.some(c=>c.outpoint.txid===hex(input.txid!)&&c.outpoint.vout===input.index));
        const swept=virtual&&points.every(input=>coins.some(c=>c.outpoint.txid===hex(input.txid!)&&c.outpoint.vout===input.index&&!requiresForfeit(c)));
        const withdrawal=intent.message.type==="register"&&intent.message.onchain_output_indexes.length>0;
        return json(await execute({kind:"boarding-register",intent,renewal:virtual&&!withdrawal,withdrawal,sweptRecovery:swept}));
      }
      if(url.pathname==="/v1/batch/deleteIntent"){
        const data=await body();return json(await execute({kind:"boarding-abort",intent:{...data.intent,message:JSON.parse(data.intent.message)}}));
      }
      if(url.pathname==="/v1/batch/ack")return json(await execute({kind:"boarding-confirm",...(await body())}));
      if(url.pathname==="/v1/batch/tree/submitNonces"){
        const data=await body();return json(await execute({kind:"boarding-nonces",batchId:data.batchId,pubkey:data.pubkey,values:data.treeNonces}));
      }
      if(url.pathname==="/v1/batch/tree/submitSignatures"){
        const data=await body();return json(await execute({kind:"boarding-signatures",batchId:data.batchId,pubkey:data.pubkey,values:data.treeSignatures}));
      }
      if(url.pathname==="/v1/batch/submitForfeitTxs"){
        const data=await body();return json(await execute({kind:"boarding-finalize",forfeits:data.signedForfeitTxs,signedCommitmentTx:data.signedCommitmentTx,commitmentTx:batch?encode(batch.commitment):undefined}));
      }
      if(url.pathname==="/v1/intent"&&url.searchParams.has("txid")){
        const txid=url.searchParams.get("txid"),register=requests.findLast(value=>value.kind==="boarding-register");
        const intent=register?.intent;if(intent&&txid&&decode(intent.proof).id===txid)return json({intents:[{intentId:batch?.id,proof:intent.proof,message:JSON.stringify(intent.message)}]});
        response.statusCode=404;
        return json({code:5,message:"fixture: no matching intent"});
      }
      if(url.pathname==="/offchain"||url.pathname==="/v1/tx/submit"||url.pathname==="/v1/tx/finalize"){
        const data=await body();
        if(url.pathname!=="/offchain")data.phase=url.pathname.endsWith("submit")?"submit":"finalize";
        if(data.phase==="submit"){
          calls.submitArk++;
          if(arkSubmitGate&&(!arkSubmitAmount||Array.from({length:decode(data.signedArkTx).outputsLength},(_,i)=>decode(data.signedArkTx).getOutput(i).amount).includes(BigInt(arkSubmitAmount)))){arkSubmitEntered?.();await arkSubmitGate;}
          const checkpoints=data.checkpointTxs.map((value:string)=>{
            const checkpoint=decode(value);
            const input=checkpoint.getInput(0);
            if(input.tapScriptSig?.length){
              if(!input.witnessUtxo||!options.signedSwapCheckpoint?.(hex(input.witnessUtxo.script)))
                throw new Error("fixture refuses checkpoint spend signatures before finalization");
              checkpoint.updateInput(0,{tapScriptSig:undefined},true);
            }
            return checkpoint;
          });
          const tx=await operator.sign(decode(data.signedArkTx));
          // The public provider may return checkpoints in any order. Exercise
          // transaction-identity matching through the real coordinator route.
          const result={arkTxid:tx.id,finalArkTx:encode(tx),signedCheckpointTxs:(await Promise.all(checkpoints.map(async(cp:Transaction)=>encode(await operator.sign(cp))))).reverse()};
          pending.set(tx.id,result);virtual.set(tx.id,result.finalArkTx);arkTransactions.add(tx.id);
          if(dropArkSubmit){
            dropArkSubmit=false;
            throw new Error("fixture lost Ark submit reply");
          }
          return json(result);
        }
        if(options.beforeArkFinalize)await options.beforeArkFinalize();
        calls.finalizeArk++;const result=pending.get(data.arkTxid);
        if(!result)throw new Error("missing pending Ark claim");
        const tx=decode(result.finalArkTx),now=Math.floor(Date.now()/1000);
        if(options.verifyArkScripts){
          const expected=new Set(result.signedCheckpointTxs.map(cp=>decode(cp).id)),roots:Record<string,string>={};
          for(const encoded of data.finalCheckpointTxs){
            const cp=decode(encoded),input=cp.getInput(0),parent=hex(input.txid!);
            const coin=coins.find(c=>c.outpoint.txid===parent&&c.outpoint.vout===input.index);
            if(!expected.delete(cp.id)||!coin||coin.isSpent)throw new Error("Ark checkpoint was not pending or its input was already spent");
            finalizeExitTransaction(cp);
            await rpc({Kind:"verify-ark-script",Proof:cp.hex,Values:{[parent]:raw.get(parent)??decode(virtual.get(parent)!).hex}});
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
        pending.delete(tx.id);hint();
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
        return json({pendingTxs:hideArkPending?[]:[...pending.values()]});
      }
      if(url.pathname==="/v1/info")return json(info);
      if(url.pathname==="/v1/batch/events"){
        response.setHeader("Content-Type","text/event-stream");response.setHeader("Cache-Control","no-store");
        response.write(`data: ${JSON.stringify({streamStarted:{id:"fixture"}})}\n\n`);stream.add(response);
        if(batch && url.searchParams.getAll("topics").includes(batch.pubkey))for(const event of batch.events)response.write(`data: ${JSON.stringify(event)}\n\n`);
        request.on("close",()=>stream.delete(response));return;
      }
      if(url.pathname==="/v1/indexer/vtxos"){
        if(vtxoReadGate && (!vtxoReadScript || url.searchParams.getAll("scripts").includes(vtxoReadScript))){
          if(vtxoReadSkip>0)vtxoReadSkip--;
          else{
            const gate=vtxoReadGate,entered=vtxoReadEntered;
            vtxoReadGate=undefined;vtxoReadEntered=undefined;entered?.();await gate;
          }
        }
        calls.vtxos++;if(vtxoUnavailable){response.statusCode=503;return response.end("private fixture provider detail");}
        return json({vtxos:[...coins,...historical].filter(coin=>{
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
        calls.coordinatorVtxos++;if(vtxoUnavailable){response.statusCode=503;return response.end("private fixture provider detail");}
        const options=await body();return json({Vtxos:coins.filter(coin=>options.Scripts?.includes(coin.script) || options.Outpoints?.some((point:{Txid:string;VOut:number})=>point.Txid===coin.outpoint.txid && point.VOut===coin.outpoint.vout)).map(coin=>({Txid:coin.outpoint.txid,VOut:coin.outpoint.vout,Amount:Number(coin.amount),ExpiresAt:new Date(Number(coin.expiresAt)*1000).toISOString(),Script:coin.script,CommitmentTxids:coin.commitmentTxids,SettledBy:coin.settledBy,Spent:coin.isSpent,Swept:coin.isSwept,Unrolled:coin.isUnrolled}))});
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
        if(spends&&raw.has(spends[1])){const transaction=Transaction.fromRaw(Uint8Array.from(Buffer.from(raw.get(spends[1])!,"hex")));return json(Array.from({length:transaction.outputsLength},(_,i)=>({spent:bitcoinSpends.has(`${transaction.id}:${i}`),txid:bitcoinSpends.get(`${transaction.id}:${i}`)})));}
        if(url.pathname==="/api/blocks"){
          calls.maturity++;if(maturityUnavailable){response.statusCode=503;return response.end("fixture unavailable");}
          return json([{id:"03".repeat(32),height:100,mediantime:medianTime,timestamp:medianTime+7200}]);
        }
        const match=/^\/api\/address\/([^/]+)\/utxo$/.exec(url.pathname);
        if(match)calls.boardingProbes++;
        if(match&&boardingReadGate){boardingReadEntered?.();await boardingReadGate;}
        if(match && fundOnRead && !deposits.has(match[1])){const amount=fundOnRead;fundOnRead=0;await deposit(match[1],amount);}
        if(match)return json((deposits.get(match[1])??[]).filter(coin=>!coin.spent&&!bitcoinSpends.has(`${coin.txid}:${coin.vout}`)).map(({spent,...coin})=>coin));
        if(url.pathname.endsWith("/txs"))return json([]);
        const tx=/^\/api\/tx\/([0-9a-f]{64})(\/hex|\/status)?$/.exec(url.pathname);
        if(tx && raw.has(tx[1])){
          if(tx[2]==="/hex")return response.end(raw.get(tx[1]));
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
    const arbiterKey=crypto.getRandomValues(new Uint8Array(32));
    const serviceRecipient=getPublicKey(arbiterKey);
    // Optional backups are offline loopback endpoints unless the case supplies
    // its own relays. Fresh fixture records must never reach public backups.
    const ready=await rpc({Kind:"serve",Endpoint:endpoint,Signer:signer,Script:info.checkpointTapscript,Key:hex(arbiterKey),WebRoot:webRoot,RecoveryRelays:options.recoveryRelays??["ws://127.0.0.1:1","ws://127.0.0.1:2"],ServiceRelays:[serviceRelay.url,...options.extraServiceRelays??[]],Executor:options.executor===true,BitcoinDisputes:options.bitcoinDisputes===true,Telegram:options.telegram===true});
    let closed=false,dropReply=false,blockedReply:string|undefined;
    const assembly=new ServiceAssembly(),activeRequests=new Map<string,ServiceRequest>();
    const serviceCalls:{operation:string;action?:string;trade?:string;command?:string;takePhase?:string}[]=[];
    const serviceHooks=new Set<(request:ServiceRequest,phase:"request"|"reply"|"delivered")=>Promise<boolean|void>>();
    serviceRelay.beforeMessage=async message=>{
      if(closed)return false;
      if(message[0]!=="EVENT")return;const event=message[1] as import("nostr-tools/pure").Event;
      // Replies are addressed to the client. The relay still verifies them,
      // but the fixture only needs their reply token to dispatch its hooks.
      const opened=event.tags.some(tag=>tag[0]==="p"&&tag[1]===serviceRecipient)?openService(event,arbiterKey):undefined;
      if(opened){const request=assembly.add(opened.author,opened.part) as ServiceRequest|undefined;if(!request)return;
        for(const [id,old]of activeRequests)if(old.expires<Date.now()/1000)activeRequests.delete(id);
        if(activeRequests.size>=1024||[...activeRequests.values()].reduce((n,r)=>n+r.payload.length,request.payload.length)>32*1024*1024)throw new Error("Fixture request budget exceeded");activeRequests.set(replyToken(request.id,0),request);
        const payload=JSON.parse(request.payload);
        const command=payload.command??payload.signed?.command;
        serviceCalls.push({operation:request.operation,action:command?.action,trade:command?.trade_id,command:command?.command_id,
          ...(request.operation==="take"?{takePhase:payload.phase}:{})});
        for(const hook of serviceHooks)if(await hook(request,"request")===false)return false;
      }
      const id=event.tags.find(tag=>tag[0]==="X")?.[1];
      const request=id?activeRequests.get(id):undefined;
      if(dropReply&&id&&request?.operation==="arbiter"&&JSON.parse(request.payload).command?.action==="ruling"){dropReply=false;blockedReply=id;}if(id&&id===blockedReply)return false;
      if(request){for(const hook of serviceHooks)if(await hook(request,"reply")===false)return false;for(const hook of serviceHooks)await hook(request,"delivered");}
    };
    return {webFile:(name:string)=>join(webRoot,name),serviceRelay,serviceCalls,loseServiceAcks(value=true){serviceRelay.loseAcks=value;},pauseService:()=>rpc({Kind:"pause-service"}),resumeService:()=>rpc({Kind:"resume-service"}),disconnectServiceRelay:()=>serviceRelay.disconnect(),commandResult:async(command:unknown)=>(await rpc({Kind:"inspect-command",Command:command})).result!,async fulfillService(request:ServiceRequest,status:number,payload:unknown){const response:ServiceResponse={protocol:"arket.service.v1",network:"mutinynet",service:request.service,id:request.id,operation:request.operation,digest:serviceRequestDigest(request),status,payload:JSON.stringify(payload)};for(const event of wrapService(response,arbiterKey,request.reply))serviceRelay.publish(event);},waitCommand(action:string){return new Promise<ServiceRequest>(resolve=>{const hook=async(request:ServiceRequest,phase:"request"|"reply"|"delivered")=>{if(phase==="reply"&&request.operation==="command"&&JSON.parse(request.payload).command.action===action){serviceHooks.delete(hook);resolve(request);}};serviceHooks.add(hook);});},serviceHook(hook:(request:ServiceRequest,phase:"request"|"reply"|"delivered")=>Promise<boolean|void>){serviceHooks.add(hook);return ()=>serviceHooks.delete(hook);},configuration:async()=>{const channel=new (await import("../src/service")).CoordinatorChannel(await(await fetch(ready.url!+"/service.json")).json());try{const config=await channel.call<import("../src/api.gen").components["schemas"]["WalletNetwork"]>("configuration");if(!config.feeAddress||!config.arbiter)throw new Error("Fixture financial configuration unavailable");return {...config,feeAddress:config.feeAddress,arbiter:config.arbiter};}finally{channel.close();}},loseNextServiceReply(){dropReply=true;return ()=>{dropReply=false;blockedReply=undefined;};},trade:async(id:string)=>(await rpc({Kind:"inspect-trade",ID:id})).trade!,bitcoinURL:endpoint+"/api",arbiterKey,url:ready.url!,calls,bitcoinRequests,requests,coins,info,fundVirtual,hint,quietHints:(value:boolean)=>{quietHints=value;},
      historyOutputs(script:string,count:number){
        const original=coins.find(coin=>coin.script===script)!;
        // Display-only spent outputs stay in indexer history, not live delta
        // notifications or the operator's spendable fixture inputs.
        for(let i=0;i<count;i++){
          const txid=(i+100000).toString(16).padStart(64,"0");
          historical.push({...original,outpoint:{txid,vout:0},commitmentTxids:[txid],
            amount:"1",createdAt:"1700000000",isSpent:true,spentBy:original.outpoint.txid,arkTxid:""});
        }
      },
      vtxoOutage(value:boolean){vtxoUnavailable=value;},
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
      async extendWriter(key:string,seconds=14400){await rpc({Kind:"lease",Key:key,Amount:seconds});},
      async claimVirtual(script:ReturnType<typeof UnifiedHTLC.script>,receiver:Identity,preimage:Uint8Array,expectedAmount=10000){
        const post=async(payload:unknown)=>{const response=await fetch(endpoint+"/offchain",{method:"POST",body:JSON.stringify(payload)});
          if(!response.ok)throw new Error("fixture counterparty interrupted");return response.json();};
        const {receiverScript,minClaimSat}=script.args;
        if(!(receiverScript instanceof Uint8Array)||receiverScript.length!==32||minClaimSat!==BigInt(expectedAmount))
          throw Error("The fixture claim differs from the unified HTLC");
        return pushClaim({getInfo:()=>new RestArkProvider(endpoint).getInfo(),
          submitTx:(signedArkTx,checkpointTxs)=>post({phase:"submit",signedArkTx,checkpointTxs}),
          finalizeTx:async(arkTxid,finalCheckpointTxs)=>{await post({phase:"finalize",arkTxid,finalCheckpointTxs});}},
          {oneShot:false,contract:script,receiver,preimage,expectedAmount,destinationPkScript:new Uint8Array([0x51,0x20,...receiverScript]),
            vtxos:coins.filter(c=>c.script===hex(script.pkScript)&&!c.isSpent).map(c=>({txid:c.outpoint.txid,vout:c.outpoint.vout,value:Number(c.amount),recoverable:false}))});
      },
      loseArkSubmitReply(){dropArkSubmit=true;},loseArkFinalizeReply(){dropArkFinalize=true;},
      hideArkPending(value:boolean){hideArkPending=value;},
      deposit,
      indexBitcoinPayout(address:string,txid:string){
        const encoded=raw.get(txid);if(!encoded)throw new Error("Bitcoin payout is not published");
        const tx=Transaction.fromRaw(Uint8Array.from(Buffer.from(encoded,"hex"))),script=withdrawalScript(address);
        const list=deposits.get(address)??[];
        for(let vout=0;vout<tx.outputsLength;vout++){
          const out=tx.getOutput(vout);if(!out.amount||hex(out.script!)!==script)continue;
          if(!list.some(coin=>coin.txid===txid&&coin.vout===vout))list.push({txid,vout,value:Number(out.amount),status:{...status},spent:false});
        }
        if(!list.length)throw new Error("No exact Bitcoin payout to this address");
        deposits.set(address,list);
      },
      fundOnNextRead(value=42000){fundOnRead=value;},
      boardingTime(value:number){status.block_time=value;},
      async startTelegram(token:string){return (await rpc({Kind:"telegram-start",Key:token})).result!.text as string;},
      async expireSessions(){return (await rpc({Kind:"expire-sessions"})).result?.expired as number;},
      async expireWriter(key:string,scope?:{trade_id:string;generation:string}){await rpc({Kind:"expire",Key:key,...(scope?{Writer:{key,scope}}:{})});},
      indexExitGraph(material:import("../src/wallet/exit").ExitMaterial){
        for(const encoded of Object.values(material.roots)){const tx=Transaction.fromRaw(Uint8Array.from(Buffer.from(encoded,"hex")));raw.set(tx.id,tx.hex);}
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
      losePartialReply(){dropPartials=true;},
      failCancellation(value:boolean){dropAbort=value;},
      loseCancellationReply(){lostAbortReply=true;strictCancellation=true;},
      omitSignedTree(value:boolean){omitSignatures=value;},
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
