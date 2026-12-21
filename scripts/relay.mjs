// Local strfry launch and EOSE readiness. Production runs the generated config directly.
import {readFileSync,writeFileSync,mkdirSync,realpathSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {parseArgs} from 'node:util';
import {createServer} from 'node:net';
import {spawn} from 'node:child_process';
import WebSocket from 'ws';

function probeRelay(url,timeout){
 return new Promise((resolve,reject)=>{
  const ws=new WebSocket(url),id='arket-ready';
  const finish=error=>{clearTimeout(timer);ws.removeAllListeners();ws.on('error',()=>{});ws.terminate();error?reject(error):resolve();};
  const timer=setTimeout(()=>finish(Error('Relay readiness did not return EOSE.')),timeout);
  ws.on('error',finish);ws.on('close',()=>finish(Error('Relay closed before readiness.')));
  ws.on('open',()=>ws.send(JSON.stringify(['REQ',id,{ids:['0'.repeat(64)],limit:1}])));
  ws.on('message',raw=>{try{const m=JSON.parse(raw);if(m[0]==='EOSE'&&m[1]===id)finish();}catch{}});
 });
}

const repo=resolve(import.meta.dirname,'..');
const {values:v}=parseArgs({options:{db:{type:'string'},port:{type:'string'},bind:{type:'string',default:'127.0.0.1'},policy:{type:'string',default:resolve(repo,'.local/relay-policy')},binary:{type:'string',default:resolve(repo,'.local/strfry')},config:{type:'string'},'service-url':{type:'string'},'ready-file':{type:'string'},'config-only':{type:'boolean'}}});
if(!v.db)throw Error('Set --db to an external LMDB directory.');
const db=resolve(v.db),config=v.config===undefined?resolve(db,'strfry.conf'):resolve(v.config);
const {bind}=v;
// Parallel fixtures request a ready file and discover an ephemeral port.
let port=Number(v.port ?? (v['ready-file'] ? 0 : 8196));
if(!Number.isInteger(port)||port<0||port>65535||!['127.0.0.1','0.0.0.0','::1'].includes(bind))throw Error('Invalid relay listen address.');
if(port===0){
 const listener=createServer();
 await new Promise((yes,no)=>{listener.once('error',no);listener.listen(0,bind,yes);});
 port=listener.address().port;
 await new Promise(yes=>listener.close(yes));
}
const localURL=`ws://${bind==='::1'?'[::1]':bind}:${port}`;
if(!v['service-url']&&bind==='0.0.0.0')throw Error("Set --service-url to the external relay URL.");
const serviceURL=v['service-url']||localURL,route=new URL(serviceURL);
const privateHost=['127.0.0.1','localhost','[::1]'].includes(route.hostname)||/^[a-z2-7]{56}\.onion$/.test(route.hostname);
if(route.username||route.password||route.search||route.hash||!(route.protocol==='wss:'||route.protocol==='ws:'&&privateHost))throw Error('Invalid canonical relay URL.');
const values={DB:db,PORT:port,BIND:bind,POLICY:resolve(v.policy),URL:serviceURL};
const template=readFileSync(resolve(repo,'relay/strfry.conf'),'utf8');
mkdirSync(db,{recursive:true});
mkdirSync(dirname(config),{recursive:true});
writeFileSync(config,template.replace(/@(\w+)@/g,(_,key)=>{
 if(!Object.hasOwn(values,key))throw Error('Unknown relay setting.');
 return JSON.stringify(values[key]);
}));
if(v['config-only'])process.exit(0);
// Stock strfry can exit before logging from deeply nested qualification checkouts.
const binary=v.binary.includes('/')?realpathSync(v.binary):v.binary;
const child=spawn(binary,['--config',config,'relay'],{stdio:'inherit',cwd:'/'});
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>child.kill(signal));
const exited=new Promise(resolve=>{child.once('error',error=>{console.error(error.message);resolve(1);});child.once('exit',(code,signal)=>resolve(code??(signal?1:0)));});
// Connection refusals can be immediate. Bound startup by elapsed time, within
// the 15s fixture and 20s acceptance limits, and still require a matching EOSE.
const deadline=performance.now()+10_000;
let ready=false,lastError;
while(child.pid&&child.exitCode===null&&child.signalCode===null&&performance.now()<deadline){
 try{await probeRelay(localURL,Math.min(1000,deadline-performance.now()));ready=true;break;}
 catch(error){lastError=error;await new Promise(r=>setTimeout(r,50));}
}
if(!ready){child.kill('SIGTERM');throw Error('Stock strfry readiness failed.',{cause:lastError});}
if(v['ready-file'])writeFileSync(v['ready-file'],localURL,{mode:0o600});
process.exitCode=await exited;
