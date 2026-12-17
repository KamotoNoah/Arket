// Pin only the disposable test build to the loopback provider. A browser or
// coordinator release always uses the checked-in chain profiles.
import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import {cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {join, resolve} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {bech32} from "@scure/base";
import {artifactRoot} from "./artifact-root.mjs";

const {ARKET_REGTEST_ARK_URL:url="http://127.0.0.1:7070",ARKET_REGTEST_ARK_CONTAINER:container="arkd",
  ARKET_REGTEST_ARK_DATADIR:dataDir="/tmp/arket-renew-e2e"}=process.env;
assert.match(url,/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[1-9]\d{0,4}$/);
assert.ok(container && dataDir,"Set the regtest container and wallet directory.");
const info = await (await fetch(url+"/v1/info", {redirect:"error", signal:AbortSignal.timeout(5000)})).json();
assert.equal(info.network, "regtest");
const {prefix, words} = bech32.decode(info.forfeitAddress);
assert.ok(prefix === "bcrt" && words[0] === 0 && words.length === 33, "Expected a regtest P2WPKH forfeit address");
const script = "0014" + Buffer.from(bech32.fromWords(words.slice(1))).toString("hex");
const profile = resolve("server/internal/deployment/mutinynet.go");
const go = readFileSync(profile,"utf8");
const pin = go.match(/ForfeitScript\s*=\s*"([0-9a-f]{44})"/)?.[1];
const wallet = readFileSync("web/src/deployment.ts","utf8");
assert.ok(pin && wallet.includes(pin), "Wallet and coordinator chain profiles differ");
const delaySeconds=Number(info.unilateralExitDelay),pinDelay=go.match(/ExitDelay\s*=\s*(\d+)/)?.[1];
assert.ok(Number.isSafeInteger(delaySeconds)&&delaySeconds>0&&pinDelay&&wallet.includes("exitDelay: "+pinDelay));

// All journeys use the same isolated wallet. Check the balance between tests
// so a missing return stops the sequence before any further funding.
const artifacts=artifactRoot();
const cli=command=>JSON.parse(execFileSync("docker",["exec",container,"ark","--datadir",dataDir,command],{encoding:"utf8",timeout:15000}));
const config=cli("config");
assert.ok(config.network==="regtest"&&config.server_url==="http://localhost:7070"&&config.signer_pubkey===info.signerPubkey,"Local regtest wallet and operator must match");
const balance=()=>cli("balance").offchain_balance.total;
const initial=balance();
assert.ok(Number.isSafeInteger(initial)&&initial>=25200,"Fund the disposable regtest wallet with at least 25,200 synthetic sats");
const env = {...process.env, ARKET_TEST_LOCAL_PAIRING:"1", ARKET_TEST_LOCAL_PENALTY:"1",
  GOCACHE:process.env.GOCACHE||join(artifacts,"go-build-cache"),GOMODCACHE:process.env.GOMODCACHE||join(artifacts,"go-mod-cache"),
  TMPDIR:join(artifacts,"tmp"),ARKET_REGTEST_ARK_CONTAINER:container,ARKET_REGTEST_ARK_DATADIR:dataDir,
  ARKET_REGTEST_ARK_URL:url, ARKET_TEST_RENEWAL_ROOT:"", ARKET_TEST_FORFEIT_SCRIPT:""};
async function check(test,pkg,overlay,root,renew=false){
  const run=spawnSync("go",["test","-p=1","-count=1",...(overlay?["-overlay="+overlay]:[]),"-run","^"+test+"$","-v",pkg],{
    cwd:"server",encoding:"utf8",stdio:["ignore","pipe","inherit"],env:root?{...env,ARKET_TEST_RENEWAL_ROOT:root,ARKET_TEST_FORFEIT_SCRIPT:renew?script:""}:env,
  });
  if(run.error)throw run.error;
  process.stdout.write(run.stdout);
  assert.ok(run.status===0&&run.stdout.includes("--- PASS: "+test+" ("),test+" must run and pass");
  const deadline=Date.now()+15000;
  let total=balance();
  while(total!==initial&&Date.now()<deadline){await delay(250);total=balance();}
  assert.equal(total,initial,"The local wallet balance changed. Check the original operations before retrying.");
  console.log("Verified return of all test funds. Wallet balance",total);
}
await check("TestMakerPenaltyRegtest","./internal/market");

const root = mkdtempSync(join(artifacts,"tmp","escrow-regtest-"));
try {
  for (const path of ["package.json","node_modules","server"]) symlinkSync(resolve(path),join(root,path));
  // Both trees must resolve imports against the disposable chain profile.
  for(const path of ["web/src","web/test"])cpSync(path,join(root,path),{recursive:true});
  writeFileSync(join(root,"web/src/deployment.ts"), wallet.replace(pin,script).replace("exitDelay: "+pinDelay,"exitDelay: "+delaySeconds));
  const replacement = join(root,"regtest.go"), overlay = join(root,"overlay.json");
  writeFileSync(replacement,go.replace(pin,script).replace(/ExitDelay\s*=\s*\d+/,"ExitDelay = "+delaySeconds));
  writeFileSync(overlay,JSON.stringify({Replace:{[profile]:replacement}}));
  await check("TestSellerPairingRegtest","./internal/httpapi",overlay,root);
  await check("TestSellerPairingRegtest","./internal/httpapi",overlay,root,true);
} finally {
  rmSync(root,{recursive:true,force:true});
}
