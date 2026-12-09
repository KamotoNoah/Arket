// Include the installed production dependency tree, including code in workers
// and the private administration helper that the page bundler cannot see.
import {readFileSync,readdirSync,writeFileSync} from "node:fs";
import {join} from "node:path";

const lock=JSON.parse(readFileSync("package-lock.json","utf8"));
const notices=[];
for(const [dir,entry] of Object.entries(lock.packages)){
  if(!dir||entry.dev)continue;
  let metadata;
  try{metadata=JSON.parse(readFileSync(join(dir,"package.json"),"utf8"));}
  catch(error){if(entry.optional&&error.code==="ENOENT")continue;throw error;}
  notices.push(metadata.name+" "+metadata.version+" — "+(metadata.license??"No license declared in package metadata"));
  const files=readdirSync(dir,{withFileTypes:true}).filter(f=>f.isFile()&&/^(licen[sc]e|unlicense|copying|notice)([.-]|$)/i.test(f.name));
  for(const file of files.sort((a,b)=>a.name.localeCompare(b.name)))notices.push(readFileSync(join(dir,file.name),"utf8"));
}
writeFileSync(process.argv[2],notices.join("\n\n"));
