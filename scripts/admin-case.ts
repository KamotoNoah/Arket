// Private coordinator subprocess. The trade and key come from the coordinator on stdin.
import {readFile} from "node:fs/promises";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {CSVMultisigTapscript,SingleKey,type Wallet} from "@arkade-os/sdk";
import {details,participant,verifyDispute,verifyRuling,approverRoles,settlementPlan,payoutTemplate,validatePayoutBundle,type Payout,type RulingApprovers,type SignedTradeCommand} from "../web/src/trade/model";
import {allocateContributions,type Allocation} from "../web/src/trade/terms";
import {arbiterCommand,decryptEvidence} from "../web/src/wallet/dispute";
import {sealBitcoinDispute,type BitcoinDisputePackage} from "../web/src/wallet/bitcoin-dispute";
import {wrapDisputeDelivery} from "../web/src/wallet/relay-delivery";
import {psbtString} from "../web/src/wallet/psbt";
import {hex,unhex,POLICY,type Trade} from "../web/src/protocol";

type Input={operation:string;secret:string;trade:Trade;checkpointScript:string;chat:SignedTradeCommand[];
  request:{revision:string;generation:string;evidenceIDs:string[];approvers:RulingApprovers;allocation:Allocation;
    role:"buyer"|"seller";package:BitcoinDisputePackage;wrap:boolean}};

async function run({operation,secret,trade,checkpointScript,chat,request}:Input){
  const key=unhex(secret),identity=SingleKey.fromPrivateKey(key),d=details(trade);
  try{
    verifyDispute(trade);
    if(d.arbiter!==hex(await identity.xOnlyPublicKey()))throw Error("Wrong arbiter");
    if(d.ruling)verifyRuling(trade);
    if(operation==="delivery"){
      if(!["buyer","seller"].includes(request.role))throw Error("Invalid recipient");
      const dir=process.argv[2];
      await import(pathToFileURL(resolve(dir,"wasm_exec.js")).href);
      const go=new (globalThis as any).Go();
      void go.run((await WebAssembly.instantiate(await readFile(resolve(dir,"exit-verify.wasm")),go.importObject)).instance);
      const delivery=await sealBitcoinDispute(trade,request.package,key,request.role);
      return {delivery,wraps:request.wrap?wrapDisputeDelivery(delivery,key,participant(trade,request.role).chat):undefined};
    }
    const submissions=Object.values(d.evidence??{});
    const evidence=submissions.map(s=>({actor:s.command.actor,value:decryptEvidence(key,trade,s,chat)}));
    if(operation==="review")return evidence;
    const ids=submissions.map(s=>s.command.command_id).sort(),{allocation,approvers}=request;
    const elapsed=!!d.statementDeadline&&d.statementDeadline*1000<=Date.now();
    const pending=d.statementDeadline?!elapsed&&evidence.length<2:!evidence.length;
    if(operation!=="ruling"||trade.state!=="disputed"||d.ruling||pending||trade.policy_id!==POLICY||
      request.revision!==trade.revision||d.generation!==request.generation||JSON.stringify(ids)!==JSON.stringify(request.evidenceIDs)||
      !approverRoles(approvers).length)throw Error("Case changed");
    const awards=allocateContributions(trade,allocation);
    const wallet={serverUnrollScript:CSVMultisigTapscript.decode(unhex(checkpointScript))} as Wallet;
    const bundles:Partial<Record<"buyer"|"seller",Payout>>={};
    for(const executor of approverRoles(approvers)){
      const plan=settlementPlan(trade,{outcome:"dispute",allocation,approvers,executor,parsed:d});
      const template=payoutTemplate(wallet,plan);
      const sign=async(tx:Parameters<typeof identity.sign>[0])=>psbtString(await identity.sign(tx));
      const payout={signedArkTx:await sign(template.arkTx),checkpointTxs:await Promise.all(template.checkpoints.map(sign)),pendingProof:await sign(template.proof)};
      validatePayoutBundle(plan,payout,template,[d.arbiter]);bundles[executor]=payout;
    }
    return await arbiterCommand(identity,trade,"ruling",{generation:d.generation,dispute:d.dispute!.command.command_id,allocation,approvers,
      feeSats:awards.arbiter.toString(),penaltySats:"0",reviewed:true,evidenceIDs:ids,
      ...(!ids.length?{noStatementsAt:d.statementDeadline}:{}),bundles});
  }finally{key.fill(0)}
}
async function main(){
  const chunks:Buffer[]=[];
  for await(const chunk of process.stdin)chunks.push(chunk);
  const result=await run(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  process.stdout.write(JSON.stringify(result),()=>process.exit(0));
}
void main().catch(()=>process.exit(1));
