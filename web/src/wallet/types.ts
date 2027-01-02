import type {CorridorSwapRecord} from "@arkade-os/swap";
import type {Trade} from "../protocol";

// The deposit script and the renewal output it creates share this limit.
export const executorMaxFeeSats = 1_000;

// Display facts only: a finalize response is not observed completion. The SDK
// still owns eligibility, exact resumption and input exclusion independently.
export function lightningAttemptStatus(record:Pick<CorridorSwapRecord,"attempts">):"prepared"|"submitted"|undefined{
  let prepared=false;
  for(const {transaction} of record.attempts??[]){
    if(transaction.phase==="observed")continue;
    if(transaction.phase!=="prepared"||transaction.reconcileOnly)return "submitted";
    prepared=true;
  }
  return prepared?"prepared":undefined;
}

export function lightningRecordIssue(record:Pick<CorridorSwapRecord,"recovery"|"attempts">):"record_changed"|"attempt_missing"|undefined{
  if(record.recovery==="conflict")return "record_changed";
  if(record.recovery&&!record.attempts?.length)return "attempt_missing";
}

// RPC/display classification only. Pending observation grants no retry or
// dispatch authority. The SDK owns ordinary payments. The trade journal and
// scoped writer govern marketplace transactions.
export class FinancialPending extends Error {
  readonly code="financial_pending";
}
// Local serialization waits for its current owner, not provider retry backoff.
export class FinancialBusy extends FinancialPending {}
export class WalletPaymentPending extends FinancialPending {}
export class PairingObservationPending extends Error {
  constructor(readonly trade:import("../protocol").Trade){super("Confirming the paired deposit…");}
}
export class ProviderConfirmationRequired extends FinancialPending {
  constructor(message = "Waiting for payment confirmation. The funds for this payment are reserved.") { super(message); }
}

// Stream startup failed before registration. This permits a fresh user retry,
// unlike an interrupted effect with an unknown outcome.
export class BatchConnectionUnavailable extends Error {}

// A definitive answer written for the trader: a refusal or verification
// failure carrying no provider body, invoice or secret. It grants no retry,
// recovery or dispatch authority.
export class WalletRefusal extends Error {}

// Fresh wallet inputs cannot fund this step. Check again after the wallet
// changes, using the original approval and the normal financial queue.
export class TradeFundsUnavailable extends WalletRefusal {}

type PublishIssue =
  | {kind:"balance";shortfall:number}
  | {kind:"recovery"}
  | {kind:"wallet"}
  | {kind:"timing";suggestion?:{publicDuration:number;paymentOptions?:import("../trade/payment-timing").PaymentOption[]}};

export class PublishRefusal extends TradeFundsUnavailable {
  constructor(readonly issue:PublishIssue,message:string){super(message);}
}

export class RenewalPaused extends Error {
  constructor(readonly reason:"provider"|"fee"|"recovery",message:string){super(message);}
}

