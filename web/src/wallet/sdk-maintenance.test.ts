import {test} from "node:test";
import assert from "node:assert/strict";
import {maintenanceCommand} from "./sdk-maintenance";
import type {WalletState} from "./types";

test("explicit maintenance admits reviews without authorizing a conflicting effect",async()=>{
 let connections=0,converted:string[]=[];
 const connect=async()=>{connections++;return {renew:async()=>"unused",conversion:async(action:string)=>{converted.push(action);}};};
 const read=()=>({marketRecoveryRequired:true});
 const publish=()=>assert.fail("no renewal view");
 await assert.rejects(maintenanceCommand({method:"renew"},connect,read,()=>false,publish),/saved reservations/);
 assert.equal(connections,0);
 await maintenanceCommand({method:"conversion",action:"review"},connect,read,()=>true,publish);
 await assert.rejects(maintenanceCommand({method:"conversion",action:"send",id:"review"},connect,read,()=>false,publish),/restoring reservations/);
 assert.deepEqual(converted,["review"]);
});

test("explicit renewal does not overwrite a newer pause or publish into a replaced session",async()=>{
 let release!:()=>void,reading=true;
 let stage:WalletState["renewal"];
 const held=new Promise<void>(resolve=>{release=resolve;});
 const connect=async()=>({conversion:async()=>{},renew:async()=>{await held;return {stage:"Nothing eligible"};}});
 const read=()=>{if(!reading)throw new Error("Wallet session changed.");return {renewal:stage};};
 const publish=()=>assert.fail("stale renewal publication");
 const first=maintenanceCommand({method:"renew"},connect,read,()=>false,publish);
 await Promise.resolve();
 const paused={phase:"paused",stage:"Known outcome is unavailable"} as const;
 stage=paused;
 release();await first;
 assert.equal(stage,paused);
 const second=maintenanceCommand({method:"renew"},connect,read,()=>false,publish);
 await Promise.resolve();reading=false;
 await assert.rejects(second,/Wallet session changed/);
});
