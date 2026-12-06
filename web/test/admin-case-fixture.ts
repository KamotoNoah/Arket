import { ArkAddress, CSVMultisigTapscript, MultisigTapscript, VtxoScript } from "@arkade-os/sdk";
import { boardingFixture } from "./boarding-fixture";
import { tradeCryptoFixture } from "./trade-fixture";
import { signDisputeRefresh } from "../src/wallet/trade";
import { signTrade } from "../src/wallet/keys";
import { encryptEvidence, chatTranscriptDigest } from "../src/wallet/dispute";
import { binding, tradeCommandBytes, type TradeCommand } from "../src/trade/model";
import { NETWORK, COORDINATOR, hex } from "../src/protocol";
import { escrowContract } from "../src/wallet/contracts";


export async function installSubmittedCase(network:Awaited<ReturnType<typeof boardingFixture>>,f:Awaited<ReturnType<typeof tradeCryptoFixture>>){
    f.data.operator = network.info.signerPubkey.slice(2);
    const operator = Uint8Array.from(f.data.operator.match(/../g)!, value => parseInt(value, 16));
    const address = (pubkey: Uint8Array) => {
      const script = new VtxoScript([CSVMultisigTapscript.encode({ pubkeys: [pubkey], timelock: { type: "seconds", value: 2048n } }).script,
        MultisigTapscript.encode({ pubkeys: [pubkey, operator] }).script]);
      return new ArkAddress(operator, script.pkScript.slice(2), "tark").encode();
    };
    f.data.maker.address = address(await f.buyer.bitcoin.xOnlyPublicKey());
    f.data.taker!.address = address(await f.seller.bitcoin.xOnlyPublicKey());
    f.data.feeAddress = address(await f.arbiter.xOnlyPublicKey());
    f.trade.details = JSON.stringify(f.data);
    for (const lock of f.data.locks) lock.script = hex(escrowContract(binding(f.trade, lock.role)).pkScript);
    f.trade.details = JSON.stringify(f.data);
    const refresh = await signDisputeRefresh(f.buyer, f.buyerMember, f.trade);
    const sign = (command: TradeCommand) => ({ command, signature: signTrade(tradeCommandBytes(command), f.buyer, f.trade.id) });
    const dispute: TradeCommand = { command_id: crypto.randomUUID(), actor: f.buyerMember.actor, action: "dispute", trade_id: f.trade.id,
      expected_revision: f.trade.revision, network: NETWORK, coordinator: COORDINATOR,
      payload: JSON.stringify({ generation: f.data.generation, previousState: "payment_sent", locks: f.data.locks, refresh }) };
    f.data.dispute = sign(dispute); f.data.outcome = "dispute";
    f.data.disputeTranscript = []; f.data.disputeTranscriptDigest = chatTranscriptDigest([]);
    delete f.data.payout; delete f.data.releaseConsent;
    f.trade.state = "disputed"; f.trade.details = JSON.stringify(f.data);
    const ciphers = encryptEvidence(f.buyer, f.trade, { statement: "I sent the agreed payment.\nPlease review the exact trade.", chatDisclosure: "none", messages: [] });
    const evidence = sign({ ...dispute, command_id: crypto.randomUUID(), action: "evidence", payload: JSON.stringify({ generation: f.data.generation,
      dispute: dispute.command_id, ciphers, chatDisclosure: "none", chatIDs: [] }) });
    f.data.evidence = { [f.buyerMember.actor]: evidence }; f.trade.details = JSON.stringify(f.data);
    await network.installTrade(f.trade);
    return evidence;
}
