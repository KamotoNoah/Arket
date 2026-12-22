import {randomUUID} from "node:crypto";
import {closeSync,constants,lstatSync,mkdirSync,openSync,readFileSync,readdirSync,renameSync,rmSync,writeFileSync,writeSync} from "node:fs";
import {basename,join} from "node:path";
import {walletName} from "./commands.ts";
import {CommandError} from "./errors.ts";

export type ProfileOwner="MCP"|"TUI"|"CLI";

export function profileBusy(directory:string,owner?:string){
  const match=/^(MCP|TUI|CLI) ([1-9]\d{0,9})$/.exec(owner??"");
  const who=match?`Arket ${match[1]} (PID ${match[2]})`:"another session";
  const help=match?.[1]==="MCP"?"Disconnect the Arket MCP server in your agent, then retry.":
    match?.[1]==="TUI"?"Press Ctrl+L or quit with q in that terminal, then retry.":
    match?.[1]==="CLI"?"Wait for that command to finish, then retry.":
    "Close the other TUI or disconnect the Arket MCP server, then retry.";
  return new CommandError("WALLET_BUSY",`Wallet "${basename(directory)}" is already open in ${who}. ${help}`);
}

export function profileStorageError(directory:string){
  return new CommandError("WALLET_STORAGE_UNAVAILABLE",
    `Cannot open storage for wallet "${basename(directory)}". Close any other TUI or MCP session using it. Check free disk space and write permissions, then retry.`);
}

function busy(error:unknown){
  return error instanceof Error&&"errcode" in error&&error.errcode===5; // SQLITE_BUSY
}

// Chromium headless shell can open the same directory twice and only fail
// when IndexedDB opens the vault. Hold an OS-backed SQLite writer lock before
// launch. A crash releases it automatically. The owner label is advisory only.
export async function claimProfile(directory:string,owner:ProfileOwner){
  const {DatabaseSync}=await import("node:sqlite");
  const label=join(directory,"session.owner");
  let lock:InstanceType<typeof DatabaseSync>|undefined;
  try{
    lock=new DatabaseSync(join(directory,"session.lock"),{timeout:0});
    lock.exec("BEGIN IMMEDIATE");
    const fd=openSync(label,constants.O_WRONLY|constants.O_CREAT|constants.O_TRUNC|constants.O_NOFOLLOW,0o600);
    try{writeSync(fd,owner+" "+process.pid);}finally{closeSync(fd);}
    return lock;
  }catch(error){
    lock?.close();
    if(busy(error)){
      let hint:string|undefined;
      try{hint=readFileSync(label,"utf8");}catch{/* The owner may still be starting. */}
      throw profileBusy(directory,hint);
    }
    throw profileStorageError(directory);
  }
}

function profileFiles<T>(work:()=>T,issue="Cannot access the wallet profiles."):T{
  try{return work();}
  catch(error){
    if(error instanceof CommandError)throw error;
    const code=(error as NodeJS.ErrnoException).code;
    if(code==="ENOSPC"||code==="EDQUOT")
      throw new CommandError("STORAGE_FULL",issue+" Free up disk space and retry.");
    throw new CommandError("WALLET_STORAGE_UNAVAILABLE",issue+" Check free disk space and file permissions.");
  }
}
function valid(name:string){
  if(!walletName.test(name))throw new CommandError("INVALID_ARGUMENT","Use 1–48 letters, digits, - or _ for the wallet name. Start with a letter or digit.");
  return name;
}

