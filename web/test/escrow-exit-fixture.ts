import { OnchainWallet, P2A, SingleKey, Transaction, type IndexerProvider, type OnchainProvider, type Wallet } from "@arkade-os/sdk";
import {escrowContract, type EscrowBinding, type EscrowExitRequest} from "../src/wallet/contracts";
import { arkOnly, walletNetwork } from "../src/wallet/ark";
import { hex } from "../src/protocol";
import { encodePSBT } from "./offchain-fixture";
import type { BrowserContext } from "@playwright/test";

// Existing signed ancestors only; principal participant identities never sign
// during collection or the SDK executor test. Everything is synthetic and in RAM.
export async function escrowExitFixture(owner=SingleKey.fromRandomBytes(), overrides:Partial<EscrowBinding>={},signedRoot=false,anchorRoot=false,rootVersion=3,outputs=1,exactValue?:number) {
  const binding:EscrowBinding={tradeID:crypto.randomUUID(),generation:crypto.randomUUID(),role:"taker_bond",maker:overrides.role==="maker_bond"?"seller":"buyer",owner:"seller",
    ...(overrides.role==="maker_bond"&&!overrides.paired?{penaltyAt:1_800_000_000}:{}),
    keys:{buyer:hex(await SingleKey.fromRandomBytes().xOnlyPublicKey()),seller:hex(await owner.xOnlyPublicKey()),
      arbiter:hex(await SingleKey.fromRandomBytes().xOnlyPublicKey()),operator:walletNetwork.signer.slice(2)},delaySeconds:2048,...overrides};
  const contract=escrowContract(binding),funding=SingleKey.fromRandomBytes();
  const onchain=await OnchainWallet.create(funding,"mutinynet",arkOnly);
  const rootParent=new Transaction({version:2});rootParent.addInput({txid:"01".repeat(32),index:0});rootParent.addOutput({script:onchain.onchainP2TR.script!,amount:153000n});
  let root=new Transaction({version:rootVersion});root.addInput(signedRoot?{txid:rootParent.id,index:0,witnessUtxo:{script:onchain.onchainP2TR.script!,amount:153000n},tapInternalKey:await funding.xOnlyPublicKey()}:{txid:"01".repeat(32),index:0});
  root.addOutput({script:onchain.onchainP2TR.script!,amount:152000n});
  if(anchorRoot)root.addOutput(P2A);
  if(signedRoot)root=await funding.sign(root,[0]);
  const rootSource=encodePSBT(root);
  if(signedRoot)root.finalize();
  const ancestor=new Transaction({version:3});
  ancestor.addInput({txid:root.id,index:0,witnessUtxo:{script:onchain.onchainP2TR.script!,amount:152000n},tapInternalKey:await funding.xOnlyPublicKey()});
  ancestor.addOutput({script:onchain.onchainP2TR.script!,amount:151000n});ancestor.addOutput(P2A);
  const signedAncestor=await funding.sign(ancestor,[0]);
  const sparseTree=new Transaction({version:3});
  sparseTree.addOutput({script:onchain.onchainP2TR.script!,amount:151000n});sparseTree.addOutput(P2A);
  sparseTree.addInput({txid:root.id,index:0,tapKeySig:signedAncestor.getInput(0).tapKeySig});
  const target=new Transaction({version:3});
  target.addInput({txid:signedAncestor.id,index:0,witnessUtxo:{script:onchain.onchainP2TR.script!,amount:151000n},tapInternalKey:await funding.xOnlyPublicKey()});
  const value=exactValue??(binding.owner==="seller"&&(binding.role==="taker_bond"||binding.paired)?150000:10000);
  for(let i=0;i<outputs;i++)target.addOutput({script:contract.pkScript,amount:BigInt(value)});target.addOutput(P2A);
  const signedTarget=await funding.sign(target,[0]);
  const request:EscrowExitRequest={binding,txid:signedTarget.id,vout:0,value};
  const coin={txid:request.txid,vout:0,value,script:hex(contract.pkScript),isSpent:false};
  let missing=false;
  const chain=[{txid:signedTarget.id,type:"INDEXER_CHAINED_TX_TYPE_ARK" as const,spends:[signedAncestor.id],expiresAt:"0"},
    {txid:signedAncestor.id,type:"INDEXER_CHAINED_TX_TYPE_TREE" as const,spends:[root.id],expiresAt:"0"},
    {txid:root.id,type:"INDEXER_CHAINED_TX_TYPE_COMMITMENT" as const,spends:[],expiresAt:"0"}];
  const transactions=new Map([[signedTarget.id,encodePSBT(signedTarget)],[signedAncestor.id,encodePSBT(sparseTree)]]);
  const calls={vtxos:0,chains:0,virtual:0,roots:0};
  const indexer={
    async getVtxos(filter:{outpoints?:{txid:string;vout:number}[]}){calls.vtxos++;return {vtxos:filter?.outpoints?.map(point=>({...coin,...point}))??[coin]};},
    async getVtxoChain(){calls.chains++;return {chain};},
    async getVirtualTxs(ids:string[]){calls.virtual++;return {txs:ids.filter(id=>!missing || id!==signedTarget.id).map(id=>transactions.get(id)!)};},
  } as unknown as IndexerProvider;
  const reader={...arkOnly,async getRawTransaction(id:string){calls.roots++;if(id!==root.id) throw new Error("missing root");return Uint8Array.from(Buffer.from(root.hex,"hex"));}} satisfies OnchainProvider;
  const wallet={indexerProvider:indexer} as unknown as Wallet;
  return {request,coin,chain,transactions,root,rootSource,rootParent,reader,wallet,calls,signedTarget,signedAncestor,setMissing(value:boolean){missing=value;}};
}

