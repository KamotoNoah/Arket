import type {CorridorSwapRecord} from "@arkade-os/swap";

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
// dispatch authority. SDK state owns new ordinary work; the journal and writer
// still govern marketplace and retained protected operations.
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

export type PublishIssue =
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

export type RecoveryIssue = {kind:"check_failed"|"bitcoin_unavailable"|"unavailable"|"incomplete"|"invalid"|"unresolved"|"authority";service?:string};
export type LightningRecoveryIssue = "attempt_missing" | "record_changed";
const recoveryMessages:Record<RecoveryIssue["kind"],string>={
  check_failed:"The wallet could not finish the backup check. Reload Arket and check the backups again. Actions that depend on this check remain paused.",
  bitcoin_unavailable:"Arket could not check saved transactions with the Bitcoin service. Retry the backup check when the service is reachable.",
  unavailable:"Arket could not save or read one of your backups. Try again, or replace the service in recovery settings. Actions that need those records cannot continue.",
  incomplete:"Some recovery records are missing. Use the original backup services or a device that has the full records before continuing this action.",
  invalid:"Arket could not verify these recovery records. Keep the original copies. Actions that need these records are paused.",
  unresolved:"Arket cannot confirm whether a saved action completed. Check its details. Restoring a backup does not confirm its result.",
  authority:"This device's access to the saved action could not be checked. Check device access in Settings.",
};
// Only a classification and URL hostname cross the worker boundary. Never
// forward relay/provider bodies, event IDs, ciphertext or archive contents.
export class RecoveryFailure extends Error {
  readonly issue:RecoveryIssue;
  constructor(kind:RecoveryIssue["kind"],message=recoveryMessages[kind],relay?:string){
    super(message);
    this.issue={kind,...(relay?{service:new URL(relay).hostname}:{})};
  }
}
export function recoveryMessage(issue:RecoveryIssue){return recoveryMessages[issue.kind];}

export type TorRoute = "idle" | "connecting" | "retrying" | "ready" | "reconnecting";
export type WalletState = {
  torRoute?: TorRoute;
  status: "loading" | "empty" | "locked" | "backup" | "unlocked";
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
  belowMinimum?: {sats:string;minimum:string};
  connected: boolean;
  ordinaryCheckNeeded?:boolean;
  inputBindingsKnown?:boolean;
  ordinaryOutcomeUnknown?:boolean;
  standing?:{count:number;tier:string};
  marketRecoveryRequired?:boolean;
  setupAvailable?: boolean;
  boardingEnabled?:boolean;
  lightningEnabled?:boolean;
  bitcoinDisputesAcceptance?:boolean;
  bitcoinDispute?:{trade:string;ruling:string;phase:"preparing"|"funding"|"review"|"ready";stage:string;
    funding?:import("./bitcoin-dispute-execution").ExitFunding;review?:import("./bitcoin-dispute-execution").BitcoinDisputeReview;packageID?:string};
  receivingEnabled?:boolean;
  delegationEnabled?:boolean;
  automaticSaleFunding?:boolean;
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
  relayDeliveries?: Record<string, { status: "pending" | "saved" | "failed" | "incomplete"; note?: string; at: number }>;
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
  bitcoinRecovery?:{packages:{outpoint:string;kind:string;value:number;needsPreparation?:true;sweepAddress?:string;sweepTxid?:string;spendCheckTxid?:string;sweepFee?:number;blocked?:string;feeParents?:string[];sponsorships?:import("./bitcoin-recovery").FeeSponsorship[]}[];feeBalance?:{confirmed:number;pending:number;reserved:number;pendingTxids?:string[]};feeAddress?:string;feeRate?:number;outpoint?:string;
    partialDeposits?:boolean;transactions?:{txid:string;status:"broadcast"|"confirmed"}[];quote?:{remaining:number;count:number;limit:number;retained:number};feeShortfall?:{outpoint:string;confirmed:number;topUp:number};phase:"review"|"running"|"waiting"|"done"|"paused";stage:string;error?:string};
  renewal?:{phase:"checking"|"running"|"ready"|"paused";stage:string;error?:string;reason?:"provider"|"fee"|"recovery"|"outcome"};
  withdrawal?:{review?:import("./withdrawal").WithdrawalReview;id?:string;address?:string;amount?:string;fee?:string;txid?:string;confirmed?:boolean;source?:"sdk";
    phase:"review"|"running"|"broadcast"|"confirmed"|"paused";stage:string;error?:string};
  tradeProgress?:{id:string;stage:string;pending:boolean;funding?:boolean;trade?:import("../protocol").Trade;error?:string;
    takeRecovery?:"checking"|"returning"|"returned"|"refused";blocked?:"funds"|"wallet-payment"|"wallet-read"};
  tradeFeedback?:Record<string,Omit<NonNullable<WalletState["tradeProgress"]>,"trade">>;
  tradeSync?:{id:string;revision:number};
  timings?:typeof import("./timings").timings;
  payment?: { id:string;address:string;amount:string;observed:boolean;backupPending:boolean };
  financialRecovery?: { unresolved: number; exitTargets: number; backupPending: number; observed: number;
    pending?:{id:string;tradeID?:string;kind:"withdrawal"|"renewal"|"boarding"|"payment"|"trade"} };
  writer?: {
    owned: boolean;
    fence: string;
    expiresAt: string;
    activeOperation: boolean;
    operationID?:string;
    leaseExpired: boolean;
  };
};
export type LightningDetails=Pick<WalletState,"lightning"|"lightningSend">;
export type TradeActionRequest = Omit<Extract<WalletCommand,{method:"tradeAction"}>,"method">;