const recoveryReasons={
  "connect-failed":"Arket couldn’t connect to the backup service. Check your connection and try again.",
  "auth-failed":"The backup service couldn’t verify your wallet. Check the service address and try again.",
  "write-unacked":"The backup service didn’t confirm the save. Check your backups again.",
  "write-refused":"The backup service refused to save a record. Check the service in recovery settings.",
  "read-timeout":"The backup service took too long to return your records. Try again.",
  "read-refused":"The backup service refused to return your records. Check the service in recovery settings.",
  disconnected:"The connection closed before the backup check finished. Try again.",
  cooldown:"Arket is waiting before contacting the backup service again. Try again shortly.",
  "no-reader":"Arket isn’t ready to read your backups. Check your service addresses in recovery settings.",
};
export type RecoveryReason=keyof typeof recoveryReasons;
export type RecoveryIssue = {kind:"check_failed"|"bitcoin_unavailable"|"unavailable"|"incomplete"|"invalid"|"unresolved"|"authority";service?:string;reason?:RecoveryReason};
type LightningRecoveryIssue = "attempt_missing" | "record_changed";
const recoveryMessages:Record<RecoveryIssue["kind"],string>={
  check_failed:"The wallet could not finish the backup check. Reload Arket and check the backups again. Actions that depend on this check remain paused.",
  bitcoin_unavailable:"Arket could not check saved transactions with the Bitcoin service. Retry the backup check when the service is reachable.",
  unavailable:"Arket couldn’t check your saved records. Reconnect and try again.",
  incomplete:"Some recovery records are missing. Use the original backup services or a device that has the full records before continuing this action.",
  invalid:"Arket could not verify these recovery records. Keep the original copies. Actions that need these records are paused.",
  unresolved:"Arket cannot confirm whether a saved action completed. Check its details. Restoring a backup does not confirm its result.",
  authority:"This device's access to the saved action could not be checked. Check device access in Settings.",
};
// Only a classification and URL hostname cross the worker boundary. Never
// forward relay/provider bodies, event IDs, ciphertext or archive contents.
export class RecoveryFailure extends Error {
  readonly issue:RecoveryIssue;
  constructor(source:RecoveryIssue["kind"]|RecoveryIssue,message?:string,relay?:string,reason?:RecoveryReason){
    const issue=typeof source==="string"
      ?{kind:source,...(relay?{service:new URL(relay).hostname}:{}),...(reason?{reason}:{})}
      :source;
    super(message??recoveryMessage(issue));
    this.issue=issue;
  }
}
export function recoveryMessage(issue:RecoveryIssue){
  return issue.reason&&Object.hasOwn(recoveryReasons,issue.reason)?recoveryReasons[issue.reason]:recoveryMessages[issue.kind];
}

export type TorRoute = "idle" | "connecting" | "retrying" | "ready" | "reconnecting";
export type TradeProgressIntent=keyof typeof import("../trade/view").tradeProgressText;
export type TradeProgress={
  id:string;stage:string;pending:boolean;funding?:boolean;trade?:Trade;error?:string;
  intent?:TradeProgressIntent;phase?:Trade["state"];revision?:Trade["revision"];
  milestone?:"prepared"|"submitted"|"deposit"|"contribution";
  depositID?:string;
  takeRecovery?:"checking"|"returning"|"returned"|"refused";blocked?:"funds"|"wallet-payment"|"wallet-read";
};

export type WalletStorageIssue = "full" | "blocked" | "unavailable";
export const walletStorageMessage: Record<WalletStorageIssue,string> = {
  full: "Wallet storage is full. Free up space on this device and retry.",
  blocked: "Wallet storage is in use. Close other Arket windows and retry.",
  unavailable: "Wallet storage is unavailable. Check storage permissions and free space, then retry.",
};
export class WalletStorageError extends Error {
  constructor(readonly issue: WalletStorageIssue) { super(walletStorageMessage[issue]); }
}

