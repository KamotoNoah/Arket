import type { Receipt, Trade } from "../protocol";
import { sameSignedFields } from "../trade/lifecycle";
import { details, verifyTradeConsent, type SignedTradeCommand } from "../trade/model";
import { retainMatchReceipts } from "../trade/storage";
import { RecoveryFailure } from "./types";

type SavedMatch = { id: string; signed: SignedTradeCommand };
const verified = Symbol("verified match");

// Only this module can stage a Match for the commands store. An archive page
// checks every receipt before it installs members and commits the batch.
export type VerifiedMatch = SavedMatch & { receipt: Receipt; readonly [verified]: true };

// An observed trade can wake a pending Take. Only its verified receipt can
// complete the command, even when the same consent appears in both replies.
export function matchingTakeTerms(trade: Trade, {signed}: SavedMatch) {
  const command = signed.command;
  if (command.action !== "match" || trade?.id !== command.trade_id || trade.taker !== command.actor) return;
  const terms = details(trade);
  const match = terms.takerConsent;
  if (match && match.signature === signed.signature && sameSignedFields(match.command,command)) return terms;
}

export function verifyMatchReceipt(saved: SavedMatch, receipt: Receipt): VerifiedMatch {
  const {id,signed} = saved;
  if (receipt?.command_id !== signed.command.command_id) throw new RecoveryFailure("invalid");
  const terms = matchingTakeTerms(receipt.trade,saved);
  if (!terms) throw new RecoveryFailure("invalid");
  verifyTradeConsent(receipt.trade,terms);
  return { id, signed, receipt, [verified]: true };
}

export async function retainMatchReceipt(saved: SavedMatch, receipt: Receipt, current: () => void) {
  const row = verifyMatchReceipt(saved,receipt);
  await retainMatchReceipts([row],current);
  current();
  return row.receipt;
}
