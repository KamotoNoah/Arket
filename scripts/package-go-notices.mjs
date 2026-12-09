// Collect notices from the exact module graph used by the packaged Go binary.
import {execFileSync} from "node:child_process";
import {existsSync,readFileSync,readdirSync,writeFileSync} from "node:fs";
import {join} from "node:path";

const [destination,...tags]=process.argv.slice(2);
const modules=execFileSync("go",["list","-deps",...tags,"-f",
  "{{with .Module}}{{if not .Main}}{{.Path}}\t{{.Version}}\t{{.Dir}}{{end}}{{end}}","./cmd/arket"],{cwd:"server",encoding:"utf8"});
const goroot=execFileSync("go",["env","GOROOT"],{encoding:"utf8"}).trim();
const runtimeLicenses=[join(goroot,"LICENSE"),"/usr/share/licenses/go/LICENSE"];
const runtimeLicense=runtimeLicenses.find(path=>existsSync(path));
if(!runtimeLicense)throw Error("Missing Go runtime license. Checked "+runtimeLicenses.join(", "));
const notices=["Go runtime",readFileSync(runtimeLicense,"utf8")];
for(const row of [...new Set(modules.split("\n").filter(Boolean))].sort()){
  const [name,version,dir]=row.split("\t");
  const files=readdirSync(dir,{withFileTypes:true}).filter(f=>f.isFile()&&/^(license|licence|copying|notice)([.-]|$)/i.test(f.name));
  if(!files.length)throw Error("Missing package notice for "+name);
  for(const file of files.sort((a,b)=>a.name.localeCompare(b.name))){
    notices.push(name+" "+version+" / "+file.name,readFileSync(join(dir,file.name),"utf8"));
  }
}
writeFileSync(destination,notices.join("\n\n"));