export type WalletState = {
  torRoute?: TorRoute;
  status: "loading" | "empty" | "locked" | "backup" | "unlocked" | "unavailable";
  openingIssue?: WalletStorageIssue | "worker";
  loggingOut?:boolean;
  logoutError?:string;
  accountID?: string;
  sessionActor?: string;
  recoveryPublicKey?: string;
  address?: string;
  availableSats?: string;
  totalSats?:string;
  reservedSats?:string;
  recoverableSats?: string;
  pendingRecoverySats?: string;
  renewalSats?: string;
  connected: boolean;
  ordinaryCheckNeeded?:boolean;
  ordinaryOutcomeUnknown?:boolean;
  standing?:{count:number;tier:string};
  marketRecoveryRequired?:boolean;
  setupAvailable?: boolean;
  boardingEnabled?:boolean;
  lightningEnabled?:boolean;
  bitcoinDisputesAcceptance?:boolean;
  bitcoinDispute?:{trade:string;ruling:string;phase:"selected"|"funding"|"review"|"ready";
    funding?:import("./bitcoin-exit-funding").ExitFunding;review?:import("./bitcoin-dispute-execution").BitcoinDisputeReview;packageID?:string};
  receivingEnabled?:boolean;
  delegationEnabled?:boolean;
  readReceipts?:boolean;
  executorURL?:string;
  receiving?:{deposits?:{outpoint:string;value:number;confirmed:boolean}[];address?:string;pendingSats:string;stage:string;error?:string};
  conversion?:{phase:"needs_review"|"review"|"running"|"completed"|"paused";stage:string;id?:string;
    review?:import("./sdk-maintenance").ConversionReview;error?:string;unsubmitted?:true;
    pending?:{id:string;gross:string}[]};
  lightning?: {lnurl?:boolean;id?:string;invoice?:string;payAmount?:number;expectedAmount?:number;expiresAt?:number;refundAt?:number;
    phase:"creating"|"backup"|"waiting"|"collecting"|"claiming"|"ready"|"expired"|"paused";
    stage:string;error?:string;warning?:string;recoveryIssue?:LightningRecoveryIssue};
  lightningSend?:{target?:string;id?:string;invoice?:string;amount?:number;fundAmount?:number;validUntil?:number;refundAt?:number;funding?:string;saved?:boolean;attemptStatus?:"prepared"|"submitted";
    phase:"quoting"|"backup"|"review"|"funding"|"waiting"|"refunding"|"paid"|"refunded"|"paused"|"expired";
    stage:string;error?:string;diagnostic?:string;recoveryIssue?:LightningRecoveryIssue};
  relays?: string[];
  // Delivery state per case. "incomplete" means bounded catch-up could not
  // prove it reached every stored wrap; it is neither success nor a failure.
  recoveryLocations?:string[];
  recoveryIssue?:RecoveryIssue;
  recoveryVerified?: boolean;
  backupSync?:import("./backup-status").BackupStatus;
  recoveryRevision?: number;
  activityRevision?:number;
  discoveryVerified?: boolean;
  discoveryRequired?: boolean;
  preparation?: {
    phase: "connecting" | "discovery" | "records" | "ready" | "paused";
    message?: string;
    issue?:RecoveryIssue;
  };
  exitRecovery?: import("./exit-collector").ExitStatus;
  savedTradeExit?: string;
  bitcoinRecovery?:{packages:{outpoint:string;kind:string;value:number;needsPreparation?:true;sweepAddress?:string;sweepTxid?:string;sweepDelay?:import("@arkade-os/sdk").ExitDelay;spendCheckTxid?:string;sweepFee?:number;blocked?:string;feeParents?:string[];sponsorships?:import("./bitcoin-recovery").FeeSponsorship[]}[];feeBalance?:{confirmed:number;pending:number;reserved:number;pendingTxids?:string[]};feeAddress?:string;feeRate?:number;outpoint?:string;
    partialDeposits?:boolean;transactions?:{txid:string;status:"broadcast"|"confirmed"}[];quote?:{remaining:number;count:number;limit:number;retained:number};feeShortfall?:{outpoint:string;confirmed:number;topUp:number};phase:"review"|"running"|"waiting"|"done"|"paused";stage:string;error?:string};
  renewal?:{phase:"running"|"ready"|"paused";stage:string;error?:string;reason?:"provider"|"fee"|"recovery"|"outcome"};
  withdrawal?:{review?:import("./withdrawal").WithdrawalReview;id?:string;address?:string;amount?:string;fee?:string;txid?:string;confirmed?:boolean;
    phase:"review"|"running"|"broadcast"|"confirmed"|"paused";stage:string;error?:string};
  tradeProgress?:TradeProgress;
  tradeFeedback?:Record<string,Omit<TradeProgress,"trade">>;
  escrowConflicts?:Record<string,string>;
  tradeSync?:{id:string;wake:number};
  timings?:typeof import("./timings").timings;
  payment?: { id:string;address:string;amount:string;observed:boolean };
  financialRecovery?: { unresolved: number; exitTargets: number; backupPending: number; observed: number;
    pending?:{id:string;tradeID:string} };
  writer?: {
    owned: boolean;
    fence: string;
    expiresAt: string;
    operationID?:string;
    leaseExpired: boolean;
  };
};
export function receivingFee({payAmount,expectedAmount}:NonNullable<WalletState["lightning"]>){
  return payAmount !== undefined && expectedAmount !== undefined ? payAmount-expectedAmount : undefined;
}

