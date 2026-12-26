import {ed25519} from "@noble/curves/ed25519.js";
import {sha256} from "@noble/hashes/sha2.js";
import {COORDINATOR, NETWORK, hex} from "../protocol";
import {ServiceError, type CoordinatorChannel} from "../service";
import type {WalletKeys} from "./keys";
import type {TelegramStatus} from "./telegram";
import type {WalletCommand,WebPushStatus} from "./types";

// The observer changes with each unlock. Only the account that owns the
// coordinator recovery archive can change its alert destination.
export async function alertSettings(channel:CoordinatorChannel,keys:WalletKeys,observer:string,
  input:Extract<WalletCommand,{method:"telegram"|"webPush"}>,guard:()=>void){
  const encode=new TextEncoder();
  const push=input.method==="webPush";
  const request=JSON.stringify(input.request);
  const account=keys.coordinationPublicKey;
  const digest=hex(sha256(encode.encode(request)));
  for(let attempt=0; ;attempt++){
    guard();
    await channel.authenticateSession();
    guard();
    const at=Math.floor(Date.now()/1000);
    const proof=JSON.stringify([push?"arket.web-push.v1":"arket.telegram.v1",NETWORK,COORDINATOR,channel.connection.service,
      channel.publicKey,observer,account,at,digest]);
    const signature=hex(ed25519.sign(encode.encode(proof),keys.coordination));
    try {
      const payload={account,at,request,signature};
      const result=push?{webPush:await channel.call<WebPushStatus>("web_push",payload)}
        :{telegram:await channel.call<TelegramStatus>("telegram",payload)};
      guard();
      return result;
    } catch(error) {
      // The channel invalidates rejected sessions. Never reissue a settings
      // change just because its reply was lost.
      if(attempt || !(error instanceof ServiceError) || error.status!==401)throw error;
    }
  }
}