export async function escrowExitRoutes(context:BrowserContext,fixture:Awaited<ReturnType<typeof escrowExitFixture>>) {
  const calls={vtxos:0,chains:0,virtual:0,bitcoin:0},bitcoinKinds={raw:0,status:0,full:0};let offline=false;
  await context.route("https://mutinynet.arkade.sh/v1/indexer/**",async route=>{
    const url=new URL(route.request().url());
    const point=`${fixture.request.txid}:0`;
    if(url.pathname==="/v1/indexer/vtxos" && url.searchParams.getAll("outpoints").includes(point)) {
      calls.vtxos++;
      if(offline) return route.abort();
      return route.fulfill({json:{vtxos:[{outpoint:{txid:fixture.request.txid,vout:0},amount:String(fixture.request.value),script:fixture.coin.script,
        createdAt:"1",expiresAt:String(Math.floor(Date.now()/1000)+2592000),isPreconfirmed:false,isSpent:false,isSwept:false,
        isUnrolled:false,spentBy:"",settledBy:"",arkTxid:fixture.request.txid,commitmentTxids:[fixture.root.id]}]}});
    }
    if(url.pathname.includes(fixture.request.txid) && url.pathname.endsWith("/chain")) {
      calls.chains++;if(offline) return route.abort();return route.fulfill({json:{chain:fixture.chain}});
    }
    if(url.pathname==="/v1/indexer/virtualTxs") {
      calls.virtual++;if(offline) return route.abort();
      const ids=url.searchParams.getAll("txids");
      return route.fulfill({json:{txs:ids.flatMap(id=>fixture.transactions.get(id)??[])}});
    }
    return route.fallback();
  });
  await context.route(`https://mempool.mutinynet.arkade.sh/api/tx/${fixture.root.id}**`,async route=>{
    calls.bitcoin++;if(offline) return route.abort();
    const path=new URL(route.request().url()).pathname;
    if(path.endsWith("/hex")){bitcoinKinds.raw++;return route.fulfill({body:fixture.root.hex});}
    if(path.endsWith(fixture.root.id)){bitcoinKinds.full++;return route.fulfill({json:{txid:fixture.root.id,status:{confirmed:true,block_height:1,block_time:1}}});}
    bitcoinKinds.status++;
    return route.fulfill({json:{confirmed:true,block_height:1,block_time:1}});
  });
  return {calls,bitcoinKinds,setOffline(value:boolean){offline=value;}};
}