export type LightningDetails=Pick<WalletState,"lightning"|"lightningSend">;
export type TradeActionRequest = Omit<Extract<WalletCommand,{method:"tradeAction"}>,"method">;

export type WalletCommand =
 | {method:"lock";notice?:number}
 | {method:"lockForRestart"}
 | {method:"yieldWriter";account:string}
 | {method:"cacheTrades";trades:import("../protocol").Trade[]}
 | {method:"offerPolicy";refresh?:boolean}
 | {method:"paymentInstructions";paymentMethod:string;currency:string}
 | {method:"offerPresets";values?:import("../trade/presets").OfferPreset[]}
 | {method:"tradeUpdateRead";mark?:import("./storage").TradeUpdateMark}
 | {method:"serviceWatch";watch:string;after?:string}
 | {method:"service";operation:import("../service").ServiceOperation;payload:unknown}
  | { method: "inspect"; handoff?:{ticket:string;capsule:import("./reload-session").ReloadCapsule} }
  | { method: "networkChanged" }
  | { method: "marketIdle"; idle:boolean }
  | { method: "resume" }
  | { method: "receiveView";open:boolean }
  | { method: "retryTorRelay" }
  | {method:"destination";value:string}
  | { method: "create" }
  | { method: "restore"; password: string; phrase: string; ordinaryOnly?:boolean; reloadTicket?:string }
  | ({ method: "unlock"; reloadTicket?:string } & ({password:string}|{device:{binding:string;key:Uint8Array<ArrayBuffer>}}))
  | { method: "deviceVaultKey"; binding:string; password:string }
  | { method: "protect"; password: string; reloadTicket?:string }
  | { method: "reveal"; password: string }
  | { method: "recovery"; relays: string[] }
  | { method: "connect" }
  | { method: "recoverOrdinary" }
  | {method:"restoreReservations"}
  | {method:"retryBackups"}
  | {method:"retryReputation"}
  | { method: "configure" }
  | ({ method:"activity" } & import("./activity").ActivityRequest)
  | { method:"receiveBitcoin";enabled?:boolean }
  | { method:"offlineDeposit" }
  | { method:"bitcoinDeposits" }
  | { method:"delegation";enabled:boolean }
  | { method:"readReceipts";enabled:boolean }
  | { method:"retryDelegation" }
  | {method:"conversion";action:"review"|"send"|"cancel"|"inspect";id?:string}
  | { method:"receiveLightning";amount?:string;id?:string;reusable?:boolean }
  | { method:"quoteLightning";invoice:string;target?:string }
  | { method:"payLightning";id:string }
  | { method:"lightningDetails";id:string }
  | { method: "discover"; force?: boolean }
  | { method: "prepareExits" }
  | { method:"renew" }
  | {method:"withdrawal";action:"review"|"send"|"check";address?:string;amount?:string;id?:string}
  | { method:"bitcoinRecovery";action:"review"|"quote"|"prepare"|"sponsor"|"execute"|"stop";relays:string[];outpoint?:string;maxFee?:string;parent?:string;sponsorships?:string[] }
  | { method: "send"; address:string; amount:string; expiresAt?:number }
  | { method: "checkPayment"; id:string }
  | { method: "exportExits"; relays: string[] }
  | { method: "prepareTradeExit"; request: import("./contracts").EscrowExitRequest }
  | {method:"webPush";request:WebPushRequest}
  | {method:"telegram";request:import("./telegram").TelegramRequest}
  | {method:"tradeIDs"}
  | {method:"reviewTrade";trade?:import("../protocol").Trade}
  | {method:"escrowRenewal";trade:import("../protocol").Trade;reviewID?:string}
  | {method:"tradeStart";terms:import("../trade/catalog").OfferTerms}
  | {method:"tradeAction";trade:import("../protocol").Trade;action:"renew_offer"|"pause"|"resume"|"discard"|"publish"|"match"|"lock"|"paid"|"release"|"withdraw"|"cancel_early"|"return_cancelled"|"cancel"|"decline"|"retract"|"refund"|"dispute"|"renew_escrow"|"accept_ruling"|"sync";appearance?:string;fiat?:string;rate?:import("../trade/catalog").ExchangeRate;paymentMethod?:string;paymentInstructions?:{text:string;remember:boolean};fundingClosure?:boolean;acceptedDescription?:string;retryRevision?:string;autoPairLimitSats?:string;deferSale?:boolean}
  | {method:"tradeEvidence";trade:import("../protocol").Trade;statement:string;chatDisclosure:"all"|"none"}
  | {method:"caseChat";trade:import("../protocol").Trade;after?:string;message?:{id:string;text:string}}
  | {method:"tradeChat";admissionOnly?:boolean;after?:string;trade:import("../protocol").Trade;text?:string}
  | {method:"tradeChat";trade:{id:string};seen:string[];text?:never}
  | {method:"tradeObserved";trade:import("../protocol").Trade}
  | {method:"bitcoinDispute";action:"review"|"approve"|"handoff";trade:import("../protocol").Trade;id?:string}
  | { method: "writer"; action: "status" | "claim" | "release" }
  | { method: "tradeIdentity"; tradeID: string; maker?: string; awardAddress?: string }
  | {
      method: "authorize";
      tradeID: string;
      sessionActor: string;
    };
