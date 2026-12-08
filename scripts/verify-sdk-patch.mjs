import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
for(const line of (await readFile(new URL('../patches/sdk-durable-attempts.sha256',import.meta.url),'utf8')).trim().split('\n')){
  const [expected,file]=line.split('  ');
  const actual=createHash('sha256').update(await readFile(new URL('../patches/'+file,import.meta.url))).digest('hex');
  if(actual!==expected)throw new Error('SDK patch artifact does not match: '+file);
}
const lock=JSON.parse(await readFile(new URL('../package-lock.json',import.meta.url),'utf8'));
for(const [name,version] of [['sdk','0.5.21-arket.1'],['swap','0.1.23-arket.1']]){
  const pkg=JSON.parse(await readFile(new URL('../node_modules/@arkade-os/'+name+'/package.json',import.meta.url),'utf8'));
  if(pkg.version!==version)throw new Error('Unexpected SDK dependency version: '+name);
  const bytes=await readFile(new URL('../patches/arkade-os-'+name+'-'+version+'.tgz',import.meta.url));
  const integrity='sha512-'+createHash('sha512').update(bytes).digest('base64');
  if(lock.packages['node_modules/@arkade-os/'+name]?.integrity!==integrity)throw new Error('SDK artifact and lock integrity differ: '+name);
}
console.log('Pinned SDK/swap patch artifacts and installed versions verified.');
