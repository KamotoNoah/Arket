// Build stock strfry from pinned Git objects with a snapshot of the Debian
// toolchain. The compiler has no network access. Only verified output is cached.
import {readFileSync,existsSync,mkdirSync,renameSync,copyFileSync,symlinkSync,rmSync,lstatSync,readlinkSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {dirname,join} from 'node:path';
import {artifactRoot} from './artifact-root.mjs';
const repo=dirname(dirname(fileURLToPath(import.meta.url)));
const artifacts=artifactRoot();
if(!process.argv.includes('--locked')){
 execFileSync('flock',['-x',join(artifacts,'strfry-build.lock'),process.execPath,fileURLToPath(import.meta.url),'--locked',...(process.argv.includes('--rebuild')?['--rebuild']:[])],{stdio:'inherit'});
 process.exit(0);
}
const pin=JSON.parse(readFileSync(join(repo,'relay/strfry.json'),'utf8'));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const cache=join(artifacts,'stock-strfry');mkdirSync(cache,{recursive:true});
const binary=join(cache,`strfry-${pin.commit}-${pin.binary}`);
const env={...process.env,TMPDIR:join(artifacts,'tmp'),GOTMPDIR:join(artifacts,'tmp'),GOCACHE:join(artifacts,'go-build-cache'),GOMODCACHE:join(artifacts,'go-mod-cache')};
if(!existsSync(binary)||process.argv.includes('--rebuild')){
 const source=join(artifacts,`strfry-source-${pin.commit}`);
 if(!existsSync(join(source,'.git'))){
  mkdirSync(source,{recursive:true});
  execFileSync('git',['init',source]);
  execFileSync('git',['-C',source,'remote','add','origin',pin.repository]);
  execFileSync('git',['-C',source,'fetch','--depth=1','--no-tags','origin',pin.commit],{stdio:'inherit'});
  execFileSync('git',['-C',source,'checkout','--detach','FETCH_HEAD']);
  execFileSync('git',['-C',source,'submodule','update','--init','--recursive','--depth=1','--jobs=2'],{stdio:'inherit'});
 }
 if(execFileSync('git',['-C',source,'rev-parse','HEAD'],{encoding:'utf8'}).trim()!==pin.commit)throw Error('strfry commit mismatch.');
 if(execFileSync('git',['-C',source,'rev-list','--count','HEAD'],{encoding:'utf8'}).trim()!=='1'||execFileSync('git',['-C',source,'tag','--list'],{encoding:'utf8'}).trim())throw Error('strfry build requires the pinned shallow, tag-free checkout.');
 const modules=Object.fromEntries(execFileSync('git',['-C',source,'submodule','status','--recursive'],{encoding:'utf8'}).trimEnd().split('\n').map(line=>{if(!line.startsWith(' '))throw Error('Unpinned strfry submodule.');const [commit,path]=line.trim().split(/\s+/);return [path,commit];}));
 if(JSON.stringify(modules)!==JSON.stringify(pin.submodules))throw Error('strfry submodule pins mismatch.');
 for(const path of ['',...Object.keys(modules)]){
  execFileSync('git',['-C',join(source,path),'diff','--exit-code','HEAD','--']);
  if(execFileSync('git',['-C',join(source,path),'ls-files','--others','--exclude-standard'],{encoding:'utf8'}).trim())throw Error('Untracked source in pinned strfry checkout.');
  execFileSync('git',['-C',join(source,path),'clean','-ffdX']);
 }
 const builder=execFileSync('docker',['build','--platform=linux/amd64','--quiet','-'],{
  input:readFileSync(join(repo,'relay/strfry.Dockerfile')),encoding:'utf8',stdio:['pipe','pipe','inherit'],
 }).trim();
 if(!/^sha256:[a-f0-9]{64}$/.test(builder))throw Error('Missing strfry builder image ID.');
 execFileSync('docker',['run','--rm','--platform=linux/amd64','--read-only','--network=none','--log-driver=none',
  '--user',`${process.getuid()}:${process.getgid()}`,'--tmpfs','/tmp:exec',
  '--mount',`type=bind,src=${source},dst=/source`,'--workdir','/source',
  '-e','HOME=/tmp','-e',`SOURCE_DATE_EPOCH=${pin.epoch}`,builder],{stdio:'inherit',env});
 const built=join(source,'strfry');
 if(sha(readFileSync(built))!==pin.binary)throw Error('Rebuilt stock strfry checksum mismatch.');
 copyFileSync(built,binary+'.next');renameSync(binary+'.next',binary);
}
if(sha(readFileSync(binary))!==pin.binary)throw Error('Installed stock strfry checksum mismatch.');
const policySource=join(repo,'server/cmd/relay-policy/main.go');
const policy=join(cache,'policy-'+sha(readFileSync(policySource))+sha(Buffer.concat([readFileSync(join(repo,'server/go.mod')),execFileSync('go',['version'])])).slice(0,12));
if(!existsSync(policy)){execFileSync('go',['build','-trimpath','-buildvcs=false','-o',policy+'.next','./cmd/relay-policy'],{cwd:join(repo,'server'),env});renameSync(policy+'.next',policy);}
mkdirSync(join(repo,'.local'),{recursive:true});
for(const [name,target]of [['strfry',binary],['relay-policy',policy]]){
 const link=join(repo,'.local',name);
 if(existsSync(link)&&!lstatSync(link).isSymbolicLink())throw Error('Refusing to replace relay build output with a link.');
 if(!existsSync(link)||readlinkSync(link)!==target){const next=link+'.next';rmSync(next,{force:true});symlinkSync(target,next);renameSync(next,link);}
}
console.log('Pinned stock strfry executable and write policy prepared.');