export type ChatResult={id:string;trade:string}&({status:"delivered"}|{status:"held"}|{status:"refused";message:string});
export type CaseChatEntry={id:string;author:"trader"|"arbiter";text:string;createdAt:string};
export type CaseChatPage={messages:CaseChatEntry[];closed:boolean};
export type WalletReply = {
  exitStage?:string;
  caseChat?:CaseChatPage;
  renewalFeeReview?:{id:string;fee:number;change:number};
  lightningInvoiceID?:string;
  receiverLnurl?:string;
  offlineAddress?:string;
  deposits?:NonNullable<WalletState["receiving"]>["deposits"];
 reload?:{ticket:string;capsule:import("./reload-session").ReloadCapsule};
 offerPolicy?:import("../trade/offer-limits").OfferTimingPolicy;
 paymentInstructions?:string;
 offerPresets?:import("../trade/presets").OfferPreset[];
 tradeUpdateRead?:import("./storage").TradeUpdateRead;
 service?:import("../service").ServiceResponse;
  lightningDetails?:LightningDetails;
  destinations?:import("./destination").PaymentDestination[];
  state?: WalletState;
  phrase?: string;
  deviceVaultKey?:Uint8Array<ArrayBuffer>;
  identity?: { actor: string; chatPublicKey: string; bitcoinPath?: string };
  exitExport?: Uint8Array<ArrayBuffer>;
  trade?:import("../protocol").Trade;
  webPush?:WebPushStatus;
  telegram?:import("./telegram").TelegramStatus;
  tradeIDs?:string[];
  pendingTradeIDs?:string[];
  cachedTrades?:import("../protocol").Trade[];
  cachedActors?:Record<string,string>;
  recipientRecoveryRequired?:boolean;
  pendingAvailability?:import("../trade/offer-actions").SavedAvailability[];
  availabilityFailure?:string;
  activity?:import("./activity").WalletActivityPage;
  messages?:{id:string;actor:string;text:string;pending:boolean;localOnly?:boolean;read?:boolean;seen?:boolean}[];
  chatReads?:{read:string[];seen:string[]};
  escrowCheck?:{at:number;expiresAt?:number};
  chatSaved?:{id:string};
};


export type WebPushRequest={action:"status";endpoint?:string}|{action:"subscribe"|"unsubscribe"|"renew";endpoint:string};
export type WebPushStatus={available:boolean;publicKey?:string;subscribed:boolean;expires?:number};