export function walletProfiles(root:string){
  const profiles=join(root,"wallets"),selection=join(root,"active");
  const path=(name:string)=>join(profiles,valid(name));
  // A completed setup records exactly one account digest. Never treat a torn
  // marker, a directory or a linked profile as an independent wallet.
  function readMarker(directory:string){
    const file=join(directory,"ready");
    const marker=lstatSync(file,{throwIfNoEntry:false});
    if(!marker?.isFile()||marker.size!==64)return;
    const value=readFileSync(file,"utf8");
    return /^[a-f0-9]{64}$/.test(value)?value:undefined;
  }
  function savedProfiles(){
    return profileFiles(()=>{
      if(!lstatSync(profiles,{throwIfNoEntry:false}))return [];
      return readdirSync(profiles,{withFileTypes:true}).flatMap(entry=>{
        if(!entry.isDirectory()||!walletName.test(entry.name))return [];
        const identity=readMarker(join(profiles,entry.name));
        return identity?[{name:entry.name,identity}]:[];
      });
    });
  }
  function checkSetup(name:string,optional=false){
    const directory=path(name);
    return profileFiles(()=>{
      const entry=lstatSync(directory,{throwIfNoEntry:false});
      if(!entry)return false;
      if(entry.isDirectory()&&readMarker(directory))return true;
      if(optional)return false;
      throw new CommandError("WALLET_INCOMPLETE",
        `Setup for wallet "${name}" is incomplete. Wait for setup to finish or choose another name. Keep the existing wallet files.`);
    });
  }
  function known(name:string){
    if(!checkSetup(name))throw new CommandError("WALLET_NOT_FOUND","Wallet not found. See wallet list.");
    return name;
  }
  function selected(){
    // A missing profile must never select another wallet or block wallet switch.
    return profileFiles(()=>{
      const file=lstatSync(selection,{throwIfNoEntry:false});
      if(!file?.isFile()||file.size>48)return;
      const name=readFileSync(selection,"utf8");
      return walletName.test(name)&&checkSetup(name,true)?name:undefined;
    });
  }
  function select(name:string,saved=false){
    if(!saved)known(name);
    const tmp=selection+"-"+randomUUID();
    const issue=saved?`Wallet "${name}" was saved but could not be selected.`:`Could not select wallet "${name}".`;
    profileFiles(()=>{
      try{
        writeFileSync(tmp,name,{mode:0o600,flag:"wx"});
        renameSync(tmp,selection);
      }catch(error){
        if((error as NodeJS.ErrnoException).code!=="EEXIST")rmSync(tmp,{force:true});
        throw error;
      }
    },issue+` Use --wallet ${name} for this wallet.`);
    return name;
  }
  function available(name:string){
    profileFiles(()=>mkdirSync(profiles,{recursive:true,mode:0o700}));
    if(checkSetup(name))throw new CommandError("WALLET_EXISTS","Wallet name already in use. Choose another name.");
  }
  async function reserve(name:string){
    // Load SQLite before reserving the directory. Publication and selection
    // can then complete together without yielding to a session close.
    const {DatabaseSync}=await import("node:sqlite");
    const directory=path(name);
    profileFiles(()=>{
      // A concurrent setup could claim the name during the prompts.
      try{mkdirSync(directory,{mode:0o700});}
      catch(error){
        if((error as NodeJS.ErrnoException).code==="EEXIST")available(name);
        throw error;
      }
    });
    let saved=false;
    return {
      directory,
      save(identity:string){
        // Different profile names can be importing the same account. Hold a
        // setup lock only across the duplicate check and publication.
        profileFiles(()=>{
          const lock=new DatabaseSync(join(profiles,"setup.lock"),{timeout:5000});
          try{
            lock.exec("BEGIN IMMEDIATE");
            if(savedProfiles().some(other=>other.identity===identity))
              throw new CommandError("WALLET_EXISTS","That wallet is already saved. Switch to the existing profile.");
            writeFileSync(join(directory,"ready"),identity,{flag:"wx",mode:0o600,flush:true});
            saved=true;
          }catch(error){
            if(busy(error))throw new CommandError("WALLET_BUSY","Another wallet setup is in progress. Wait a moment and try again.");
            throw error;
          }finally{lock.close();}
        });
        return select(name,true);
      },
      discardUnfinished(){
        // A completed wallet is usable by name even when the default selection failed.
        if(!saved)profileFiles(()=>{
          if(lstatSync(directory,{throwIfNoEntry:false})?.isDirectory())rmSync(directory,{recursive:true});
        });
      },
    };
  }
  return {
    selected,select:(name:string)=>select(name),available,reserve,known,
    directory:(name:string)=>path(known(name)),
    list:()=>savedProfiles().map(row=>row.name).sort(),
  };
}
