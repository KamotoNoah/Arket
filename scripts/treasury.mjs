// Run with node --import tsx. Secret inputs are local files, never CLI arguments.
import { readFileSync, writeFileSync, statSync } from "node:fs";
import { generateMnemonic, validateMnemonic, mnemonicToSeedSync } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { ArkAddress, DefaultVtxo, deriveDescriptorLeafPubKey, SeedIdentity, RestOperatorProvider,
  RestIndexerProvider, EsploraProvider, Wallet, HDDescriptorProvider, resolveDescriptorSigner,
  InMemoryContractRepository, InMemoryWalletRepository, InMemoryBatchRegistrationRepository } from "@arkade-os/sdk";

const [op, network, input, ...args] = process.argv.slice(2);
if (!["mainnet","mutinynet"].includes(network) || !input)
  throw Error("Use init|descriptor NETWORK SEED_FILE, scan NETWORK RECORD, or send NETWORK RECORD SEED_FILE INDEX ADDRESS SATS.");
globalThis.__ARKET_WEB_RELEASE__ = {network};
const {CHAIN} = await import("../web/src/deployment.ts");
function owner(path){
  if(statSync(path).mode & 0o077) throw Error("Seed file requires private permissions.");
  const words=readFileSync(path,"utf8").trim();
  if(!validateMnemonic(words,wordlist))throw Error("Invalid treasury mnemonic.");
  const seed=mnemonicToSeedSync(words);
  try{return SeedIdentity.fromSeed(seed,{isMainnet:network==="mainnet"})}finally{seed.fill(0)}
}
if(op==="init" || op==="descriptor"){
  if(op==="init")writeFileSync(input,generateMnemonic(wordlist,256)+"\n",{flag:"wx",mode:0o600});
  console.log(owner(input).descriptor);
} else {
  const record=JSON.parse(readFileSync(input,"utf8"));
  if(record.version!==1 || record.network!==network || record.operator!==CHAIN.signer ||
     record.exitDelay!==CHAIN.exitDelay || !Number.isSafeInteger(record.lastIndex) || record.lastIndex < -1 || record.lastIndex>=0x80000000)
    throw Error("Invalid recovery record or deployment.");
  const leaf=i=>record.descriptor.replace("/*)",`/${i})`);
  const serverPubKey=Buffer.from(CHAIN.signer.slice(2),"hex");
  const script=i=>new DefaultVtxo.Script({pubKey:deriveDescriptorLeafPubKey(leaf(i)),serverPubKey,csvTimelock:{type:"seconds",value:BigInt(CHAIN.exitDelay)}});
  const indexer=new RestIndexerProvider(CHAIN.arkURL);
  if(op==="scan"){
    for(let first=0;first<=record.lastIndex;first+=32){
      const scripts=new Map();
      for(let i=first;i<=Math.min(record.lastIndex,first+31);i++)scripts.set(Buffer.from(script(i).pkScript).toString("hex"),i);
      for(let pageIndex=0;;){
        const page=await indexer.getVtxos({scripts:[...scripts.keys()],renewableOnly:true,pageIndex,pageSize:100});
        for(const coin of page.vtxos){
          if(!scripts.has(coin.script))throw Error("Unexpected indexer script.");
          console.log(JSON.stringify({index:scripts.get(coin.script),txid:coin.txid,vout:coin.vout,sats:coin.value}));
        }
        if(!page.page || page.page.current>=page.page.total)break;
        if(page.page.next<=pageIndex)throw Error("Invalid pagination.");
        pageIndex=page.page.next;
      }
    }
  }else if(op==="send"){
    const [path,indexText,address,amountText]=args, index=Number(indexText),amount=Number(amountText);
    if(!Number.isSafeInteger(index)||index<0||index>record.lastIndex||!Number.isSafeInteger(amount)||amount<=0)throw Error("Invalid index or amount.");
    const recipient=ArkAddress.decode(address);
    if(!address.startsWith(CHAIN.hrp+"1") || Buffer.from(recipient.serverPubKey).toString("hex")!==serverPubKey.toString("hex"))throw Error("Destination uses another operator or network.");
    const identity=owner(path);
    if(identity.descriptor!==record.descriptor)throw Error("Mnemonic differs from the recovery record.");
    const repo=new InMemoryWalletRepository();
    const signer=await resolveDescriptorSigner(leaf(index),identity,await HDDescriptorProvider.create(identity,repo));
    const provider=new RestOperatorProvider(CHAIN.arkURL,{validateInfo(info){
      if(info.network!==CHAIN.sdk||info.signerPubkey!==CHAIN.signer||info.unilateralExitDelay!==BigInt(CHAIN.exitDelay))throw Error("Operator policy changed.");
    }});
    const wallet=await Wallet.create({identity:signer,walletMode:"static",settlementConfig:false,manualOnchainSync:true,
      operatorProvider:provider,indexerProvider:indexer,onchainProvider:new EsploraProvider(CHAIN.bitcoinURL),
      storage:{walletRepository:repo,contractRepository:new InMemoryContractRepository(),intentRepository:new InMemoryBatchRegistrationRepository()}});
    try{
      if(await wallet.getAddress()!==script(index).address(CHAIN.hrp,serverPubKey).encode())throw Error("Recovered wallet address differs.");
      console.log(await wallet.send({address,amount}));
    }finally{await wallet.dispose()}
  }else throw Error("Unknown treasury operation.");
}
