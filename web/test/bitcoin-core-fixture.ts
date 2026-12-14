import assert from "node:assert/strict";
import {execFile,spawn} from "node:child_process";
import {mkdtemp,readFile,rm,statfs} from "node:fs/promises";
import {createServer} from "node:net";
import {dirname,resolve} from "node:path";
import {tmpdir} from "node:os";
import {promisify} from "node:util";

const run=promisify(execFile);
// Capture before callers disable global fetch. Only the fixed loopback RPC uses this reference.
const rpcFetch=globalThis.fetch;
export type RPC=(method:string,...args:unknown[])=>Promise<any>;
export async function bitcoinCoreFixture(){
  if(!process.env.ARKET_BITCOIND)return;
  const executable=resolve(process.env.ARKET_BITCOIND),cli=resolve(dirname(executable),"bitcoin-cli");
  // Core flushes each mined block. Keep disposable chains in shared memory
  // on Linux when it has room, with the normal temp directory as a fallback.
  const shm=process.platform==="linux"?await statfs("/dev/shm").catch(()=>undefined):undefined;
  const directory=await (shm&&shm.bavail*shm.bsize>=256*1024**2
    ? mkdtemp("/dev/shm/arket-regtest-").catch(()=>mkdtemp(resolve(tmpdir(),"arket-regtest-")))
    : mkdtemp(resolve(tmpdir(),"arket-regtest-")));
  const listener=createServer();
  await new Promise<void>(resolve=>listener.listen(0,"127.0.0.1",resolve));
  const port=(listener.address() as {port:number}).port;await new Promise<void>(resolve=>listener.close(()=>resolve()));
  const node=spawn(executable,["-regtest","-server",`-datadir=${directory}`,`-rpcport=${port}`,"-rpcbind=127.0.0.1","-rpcallowip=127.0.0.1",
    "-listen=0","-networkactive=0","-dnsseed=0","-discover=0","-connect=0","-txindex=1","-acceptnonstdtxn=0","-fallbackfee=0.00001"],{stdio:"ignore"});
  const exited=new Promise<void>(resolve=>node.once("close",()=>resolve()));
  let authorization="";
  const rpc:RPC=async(method,...args)=>{
    const response=await rpcFetch(`http://127.0.0.1:${port}/`,{method:"POST",redirect:"error",
      headers:{authorization,"content-type":"application/json"},signal:AbortSignal.timeout(25000),
      body:JSON.stringify({jsonrpc:"2.0",id:1,method,params:args})});
    const reply=await response.json();
    if(!response.ok||reply.error)throw new Error(`regtest ${method}: ${reply.error?.message??response.status}`);
    return reply.result??""; // bitcoin-cli prints an empty result for null.
  };
  async function close(){try{if(authorization)await rpc("stop");}finally{node.kill();await exited;await rm(directory,{recursive:true,force:true});}}
  try{
    const ready=await Promise.race([
      run(cli,["-regtest",`-datadir=${directory}`,`-rpcport=${port}`,"-rpcwait","-rpcwaittimeout=20","getnetworkinfo"],{timeout:25000}),
      new Promise<never>((_,reject)=>node.once("error",reject)),
    ]);
    const info=JSON.parse(ready.stdout);assert.equal(info.version,290200);assert.equal(info.networkactive,false);assert.equal(info.connections,0);
    const cookie=await readFile(resolve(directory,"regtest",".cookie"),"utf8");
    authorization="Basic "+Buffer.from(cookie.trim()).toString("base64");
    assert.equal((await rpc("getblockchaininfo")).chain,"regtest");
    await rpc("createwallet","fixture-miner");const miner=await rpc("getnewaddress");
    // Keep each durable mining RPC below its unchanged deadline without
    // launching a separate CLI process for every block.
    for(let mined=0;mined<101;mined+=5)await rpc("generatetoaddress",Math.min(5,101-mined),miner);
    return {rpc,miner,close,access:{cli,directory,port}};
  }catch(error){await close();throw error;}
}