export type WalletCommand =
 | {method:"lock"|"lockForRestart"}
 | {method:"yieldWriter";account:string}
 | {method:"cacheTrades";trades:import("../protocol").Trade[]}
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
  | { method:"delegation";enabled:boolean }
  | { method:"automaticSaleFunding";enabled:boolean }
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
  | { method: "send"; address:string; amount:string }
  | { method: "resumePayment"; id:string }
  | { method: "exportExits"; relays: string[] }
  | { method: "prepareTradeExit"; request: import("./contracts").EscrowExitRequest }
  | {method:"telegram";request:import("./telegram").TelegramRequest}
  | {method:"tradeIDs"}
  | {method:"reviewTrade";trade?:import("../protocol").Trade}
  | {method:"escrowRenewal";trade:import("../protocol").Trade;reviewID?:string}
  | {method:"tradeStart";terms:import("../trade/catalog").OfferTerms}
  | {method:"tradeAction";trade:import("../protocol").Trade;action:"renew_offer"|"pause"|"resume"|"discard"|"publish"|"match"|"lock"|"paid"|"release"|"withdraw"|"cancel_early"|"return_cancelled"|"cancel"|"decline"|"retract"|"refund"|"dispute"|"renew_escrow"|"accept_ruling"|"sync";appearance?:string;fiat?:string;rate?:import("../trade/catalog").ExchangeRate;paymentMethod?:string;fundingClosure?:boolean;acceptedDescription?:string}
  | {method:"tradeEvidence";trade:import("../protocol").Trade;statement:string;chatDisclosure:"all"|"none"}
  | {method:"caseChat";trade:import("../protocol").Trade;after?:string;message?:{id:string;text:string}}
  | {method:"tradeChat";admissionOnly?:boolean;after?:string;trade:import("../protocol").Trade;text?:string}
  | {method:"tradeObserved";trade:import("../protocol").Trade}
  | {method:"bitcoinDisputeDelivery";trade:import("../protocol").Trade;delivery:import("./bitcoin-dispute").BitcoinDisputeDelivery}
  | {method:"bitcoinDisputeState";trade:string}
  | {method:"bitcoinDispute";action:"review"|"approve"|"handoff"|"export";trade:import("../protocol").Trade;id?:string}
  | { method: "writer"; action: "status" | "initialize" | "claim" | "release" | "reconcile" | "resume" | "cancel"; expectedOperation?:string }
  | { method: "tradeIdentity"; tradeID: string }
  | {
      method: "authorize";
      tradeID: string;
      sessionActor: string;
    };
export type ChatResult={id:string;trade:string}&({status:"delivered"}|{status:"refused";message:string});
export type CaseChatEntry={id:string;author:"trader"|"arbiter";text:string;createdAt:string};
export type CaseChatPage={messages:CaseChatEntry[];closed:boolean};
export type WalletReply = {
  caseChat?:CaseChatPage;
  renewalFeeReview?:{id:string;fee:number;change:number};
  lightningInvoiceID?:string;
  receiverLnurl?:string;
 reload?:{ticket:string;capsule:import("./reload-session").ReloadCapsule};
 offerPresets?:import("../trade/presets").OfferPreset[];
 tradeUpdateRead?:import("./storage").TradeUpdateRead;
 service?:import("../service").ServiceResponse;
  bitcoinDispute?:import("./bitcoin-dispute").BitcoinDisputeSummary;
  bitcoinPackage?:import("./bitcoin-dispute").BitcoinDisputePackage;
  delivery?:{status:"none"|"pending"|"saved"};
  lightningDetails?:LightningDetails;
  destinations?:import("./destination").PaymentDestination[];
  state?: WalletState;
  phrase?: string;
  deviceVaultKey?:Uint8Array<ArrayBuffer>;
  identity?: { actor: string; chatPublicKey: string };
  exitExport?: Uint8Array<ArrayBuffer>;
  trade?:import("../protocol").Trade;
  telegram?:import("./telegram").TelegramStatus;
  tradeIDs?:string[];
  pendingTradeIDs?:string[];
  cachedTrades?:import("../protocol").Trade[];
  cachedActors?:Record<string,string>;
  recipientRecoveryRequired?:boolean;
  pendingAvailability?:{id:string;action:"pause"|"resume"|"discard";revision:string}[];
  availabilityFailure?:string;
  activity?:import("./activity").WalletActivityPage;
  messages?:{id:string;actor:string;text:string;pending:boolean}[];
  chatSaved?:{id:string};
};
