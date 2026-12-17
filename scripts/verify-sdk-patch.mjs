import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
const json=async path=>JSON.parse(await readFile(new URL('../'+path,import.meta.url),'utf8'));
const {dependencies}=await json('package.json');
const {packages}=await json('package-lock.json');
for(const name of ['sdk','swap']){
  const id='@arkade-os/'+name,path='node_modules/'+id;
  const installed=await json(path+'/package.json'),locked=packages[path];
  const file='patches/arkade-os-'+name+'-'+installed.version+'.tgz';
  if(installed.name!==id||locked?.version!==installed.version||locked.resolved!=='file:'+file||dependencies[id]!==locked.resolved)
    throw new Error('Unexpected SDK dependency pin: '+id);
  const bytes=await readFile(new URL('../'+file,import.meta.url));
  const integrity='sha512-'+createHash('sha512').update(bytes).digest('base64');
  if(locked.integrity!==integrity)throw new Error('SDK artifact and lock integrity differ: '+id);
}
console.log('Pinned SDK/swap patch artifacts and installed versions verified.');
