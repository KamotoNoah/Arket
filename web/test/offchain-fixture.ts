import {
  SingleKey,
  P2A,
  DelegateVtxo,
  DefaultVtxo,
  CSVMultisigTapscript,
  buildOffchainTx,
  Transaction,
  type OperatorProvider,
  type Identity,
} from "@arkade-os/sdk";
import {financialPSBT,psbtString,type PendingTx} from "../src/wallet/psbt";
import { hex } from "../src/protocol";
import {generateSecretKey,getPublicKey} from "nostr-tools/pure";
import {sealStandingWindow} from "../src/wallet/standing-window";

export function fixtureStanding(trade:string,actor:string){
  const service=getPublicKey(generateSecretKey());
  return sealStandingWindow(crypto.getRandomValues(new Uint8Array(32)),service,{purpose:"open",initial:{new:true}},trade,actor);
}

// Synthetic outpoints and random keys only. The real SDK builds/signs every byte;
// no operator, Bitcoin service or funded wallet is used by this fixture.
export async function offchainFixture(outputScript?: (operator: string) => Uint8Array, chainedInput=false, delegatedInput=false, owner?:Identity, zeroFee=false) {
  const identity = owner??SingleKey.fromRandomBytes();
  const operator = SingleKey.fromRandomBytes();
  const [userKey, operatorKey] = await Promise.all([
    identity.xOnlyPublicKey(),
    operator.xOnlyPublicKey(),
  ]);
  const options={pubKey:userKey,serverPubKey:operatorKey,csvTimelock:{type:"seconds" as const,value:86_016n}};
  const script = delegatedInput
    ? new DelegateVtxo.Script({...options,delegatePubKey:await SingleKey.fromRandomBytes().xOnlyPublicKey()})
    : new DefaultVtxo.Script(options);
  const serverUnrollScript = CSVMultisigTapscript.encode({
    pubkeys: [operatorKey],
    timelock: { type: "seconds", value: 86_016n },
  });
  let root=new Transaction({version:2});
  let anchor:Transaction|undefined;
  if(chainedInput) {
    anchor=new Transaction({version:2});anchor.addInput({txid:"01".repeat(32),index:0});
    anchor.addOutput({script:script.pkScript,amount:151000n});
    root.addInput({txid:anchor.id,index:0,witnessUtxo:{script:script.pkScript,amount:151000n},tapLeafScript:[script.forfeit()]});
  } else root.addInput({txid:"01".repeat(32),index:0});
  root.addOutput({script:script.pkScript,amount:150_000n});
  if(chainedInput) { root=await operator.sign(await identity.sign(root)); root.finalize(); }
  const inputs = [
    {
      txid: root.id,
      vout: 0,
      value: 150_000,
      tapTree: script.encode(),
      tapLeafScript: script.forfeit(),
    },
  ];
  const outputs = [{ script: outputScript?.(hex(operatorKey)) ?? script.pkScript, amount: zeroFee?150_000n:149_000n }];
  const built = buildOffchainTx(inputs, outputs, serverUnrollScript);
  // These fee-bearing requests exercise retained records. SDK 0.5 puts residual
  // sats in its anchor by default; construct the explicit miner fee with its
  // public transaction API. Current zero-fee fixtures use the unmodified builder.
  if (!zeroFee) {
    for (let i=0; i<built.arkTx.outputsLength; i++) {
      if (hex(built.arkTx.getOutput(i).script!)===hex(P2A.script)) built.arkTx.updateOutput(i,{amount:0n});
    }
  }
  const request = {
    signedArkTx: psbtString(await identity.sign(built.arkTx)),
    checkpointTxs: built.checkpoints.map(psbtString),
  };
  const pending = new Map<string, PendingTx>();
  const finalized = new Set<string>();
  const calls = {
    submit: [] as (typeof request)[],
    finalize: [] as { arkTxid: string; finalCheckpointTxs: string[] }[],
    pending: 0,
  };
  const transport: Pick<
    OperatorProvider,
    "submitTx" | "finalizeTx" | "getPendingTxs"
  > = {
    async submitTx(signedArkTx, checkpointTxs) {
      calls.submit.push({ signedArkTx, checkpointTxs });
      const tx = await operator.sign(financialPSBT(signedArkTx));
      const response = {
        arkTxid: tx.id,
        finalArkTx: psbtString(tx),
        signedCheckpointTxs: await Promise.all(
          checkpointTxs.map(async (cp) =>
            psbtString(await operator.sign(financialPSBT(cp))),
          ),
        ),
      };
      pending.set(tx.id, response);
      return response;
    },
    async finalizeTx(arkTxid, finalCheckpointTxs) {
      calls.finalize.push({ arkTxid, finalCheckpointTxs });
      finalized.add(arkTxid);
      pending.delete(arkTxid);
    },
    async getPendingTxs() {
      calls.pending++;
      return [...pending.values()];
    },
  };
  return {
    identity,
    operatorKey,
    operatorIdentity:operator,
    script,
    inputs,
    outputs,
    serverUnrollScript,
    built,
    request,
    root,
    anchor,
    pending,
    finalized,
    calls,
    transport,
  };
}
