import {closeSync,constants,openSync,readFileSync,writeSync} from "node:fs";
import {basename,join} from "node:path";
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
    if(error instanceof Error&&"errcode" in error&&error.errcode===5){ // SQLITE_BUSY
      let hint:string|undefined;
      try{hint=readFileSync(label,"utf8");}catch{/* The owner may still be starting. */}
      throw profileBusy(directory,hint);
    }
    throw profileStorageError(directory);
  }
}
