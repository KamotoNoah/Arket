// Reproducibly patched Go Nostr client; never edit the module cache.
import {readFileSync,readdirSync,existsSync,mkdirSync,mkdtempSync,cpSync,chmodSync,renameSync,rmSync,symlinkSync,lstatSync,readlinkSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {join,dirname} from 'node:path';

import {artifactRoot} from './artifact-root.mjs';
const repo=dirname(dirname(fileURLToPath(import.meta.url)));
const artifacts=artifactRoot();
const pins=JSON.parse(readFileSync(join(repo,'patches/nostr-native-relay.json'),'utf8'));
const sha=data=>createHash('sha256').update(data).digest('hex');
function treeHash(dir){
 const hash=createHash('sha256');
 const visit=(dir,prefix='')=>{for(const name of readdirSync(dir).sort()){
  const path=join(dir,name),relative=prefix+name,stat=lstatSync(path);
  if(stat.isDirectory())visit(path,relative+'/');
  else if(stat.isFile())hash.update(relative+'\0').update(readFileSync(path)).update('\0');
  else throw Error('Unexpected file in pinned Nostr client source.');
 }};
 visit(dir);return hash.digest('hex');
}
const cache=join(artifacts,'native-relay-deps');mkdirSync(cache,{recursive:true});
for(const pin of pins){
const patch=join(repo,'patches','nostr-native-relay.patch');
if(sha(readFileSync(patch))!==pin.patch)throw Error('Native relay patch checksum mismatch.');
if(!readFileSync(join(repo,'server/go.mod'),'utf8').includes(`${pin.module} ${pin.version}`))throw Error('Native relay module pin mismatch.');
const target=join(cache,`${pin.local}-${pin.version}-${pin.patch}`);
if(!existsSync(target)){
 const temp=mkdtempSync(join(cache,'prepare-'));
 try{
  const env={...process.env,GOWORK:'off',TMPDIR:join(artifacts,'tmp'),GOTMPDIR:join(artifacts,'tmp'),GOCACHE:join(artifacts,'go-build-cache'),GOMODCACHE:join(artifacts,'go-mod-cache')};
  const source=JSON.parse(execFileSync('go',['mod','download','-json',`${pin.module}@${pin.version}`],{cwd:temp,env,encoding:'utf8'}));
  if(source.Sum!==pin.source)throw Error('Native relay upstream checksum mismatch.');
  cpSync(source.Dir,temp,{recursive:true});
  const writable=dir=>{chmodSync(dir,0o755);for(const entry of readdirSync(dir)){const path=join(dir,entry);if(lstatSync(path).isDirectory())writable(path);else chmodSync(path,0o644);}};
  writable(temp);
  execFileSync('git',['apply','--whitespace=error-all',patch],{cwd:temp});
  if(treeHash(temp)!==pin.tree)throw Error('Patched Nostr client source checksum mismatch.');
  try{renameSync(temp,target);}catch(error){if(!['EEXIST','ENOTEMPTY'].includes(error.code))throw error;}
 }finally{rmSync(temp,{recursive:true,force:true});}
}
if(treeHash(target)!==pin.tree)throw Error('Installed Nostr client source checksum mismatch.');
const local=join(repo,'.local');mkdirSync(local,{recursive:true});
const link=join(local,pin.local);
if(existsSync(link)&&!lstatSync(link).isSymbolicLink())throw Error('Refusing to replace Nostr client source directory.');
if(!existsSync(link)||readlinkSync(link)!==target){
 const next=join(local,`${pin.local}-${process.pid}`);symlinkSync(target,next);renameSync(next,link);
}
}
console.log('Pinned upstream Nostr client sources and patches verified.');
