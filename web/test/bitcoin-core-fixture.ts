import assert from "node:assert/strict";
import {execFile,spawn} from "node:child_process";
import {mkdtemp,rm} from "node:fs/promises";
import {createServer} from "node:net";
import {dirname,resolve} from "node:path";
import {promisify} from "node:util";

const run=promisify(execFile);
export type RPC=(method:string,...args:unknown[])=>Promise<any>;
export async function bitcoinCoreFixture(){
  if(!process.env.ARKET_BITCOIND)return;
  const executable=resolve(process.env.ARKET_BITCOIND),cli=resolve(dirname(executable),"bitcoin-cli");
  const directory=await mkdtemp(resolve(".local/anchor-regtest-")),listener=createServer();
  await new Promise<void>(resolve=>listener.listen(0,"127.0.0.1",resolve));
  const port=(listener.address() as {port:number}).port;await new Promise<void>(resolve=>listener.close(()=>resolve()));
  const node=spawn(executable,["-regtest","-server",`-datadir=${directory}`,`-rpcport=${port}`,"-rpcbind=127.0.0.1","-rpcallowip=127.0.0.1",
    "-listen=0","-networkactive=0","-dnsseed=0","-discover=0","-connect=0","-txindex=1","-acceptnonstdtxn=0","-fallbackfee=0.00001"],{stdio:"ignore"});
  const exited=new Promise<void>(resolve=>node.once("exit",()=>resolve()));
  // Fresh node/cookie; never connect to a pre-existing account or provider.
  const rpc:RPC=async(method,...args)=>{
    try{const result=await run(cli,["-regtest",`-datadir=${directory}`,`-rpcport=${port}`,"-rpcwait","-rpcwaittimeout=20",method,
      ...args.map(value=>typeof value==="string"?value:JSON.stringify(value))],{timeout:25000,maxBuffer:2**20});
      const value=result.stdout.trim();try{return JSON.parse(value);}catch{return value;}
    }catch(error){
      const failure=error as {stderr?:string;code?:string|number;signal?:string;killed?:boolean};
      throw new Error(`regtest ${method}: ${failure.stderr?.trim()||`RPC unavailable (code=${failure.code??"none"}, signal=${failure.signal??"none"}, killed=${!!failure.killed})`}`);
    }
  };
  async function close(){try{await rpc("stop");}finally{node.kill();await exited;await rm(directory,{recursive:true,force:true});}}
  try{
    const info=await rpc("getnetworkinfo");assert.equal(info.version,290200);assert.equal(info.networkactive,false);assert.equal(info.connections,0);
    assert.equal((await rpc("getblockchaininfo")).chain,"regtest");
    await rpc("createwallet","fixture-miner");const miner=await rpc("getnewaddress");
    // Keep each durable mining RPC below its unchanged deadline without
    // launching a separate CLI process for every block.
    for(let mined=0;mined<101;mined+=5)await rpc("generatetoaddress",Math.min(5,101-mined),miner);
    return {rpc,miner,close,access:{cli,directory,port}};
  }catch(error){await close();throw error;}
}
