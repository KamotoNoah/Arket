import {readFile,writeFile,mkdir,cp,rm,readdir,realpath} from 'node:fs/promises';
import {resolve,relative,dirname,isAbsolute} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
const source=await realpath(process.argv[2]),destination=resolve('patches');
const output=resolve('.local/sdk-pack/output');await mkdir(output,{recursive:true});
const expected=process.argv.includes('--verify')?await readFile(resolve(destination,'sdk-durable-attempts.sha256'),'utf8'):undefined;
for(const [directory,version] of [['sdk','0.5.22-arket.1'],['swap','0.1.24-arket.1']]){
  const root=resolve(source,'packages',directory),stage=resolve('.local/sdk-pack',directory);
  await rm(stage,{recursive:true,force:true});await mkdir(stage,{recursive:true});
  await cp(resolve(root,'dist'),resolve(stage,'dist'),{recursive:true});
  // tsup emits absolute CJS source-map locations. Keep their meaning while
  // making archives independent of the directory used for the source rebuild.
  for(const file of await readdir(resolve(stage,'dist'),{recursive:true}))if(file.endsWith('.map')){
    const path=resolve(stage,'dist',file),map=JSON.parse(await readFile(path,'utf8'));
    const local=resolve(root,'dist',dirname(file));
    if(map.file&&isAbsolute(map.file))map.file=relative(local,map.file);
    if(map.sources)map.sources=map.sources.map(source=>isAbsolute(source)?relative(local,source):source);
    await writeFile(path,JSON.stringify(map));
  }
  const pkg=JSON.parse(await readFile(resolve(root,'package.json'),'utf8'));
  pkg.version=version;
  if(pkg.dependencies?.['@arkade-os/sdk'])pkg.dependencies['@arkade-os/sdk']='0.5.22-arket.1';
  delete pkg.scripts;
  await writeFile(resolve(stage,'package.json'),JSON.stringify(pkg,null,2)+'\n');
  await cp(resolve(root,'README.md'),resolve(stage,'README.md'));
  // This upstream revision declares MIT in its manifests and ships no LICENSE file.
  await cp(resolve('web/public/licenses/arkade-typescript.txt'),resolve(stage,'LICENSE'));
  execFileSync('npm',['pack','--ignore-scripts','--pack-destination',output],{cwd:stage,stdio:['ignore','ignore','inherit']});
}
const files=['arkade-os-sdk-0.5.22-arket.1.tgz','arkade-os-swap-0.1.24-arket.1.tgz'];
const hashes=await Promise.all(files.map(async file=>createHash('sha256').update(await readFile(resolve(output,file))).digest('hex')+'  '+file));
const manifest=hashes.join('\n')+'\n';
if(expected!==undefined&&expected!==manifest)throw new Error('SDK patch build is not byte-for-byte reproducible.');
for(const file of files)await cp(resolve(output,file),resolve(destination,file));
await writeFile(resolve(destination,'sdk-durable-attempts.sha256'),manifest);
