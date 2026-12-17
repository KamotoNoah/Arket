import {readFile,writeFile,mkdir,cp,rm,readdir,realpath,chmod} from 'node:fs/promises';
import {resolve,relative,dirname,isAbsolute} from 'node:path';
import {execFileSync} from 'node:child_process';
const source=await realpath(process.argv[2]),destination=resolve('patches');
const output=resolve('.local/sdk-pack/output');await mkdir(output,{recursive:true});
const {dependencies}=JSON.parse(await readFile('package.json','utf8'));
const verify=process.argv.includes('--verify');
let sdkVersion;
for(const directory of ['sdk','swap']){
  const name='@arkade-os/'+directory;
  const match=/^file:patches\/(arkade-os-(sdk|swap)-(\d+\.\d+\.\d+-arket\.\d+)\.tgz)$/.exec(dependencies[name]);
  if(match?.[2]!==directory)throw new Error('Expected a pinned local archive for '+name);
  const [,file,,version]=match;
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
  if(directory==='sdk')sdkVersion=version;
  else pkg.dependencies['@arkade-os/sdk']=sdkVersion;
  delete pkg.scripts;
  await writeFile(resolve(stage,'package.json'),JSON.stringify(pkg,null,2)+'\n');
  await cp(resolve(root,'README.md'),resolve(stage,'README.md'));
  // This upstream revision declares MIT in its manifests and ships no LICENSE file.
  await cp(resolve('web/public/licenses/arkade-typescript.txt'),resolve(stage,'LICENSE'));
  await chmod(resolve(stage,'LICENSE'),0o644);
  execFileSync('npm',['pack','--ignore-scripts','--pack-destination',output],{cwd:stage,stdio:['ignore','ignore','inherit']});
  const built=resolve(output,file),pinned=resolve(destination,file);
  if(!verify)await cp(built,pinned);
  else if(!(await readFile(built)).equals(await readFile(pinned)))
    throw new Error('SDK patch build differs from '+file);
}
