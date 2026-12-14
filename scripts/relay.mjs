// Shared stock-strfry configuration, launch and real EOSE readiness for checks
// and preview setup. The production service executes strfry directly.
import {readFileSync,writeFileSync,mkdirSync,realpathSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {createServer} from 'node:net';
import {spawn} from 'node:child_process';
import WebSocket from 'ws';

const repo=resolve(dirname(fileURLToPath(import.meta.url)),'..');
export function relayConfig({db,port,bind='127.0.0.1',policy,serviceURL=''}){
 if(!Number.isInteger(port)||port<1||port>65535||!['127.0.0.1','0.0.0.0','::1'].includes(bind))throw Error('Invalid relay listen address.');
 if(!serviceURL && bind==="0.0.0.0")throw Error("Set --service-url to the external relay URL.");
 serviceURL ||= `ws://${bind==="::1"?"[::1]":bind}:${port}`;
 const route=new URL(serviceURL);
 const privateHost=['127.0.0.1','localhost','[::1]'].includes(route.hostname)||/^[a-z2-7]{56}\.onion$/.test(route.hostname);
 if(route.username||route.password||route.search||route.hash||!(route.protocol==='wss:'||route.protocol==='ws:'&&privateHost))throw Error('Invalid canonical relay URL.');
 const values={DB:JSON.stringify(db),PORT:String(port),BIND:JSON.stringify(bind),POLICY:JSON.stringify(policy),URL:JSON.stringify(serviceURL)};
 return readFileSync(resolve(repo,'relay/strfry.conf'),'utf8').replace(/@(\w+)@/g,(_,key)=>values[key]??(()=>{throw Error('Unknown relay setting.');})());
}
export function probeRelay(url,timeout=5000){
 return new Promise((resolve,reject)=>{
  const ws=new WebSocket(url),id='arket-ready';
  const finish=error=>{clearTimeout(timer);ws.removeAllListeners();ws.on('error',()=>{});ws.terminate();error?reject(error):resolve();};
  const timer=setTimeout(()=>finish(Error('Relay readiness did not return EOSE.')),timeout);
  ws.on('error',finish);ws.on('close',()=>finish(Error('Relay closed before readiness.')));
  ws.on('open',()=>ws.send(JSON.stringify(['REQ',id,{ids:['0'.repeat(64)],limit:1}])));
  ws.on('message',raw=>{try{const m=JSON.parse(raw);if(m[0]==='EOSE'&&m[1]===id)finish();}catch{}});
 });
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const {values:v}=parseArgs({options:{db:{type:'string'},port:{type:'string',default:'0'},bind:{type:'string',default:'127.0.0.1'},policy:{type:'string',default:resolve(repo,'.local/relay-policy')},binary:{type:'string',default:resolve(repo,'.local/strfry')},config:{type:'string'},'service-url':{type:'string',default:''},'ready-file':{type:'string'},probe:{type:'string'},'config-only':{type:'boolean',default:false}}});
 if(v.probe){
  let failure;const until=Date.now()+5000;
  do{try{await probeRelay(v.probe,1000);failure=undefined;break;}catch(error){failure=error;await new Promise(r=>setTimeout(r,50));}}while(Date.now()<until);
  if(failure)throw failure;process.exit(0);
 }
 if(!v.db)throw Error('Set --db to an external LMDB directory.');
 let port=Number(v.port);
 if(port===0){const listener=createServer();await new Promise((yes,no)=>{listener.once('error',no);listener.listen(0,v.bind,yes);});port=listener.address().port;await new Promise(yes=>listener.close(yes));}
 const config=v.config??resolve(v.db,'strfry.conf');mkdirSync(resolve(v.db),{recursive:true});mkdirSync(dirname(resolve(config)),{recursive:true});
 writeFileSync(config,relayConfig({db:resolve(v.db),port,bind:v.bind,policy:resolve(v.policy),serviceURL:v['service-url']}));
 if(v['config-only'])process.exit(0);
 // Stock strfry can exit before logging from deeply nested qualification checkouts.
 const binary=v.binary.includes('/')?realpathSync(v.binary):v.binary;
 const child=spawn(binary,['--config',resolve(config),'relay'],{stdio:'inherit',cwd:'/'});
 for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>child.kill(signal));
 const exited=new Promise(resolve=>{child.once('error',error=>{console.error(error.message);resolve(1);});child.once('exit',(code,signal)=>resolve(code??(signal?1:0)));});
 let ready=false;
 for(let attempt=0;attempt<50&&!ready;attempt++){
  if(child.exitCode!==null)break;
  try{await probeRelay(`ws://${v.bind==='::1'?'[::1]':v.bind}:${port}`,200);ready=true;}catch{await new Promise(r=>setTimeout(r,50));}
 }
 if(!ready){child.kill('SIGTERM');throw Error('Stock strfry readiness failed.');}
 if(v['ready-file'])writeFileSync(v['ready-file'],`ws://${v.bind==='::1'?'[::1]':v.bind}:${port}`,{mode:0o600});
 process.exitCode=await exited;
}
