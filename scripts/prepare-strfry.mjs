// Build unmodified strfry with checksum-pinned source/submodules and Alpine
// compiler/library packages. All downloads, the sysroot and output stay external.
import {readFileSync,writeFileSync,existsSync,mkdirSync,renameSync,copyFileSync,symlinkSync,rmSync,lstatSync,readlinkSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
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
const run=promisify(execFile);
async function downloadPackage(pkg,path){
 const partial=path+'.part';
 let lastError;
 for(const url of [pkg.url,pkg.fallbackUrl].filter(Boolean)){
  for(let attempt=0;attempt<3;attempt++){
   try{
    await run('curl',['--fail','--silent','--show-error','--location','--connect-timeout','20',
     '--speed-limit','1024','--speed-time','60','--continue-at','-','--output',partial,url]);
   }catch(error){
    lastError=error;
    // A mirror without range support can still serve the whole package.
    if(error.code===33)rmSync(partial,{force:true});
    else if(![18,28,52,55,56,92].includes(error.code))break;
    continue;
   }
   if(sha(readFileSync(partial))!==pkg.sha256){
    rmSync(partial,{force:true});
    throw Error(`strfry build package checksum mismatch: ${pkg.file}`);
   }
   renameSync(partial,path);
   return;
  }
 }
 throw Error(`Pinned strfry build package unavailable: ${pkg.file}`,{cause:lastError});
}
const cache=join(artifacts,'stock-strfry');mkdirSync(cache,{recursive:true});
const binary=join(cache,`strfry-${pin.commit}-${pin.binary}`);
const env={...process.env,TMPDIR:join(artifacts,'tmp'),GOTMPDIR:join(artifacts,'tmp'),GOCACHE:join(artifacts,'go-build-cache'),GOMODCACHE:join(artifacts,'go-mod-cache')};
if(!existsSync(binary)||process.argv.includes('--rebuild')){
 const source=join(artifacts,`strfry-source-${pin.commit}`),inputs=join(artifacts,'strfry-build-inputs');
 mkdirSync(join(inputs,'apks'),{recursive:true});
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
 // No mutable package index participates in a rebuild. Each complete package
 // was selected/verified once and is now pinned by URL and SHA-256.
 for(let i=0;i<pin.packages.length;i+=4)await Promise.all(pin.packages.slice(i,i+4).map(async pkg=>{
  const path=join(inputs,'apks',pkg.file);
  if(!existsSync(path))await downloadPackage(pkg,path);
  if(sha(readFileSync(path))!==pkg.sha256)throw Error('Installed strfry build package checksum mismatch.');
 }));
 for(const dependency of pin.sources){
  const path=join(inputs,dependency.name+'.tar.gz');
  if(!existsSync(path)){
   const response=await fetch(dependency.url);if(!response.ok)throw Error('Pinned static library source unavailable.');
   const bytes=Buffer.from(await response.arrayBuffer());if(sha(bytes)!==dependency.sha256)throw Error('Static library source checksum mismatch.');
   writeFileSync(path+'.next',bytes);renameSync(path+'.next',path);
  }
  if(sha(readFileSync(path))!==dependency.sha256)throw Error('Installed static library source checksum mismatch.');
 }
 execFileSync('docker',['run','--rm','--read-only','--network=none','--log-driver=none','--entrypoint','/bin/sh',
  '--mount',`type=bind,src=${inputs},dst=/work`,
  '--mount',`type=bind,src=${source},dst=/work/root/source`,
  '--mount','type=bind,src=/dev/null,dst=/work/root/dev/null',
  '--mount',`type=bind,src=${join(repo,'scripts/build-strfry.sh')},dst=/build-strfry.sh,readonly`,
  '-e',`SOURCE_DATE_EPOCH=${pin.epoch}`,'-e',`BUILD_UID=${process.getuid()}`,'-e',`BUILD_GID=${process.getgid()}`,pin.builder,'/build-strfry.sh'],{stdio:'inherit',env});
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
