import {CHAIN,DEPLOYMENT,knownSigner} from "../deployment";
import {rulingUsesBitcoin, sameSignedRuling, details, binding, roleOf, type TradeMember} from "../trade/model";
import {ServiceError,coordinator as rawCoordinator,coordinatorPool,wakeCoordinator,closeCoordinator,channelSessionBytes} from "../service";
import {collectContracts} from "@arkade-os/sdk";
/// <reference lib="webworker" />
import {PaymentAmountError,type Trade} from "../protocol";
import {paymentDestinations} from "./destination";
import {caseChat,CaseChatError} from "./case-chat";
import {classifyCommandError,commandAdmission,handoverAdmission,offerAvailability,walletErrorMessage} from "./command-admission";
import {maintenanceCommand} from "./sdk-maintenance";
import {loadRetainedEscrowInputs,activeEscrowInputs,reservesWalletInputs,RENEWAL_WINDOW_MS} from "./boarding";
import {
  deriveKeys,
  newPhrase,
  normalizePhrase,
  signTrade,
  tradeIdentity,
  tradeActor,
  escrowKey,
  deviceKey,
  type WalletKeys
} from "./keys";
import {walletLockName, walletLockWaitMs, decryptPhrase, encryptPhrase, openReload, sealReload, exportDeviceVaultKey, openDeviceVault, vaultDeviceBinding, type VaultEnvelope } from "./vault";
import { installVault, loadVault, loadWalletSettings, loadReplicas,receivingEnabled,delegationEnabled,completeDiscovery,reservationRestorePending,deviceScope,offerPresets,automaticSaleFunding,tradeUpdateRead,cachedTrades,cachedActivity,walletSnapshotWriter } from "./storage";
import { type RecoveryReplicas, validateReplicas, decodeRecovery } from "./recovery";
import { RecoveryReaders } from "./recovery-readers";
import { RecoveryOutbox } from "./recovery-outbox";
import {
  queueRecovery,
  localRecovery,
  saveRecovery,
  acknowledgeRecovery,
  recoveryDigest,
  recoveryRecord,
  recoveryRecordKeys,
  recoveryOutputs,
  recordedTimingSpans,
  saveBitcoinStatus
} from "./recovery-store";
import { ed25519 } from "@noble/curves/ed25519.js";
import { hex } from "../protocol";
import type { DisputeDeliveries } from "./dispute-deliveries";
import {
  read as readMarket,
  writeMember,
  all as allMarket,
  pendingCommands,
} from "../trade/storage";
import { connectArk, arkOnlyHistory, localArkSnapshot, configureWalletNetwork, useCachedWalletNetwork, sdkContracts, sdkWalletRepository, sdkIntents, sdkPending, observeArkFinalization, onchainAddress, walletNetwork } from "./ark";
import { standingOwner, type StandingOwner } from "./standing-store";
import {assertSdkOutpointsUnlocked} from "./input-exclusions";
import {
  FinancialJournal,
  financialDisplay,
  financialOperations,
  localFinancialReservations,
  type FinancialOperation,
} from "./financial";
import {selectedInputs, financialPSBT} from "./psbt";
import { paymentRecipient } from "./payment";
import {withdrawalDetails,withdrawalSession} from "./withdrawal";
import { ReceivingSession, lightningExitPolicy, lightningExitTerms, prepareCombinedClaim } from "./lightning";
import { WriterSession } from "./writer";
import {readTradeWithMatchReceipt,restoreCoordinatorHistory} from "./coordinator-recovery";
import { validateExitRecords, readExitPackage, saveEscrowExit, savedExit, savedExitMaterials,type ExitMaterial } from "./exit";
import {validateBitcoinRecords} from "./bitcoin-journal";
import type {BoardingInput} from "./boarding-recovery";
import { ExitCollector } from "./exit-collector";
import type {EscrowBinding} from "./contracts";
import { OnchainWallet, SingleKey, EsploraProvider, isVtxoExpiringSoon } from "@arkade-os/sdk";
import {tradeFollowUp,tradeRetention,retainTradeFeedback,retainTradeContext as saveTradeContext} from "./trade-follow-up";
import {tradeSession,tradeCommands,needsPendingDetail,pendingCommandKind,type SavedCommand} from "./trade-runtime";
import {recipientRecoveryRequired} from "./trade";
import {installTradeMember} from "./trade";
import {hasPayoutPreparation,escrowRenewalAt,needsEscrowRenewal} from "../trade/lifecycle";
import {timings} from "./timings";
import {diagnosticStage} from "../diagnostics/tap";
import {activityPage,observeWallet,walletActivity,type ActivityRequest} from "./activity";
import {sessionActorBytes} from "../protocol";
import { FinancialBusy,WalletPaymentPending,FinancialPending,PairingObservationPending,ProviderConfirmationRequired,RecoveryFailure,TradeFundsUnavailable,WalletRefusal,type WalletCommand,type WalletReply,type WalletState } from "./types";

// Optional diagnostics loads independently, never holding normal worker messages.
let diagnosticControl:Promise<(command:unknown)=>void>|undefined;

let bitcoinExit:AbortController|undefined;
let bitcoinExitTrade:string|undefined;
const ordinaryBitcoinBusy=()=>!!bitcoinExit&&!bitcoinExitTrade;
let knownBoarding:BoardingInput[]=[];
async function exitArchive(owner: WalletKeys, reader: RecoveryReplicas) {
  const records = await reader.read(owner.recovery,(await localRecovery(owner.accountID)).flatMap(record=>[record.event,...record.parts??[]]));
  const destination = await onchainAddress(owner.bitcoin);
  const exitPackages = savedExitMaterials(records);
  for (const value of exitPackages) {
    if (readExitPackage(value).sweepAddress !== destination || value.kind==="escrow" &&
      (!value.escrow || (value.holder??value.escrow.keys[value.escrow.owner])!==await escrowPublicKey(value.escrow)))
      throw new Error("Recovery exit material is not bound to this wallet.");
  }
  validateBitcoinRecords(records,destination);
  // Exact fee/broadcast work selects its original graph even if another
  // profile subsequently collected a different package for this output.
  const retainedPackages=new Set([...records.values()].flatMap(({record})=>record.entity.startsWith("bitcoin:")?[record.payload.packageID]:[]));
  const retained=(value:ExitMaterial)=>retainedPackages.has(recoveryDigest({package:value.package,roots:value.roots}));
  exitPackages.sort((a,b)=>Number(retained(b))-Number(retained(a)));
  return {records,exitPackages,destination};
}
let keys: WalletKeys | undefined;
// An unprotected phrase exists only in this worker until explicit device protection.
let creationPhrase:string|undefined;
let writer: WriterSession | undefined;
let device:Uint8Array|undefined;
let recoveryReaders: RecoveryReaders | undefined;
let financialJournal: FinancialJournal | undefined;
let outbox: RecoveryOutbox | undefined;
let retention: ReturnType<typeof tradeRetention> | undefined;
function retentionFor(owner:WalletKeys){
  return retention??=tradeRetention({
    capture:()=>{const journal=financialJournal;return ()=>keys===owner&&financialJournal===journal;},
    actor:trade=>tradeActor(owner,trade.id),
    retainContext:(trade,guard)=>retainTradeContext(trade,owner,guard),
    claim:trade=>trades().account(trade),
    recover:trade=>trades().recoverRecipient(trade),
    wake:()=>outbox?.wake(),
    retry:()=>outbox?.retry(),
  });
}
function observeTrade(trade:Trade){
  if(keys&&financialJournal)return retentionFor(keys).observe(trade);
}
function createOutbox(owner:WalletKeys,journal:FinancialJournal,backups:RecoveryReplicas){
  const receiver=receiving;
  return retentionFor(owner).createOutbox(owner.accountID,backups,{
    current:()=>keys===owner&&financialJournal===journal,
    changed:acknowledged=>{
      if(acknowledged.some(saved=>!saved.entity.startsWith("rfq:"))){
        void journal.replicationChanged(acknowledged);
        exitCollector?.wake();
      }
      for(const saved of acknowledged){
        if(saved.entity.startsWith("rfq:"))void receiver?.backup(saved.entity.slice(4));
      }
    },
    flushBackups:async()=>{await receiver?.flushBackups();},
    status:status=>{
      if(recoveryReaders?.active!==backups)return;
      state={...state,backupSync:status};self.postMessage({state});
    },
  });
}
let exitCollector: ExitCollector | undefined;
let stopWatch: (() => void) | undefined;
let observer: Uint8Array | undefined;
let connection: Awaited<ReturnType<typeof connectArk>> | undefined;
// A lock owns the SDK wallet even while its pending reads are in flight.
let sessionWallet:typeof connection;
let opening:Promise<void>|undefined;
let withdrawals:ReturnType<typeof withdrawalSession>|undefined;
let tradeQueue:ReturnType<typeof tradeFollowUp>|undefined;
function recordTradeProgress(progress:NonNullable<WalletState["tradeProgress"]>){
  state={...state,tradeProgress:progress,tradeFeedback:retainTradeFeedback(state.tradeFeedback,progress)};
}
function tradeProgressBlock(error:unknown):NonNullable<WalletState["tradeProgress"]>["blocked"]{
  if(error instanceof TradeFundsUnavailable)return "funds";
  if(error instanceof WalletPaymentPending)return "wallet-payment";
  if(error instanceof WalletRefusal)return "wallet-read";
}
function awaitPairing(owner:WalletKeys,error:PairingObservationPending){
  tradeFollowUpFor(owner,state.sessionActor).observe(error.trade);
  recordTradeProgress({id:error.trade.id,stage:error.message,pending:false,trade:error.trade});
}
function tradeFollowUpFor(owner:WalletKeys,session:string|undefined){
  if(tradeQueue)return tradeQueue;
  const current=()=>keys===owner&&state.sessionActor===session&&state.status==="unlocked";
  const busy=()=>!current()||admission.foreground>0||state.marketRecoveryRequired===true||admission.busy();
  function publish(trade:Trade,error?:unknown,failures=0){
    if(!current())return;
    const previous=state.tradeFeedback?.[trade.id];
    if(error instanceof PairingObservationPending){
      awaitPairing(owner,error);
    }else if(error){
      if(error instanceof WalletPaymentPending)state={...state,ordinaryCheckNeeded:true};
      const blocked=tradeProgressBlock(error);
      const message=walletErrorMessage(error)??(failures===1?undefined:"The next trade step couldn’t be verified. Your saved records are intact.");
      recordTradeProgress({id:trade.id,stage:previous?.stage??"Checking your trade",pending:false,blocked,error:message});
    }else{
      recordTradeProgress({id:trade.id,stage:previous?.stage??"Checking your trade",pending:false,trade});
    }
    self.postMessage({state});
  }
  tradeQueue=tradeFollowUp({
    busy,
    syncBusy:()=>!current()||admission.busy(),
    enqueue:work=>{void admission.enqueue(work);},
    role:trade=>roleOf(trade,tradeActor(owner,trade.id)),
    checkRenewal:async(id,generation)=>{
      if(!connection)await handle({method:"connect"});
      if(busy())throw new FinancialBusy("Waiting for the current wallet operation.");
      return trades().checkRenewal(id,generation);
    },
    sync:async trade=>{
      if(!connection)await handle({method:"connect"});
      if(busy())throw new FinancialBusy("Waiting for the current wallet operation.");
      const result=await trades().followTrade(trade);
      publish(result);
      return result;
    },
    failed:publish,
    syncReady:id=>{
      if(!current())return;
      state={...state,tradeSync:{id,revision:(state.tradeSync?.revision??0)+1}};self.postMessage({state});
    },
  });
  return tradeQueue;
}
function deferTradeSync(trade:Trade):never{
  if(keys)return tradeFollowUpFor(keys,state.sessionActor).defer(trade);
  throw new FinancialBusy("Waiting for the current wallet operation before verifying this trade. Saved work is unchanged.");
}
function wakeTradeSync(){
  tradeQueue?.wake();
  trading?.wakeTakeRecovery();
}
function startWalletMaintenance(){
  if(!connection||connection.maintenanceStarted||!observation||!state.connected||state.marketRecoveryRequired||admission.foregroundBusy())return;
  const receivingBitcoin=state.receivingEnabled&&state.boardingEnabled;
  if(state.delegationEnabled&&state.executorURL&&BigInt(state.totalSats??"0")>0n||receivingBitcoin||BigInt(state.recoverableSats??"0")>0n||
    observation.coins.some(coin=>isVtxoExpiringSoon(coin,RENEWAL_WINDOW_MS)))connection.startMaintenance();
}
// Bitcoin confirmation is display metadata. It never authorizes completion or
// joins a recovery checkpoint; the exact journal/root still gates that decision.
async function withdrawalObserved(id:string,status:{txid:string;confirmed:boolean;checkedAt:number}){
  const owner=keys,active=connection;if(!owner||!active)return;
  const entity=`financial:${id}:boarding`,saved=await recoveryRecord(owner.accountID,entity);
  if(!saved||owner!==keys||active!==connection)return;
  await saveBitcoinStatus(owner.accountID,entity,saved.event.id,status);
  if(owner!==keys||active!==connection)return;
  const operation=financialJournal?.operations.get(id),initial=operation?.stages.get("boarding");
  if(initial?.stage==="boarding"&&(state.withdrawal?.id===id||state.withdrawal?.phase==="running"&&!state.withdrawal.id)){
    const done=operation!.stages.has("observed");
    state={...state,withdrawal:{...state.withdrawal,...withdrawalDetails(initial.request.intent),id,txid:status.txid,confirmed:status.confirmed,
      phase:done?status.confirmed?"confirmed":"broadcast":state.withdrawal!.phase,
      stage:done?status.confirmed?"Bitcoin withdrawal confirmed":"Bitcoin withdrawal broadcast":"Bitcoin payout observed; checking Ark input retirement"}};
  }
  // The metadata commit is durable here. Notify the history owner so the
  // per-intent Activity row re-projects from this exact record; the UI needs
  // no selected-receipt overlay and no second Bitcoin read.
  observation?.invalidateHistory("withdrawal",id);
  activityChanged();self.postMessage({state});
}
async function checkWithdrawal(id?:string){
  const active=withdrawals;
  if(!active)throw new Error("Financial withdrawal needs its saved operation.");
  await active.check(id);
  if(withdrawals!==active)throw new Error("Financial withdrawal wallet session changed.");
  return {state};
}
let observation:ReturnType<typeof observeWallet>|undefined;
function activityChanged(){state={...state,activityRevision:(state.activityRevision??0)+1};}
async function readActivity(request:ActivityRequest):Promise<WalletReply>{
  const active=observation,journal=financialJournal,owner=keys;
  if(!owner||owner.accountID!==request.account)throw new Error("Wallet session changed.");
  const current=()=>{if(keys!==owner)throw new Error("Wallet session changed.");};
  if(request.local){
    let rows=await cachedActivity(owner,undefined,current).catch(()=>[]);
    const sdk=connection;
    if(!rows.length&&sdk){
      const history=await arkOnlyHistory(sdk.wallet,"local");current();
      rows=activityPage(walletActivity(history,{operations:[]})).items;
    }
    current();return {activity:{items:rows,updates:[],removed:[]}};
  }
  if(!active)throw new Error("Connect your wallet to load its activity.");
  await journal?.loadHistory(()=>active===observation&&journal===financialJournal);
  const page=await active.read(request);
  if(active!==observation)throw new Error("Wallet session changed.");
  if(!request.before)void cachedActivity(owner,page.items,current).catch(()=>{});
  return {activity:page};
}
// This read has no spending authority. Share an in-flight check of the current
// exact payment without holding later wallet commands behind the indexer.
let paymentRead:{connection:NonNullable<typeof connection>;id:string;requested:boolean;work:Promise<void>}|undefined;
function observeOrdinaryPayment(active:NonNullable<typeof connection>,owner:typeof keys,payment:NonNullable<WalletState["payment"]>,hint=false):Promise<void>{
  const current=()=>connection===active&&keys===owner&&state.payment?.id===payment.id&&!state.payment.observed;
  if(!current())return Promise.resolve();
  if(paymentRead?.connection===active&&paymentRead.id===payment.id){
    // Manual checks join the read; only newer SDK evidence requests a follow-up.
    paymentRead.requested ||= hint;return paymentRead.work;
  }
  const read={connection:active,id:payment.id,requested:false,work:undefined! as Promise<void>};
  read.work=Promise.resolve().then(async()=>{
    do{
      read.requested=false;
      if(!current())return;
      try{
        const observed=await active.ordinaryObserved(payment.id,payment.address,payment.amount);
        if(!current())return;
        state={...state,payment:{...state.payment!,observed}};self.postMessage({state});
      }catch(error){if(!read.requested)throw error;}
    }while(read.requested);
  }).finally(()=>{if(paymentRead===read)paymentRead=undefined;});
  paymentRead=read;return read.work;
}
let receiving:ReceivingSession|undefined;
let receiveViewOpen=false;
let trading:(ReturnType<typeof tradeSession>&{
  account:(trade:Trade)=>Promise<unknown>;retryReputation:()=>Promise<void>;refreshReputation:()=>Promise<void>;
})|undefined;
// The background replay of a lost standing claim, bounded and guarded by the session.
let standingRetryTimer:ReturnType<typeof setTimeout>|undefined;
let scheduledClaim:string|undefined;
function stopStandingRetry(){if(standingRetryTimer)clearTimeout(standingRetryTimer);standingRetryTimer=undefined;scheduledClaim=undefined;}
// The completed-trade screen reads the original payout through the same SDK
// record owner as the ordinary withdrawal; no second Bitcoin scan or dialog
// state. Publishing is display-only and can never complete the withdrawal.
// Marketplace reputation has exactly one account-scoped owner per unlocked
// session: admission, outcome accounting and the self-view all read it, and
// it derives its storage key once for the whole session.
let standing:StandingOwner|undefined;let standingAccount="";let standingIssuer="";
function standingFor():StandingOwner{
  if(!keys)throw new Error("Connect your wallet before using the marketplace.");
  const issuer=walletNetwork.standingKeys;
  if(!issuer?.length)throw new Error("The platform publishes no standing issuer, so the marketplace is unavailable.");
  const serialized=JSON.stringify(issuer);
  if(!standing||standingAccount!==keys.accountID||standingIssuer!==serialized){
    const owner=keys;
    standing=standingOwner(owner,issuer,{
      service:async()=> (await coordinator()).connection.service,
      current:()=>{if(keys!==owner)throw new Error("Wallet session changed.");},
    });
    standingAccount=owner.accountID;standingIssuer=serialized;
  }
  return standing;
}
function trades(){
  const replicas = recoveryReaders?.active;
  if(!keys||!connection||!financialJournal||!replicas||!outbox)throw new Error("Connect your wallet before opening this trade.");
  if(trading)return trading;
  const owner=keys,active=connection,journal=financialJournal,backups=replicas,writerOwner=writer!;
  const current=()=>keys===owner&&connection===active&&financialJournal===journal&&recoveryReaders?.active===backups&&writer===writerOwner;
  const standing=standingFor();
  const publishStanding=async()=>{
    if(!current())return;
    const projection=await standing.projection();
    if(current()){
      state={...state,standing:projection};self.postMessage({state});
    }
  };
  function scheduleStandingRetry(box=""){
    if(!current()||scheduledClaim===box||!box&&standingRetryTimer)return;
    stopStandingRetry();
    const delay=standing.retryDelay(box);
    if(delay===undefined)return;
    scheduledClaim=box;
    standingRetryTimer=setTimeout(()=>{
      stopStandingRetry();
      if(current())void retryReputation().catch(()=>{});
    },delay);
  }
  let standingRetry:Promise<void>|undefined;
  const retryReputation=()=>standingRetry??=(async()=>{
    const pending=await standing.pendingClaim();
    if(!current())return;
    if(pending){
      const entry=retention?.entries.get(pending.trade);
      await session.retryStanding(pending.trade,entry?.claim??entry?.trade).catch(()=>{});
      const remaining=await standing.pendingClaim();
      if(remaining)scheduleStandingRetry(remaining.box);
    }
    await publishStanding().catch(()=>{});
  })().catch(error=>{
    scheduleStandingRetry();
    throw error;
  }).finally(()=>{standingRetry=undefined;});
  const accountStanding=async(trade:Trade)=>{
    await standing.retainClaim(trade.id,async()=>{
      if(current())await session.claim(trade);
    },scheduleStandingRetry);
    await publishStanding().catch(()=>{});
  };
  const session=tradeSession({keys:owner,device:device!,connection:active,journal,outbox,sessionActor:state.sessionActor!,standing,access:coordinator,
    archiveStanding:cursor=>{if(!current()||!writer)throw new Error("Wallet session changed.");return writer.archive(cursor);},
    chatResult:chat=>{if(current())self.postMessage({chat});},
    capture:(trade,member)=>{
      if(!current())return;
      collectExits();
      const closed=["completed","withdrawn","refunded","resolved"].includes(trade.state);
      // Outcome accounting for every terminal trade, coalesced through this
      // session's own in-flight map. Its result updates the self-view and
      // the local pass record; it can never change a financial effect.
      const d=details(trade);
      if(closed||hasPayoutPreparation(d))observeTrade(trade);
      const ownReturn=d.earlyCancellation?.returns[member.actor]?.observed;
      const targets=closed||ownReturn?[]:d.locks.filter(lock=>binding(trade,lock.role,d).owner===roleOf(trade,member.actor))
        .map(lock=>{
          return {binding:binding(trade,lock.role),txid:lock.txid,vout:lock.vout,value:lock.value};
        });
      exitCollector?.update(observation?.coins??[],targets,trade.id);
    },
    beforeFunding:admission.requireFunding,
    async enqueueTakeRecovery(work){
      const canRun=()=>current()&&!state.marketRecoveryRequired&&!admission.busy()&&!active.preparing;
      if(!canRun())return false;
      let admitted=false;
      await admission.enqueue(async()=>{
        if(!canRun())return;
        admitted=true;
        await work();
      });
      return admitted;
    },
    reservationsKnown:()=>current()&&!state.marketRecoveryRequired&&state.inputBindingsKnown!==false,
    currentProgress:id=>current()?state.tradeFeedback?.[id]:undefined,
    progress:(id,stage,pending,funding,trade,takeRecovery)=>{if(!current())return;state={...state,timings:{...timings}};recordTradeProgress({id,stage,pending,funding,trade,takeRecovery});self.postMessage({state});},
    refresh:async()=>{if(!current())return;await observation?.refresh().catch(()=>{});if(current()){publishFinancialRecovery();trading?.reconcile();}},
  });
  trading={...session,account:accountStanding,retryReputation,refreshReputation:()=>publishStanding().catch(()=>{})};
  // A fresh restore may have the exact closure, but not its local receipt.
  // Let it rejoin the existing background retry without delaying startup.
  void retryReputation().catch(()=>{});
  return trading;
}
let release: (() => void) | undefined;
let state: WalletState = { status: "loading", connected: false };
function unlockedSessionIsCurrent(owner: WalletKeys | undefined, session: string | undefined) {
  return !!owner && keys === owner && state.sessionActor === session && state.status === "unlocked";
}
function requireUnlockedSession(owner: WalletKeys | undefined, session: string | undefined, message = "Wallet session changed.") {
  if (!unlockedSessionIsCurrent(owner, session)) throw new Error(message);
}
// Local exclusivity complements the coordinator's financial dispatch fence.
// A saved session reopening in this tab waits briefly for its predecessor;
// a new tab asks an idle unlocked tab to yield before it takes the writer.
const handover=typeof BroadcastChannel==="function"?new BroadcastChannel(`arket-wallet-handover:${DEPLOYMENT}`):undefined;
(handover as {unref?:()=>void}|undefined)?.unref?.();
function acquireWriter(actor:string,options:LockOptions){
  return new Promise<()=>void>((resolve, reject) => {
    void navigator.locks.request(walletLockName(actor),options,async (lock) => {
      if (!lock) {
        reject(new Error("This wallet is open in another tab. Lock it there first."));
        return;
      }
      await new Promise<void>(done=>resolve(done));
    }).catch(reject);
  });
}
async function ownWriter(actor: string) {
  try{return await acquireWriter(actor,{ifAvailable:true});}
  catch(error){
    if(!handover)throw error;
    handover.postMessage({account:actor});
    try{return await acquireWriter(actor,{signal:AbortSignal.timeout(walletLockWaitMs)});}
    catch{throw new Error("This wallet is open in another tab. Lock it there first.");}
  }
}
let lockGeneration=0;
async function adopt(phrase: string) {
  const started=performance.now();let at=started;
  const next = deriveKeys(phrase);
  const generation=lockGeneration;
  const changed=()=>{if(generation!==lockGeneration)throw new Error("Wallet session changed.");};
  try {
    const unlockWriter=await ownWriter(next.accountID);
    if(generation!==lockGeneration){unlockWriter();changed();}
    release=unlockWriter;
    diagnosticStage("session.adopt.lock",at);at=performance.now();
    keys = next;
    recoveryReaders = new RecoveryReaders(coordinatorPool, next.recovery);
    const scope=await deviceScope(next.accountID);changed();
    device=deviceKey(next,scope);
    // Completion cleanup uses the last authenticated journal and a fresh
    // coordinator observation. A later audit requirement still blocks spending,
    // but must not strand an already observed operation's administrative fence.
    const owned=new WriterSession(next,()=>financialJournal,
      view=>{if(writer===owned){state={...state,writer:view};self.postMessage({state});}},
      ()=>{
        if(writer!==owned)return;
        receiving?.receivingHint();
      },()=>{if(writer===owned)receiving?.receivingHint();},undefined,device);
    writer=owned;
    receiving=new ReceivingSession({
      keys:next,connection:()=>connection,connect:()=>handle({method:"connect"}),view:()=>state,
      publish:nextState=>{state=nextState;self.postMessage({state});},
      // The preparation belongs to the shared provider, not a displayed swap
      // phase. SDK funding must not inherit a concurrent trade's context.
      busy:()=>ordinaryBitcoinBusy()||!!withdrawals?.running||!!connection?.batchActive()||!!connection?.preparing,
      refresh:()=>observation?.refresh(),wakeOutbox:()=>outbox?.wake(),
      settled:wakeTradeSync,
      activityChanged:id=>observation?.invalidateHistory("lightning",id)??false,
    });
    diagnosticStage("session.adopt.identity",at);at=performance.now();
    // Local authenticated records establish exclusions before ordinary dispatch.
    // Remote recovery remains an explicit marketplace/retained-operation action.
    const [recovered, settings, retained, autoFundSales] = await Promise.all([
      localFinancialReservations(next.accountID, next.recovery),
      loadWalletSettings(),
      loadRetainedEscrowInputs(next.accountID,next.recovery),
      // An unreadable preference leaves new offers manual without blocking unlock.
      automaticSaleFunding(next,undefined,changed).catch(()=>false),
    ]);
    changed();
    // The last validated network and balance display open immediately; live
    // configuration and observation replace them as the route connects.
    const savedNetwork=settings.networkConfig;
    if(savedNetwork?.origin===self.location.origin&&savedNetwork.config?.arkURL&&savedNetwork.config.signer)
      useCachedWalletNetwork(savedNetwork.config,()=>keys===next,()=>{if(keys===next)void refreshConfigurationView(next);});
    const saved=settings.walletSnapshot?.accountID===next.accountID?settings.walletSnapshot:undefined;
    const relays = settings.replicas === undefined ? walletNetwork.recoveryRelays : settings.replicas;
    const replicas = relays === undefined ? undefined : recoveryReaders.ensure(relays);
    const journal=new FinancialJournal(next.accountID,next.recovery,replicas,recovered,
      ()=>{if(financialJournal===journal)publishFinancialRecovery();},()=>outbox?.wake());
    journal.retainInputs(retained);
    financialJournal=journal;
    diagnosticStage("session.adopt.records",at);diagnosticStage("session.adopt",started);
    observer = crypto.getRandomValues(new Uint8Array(32));
    state = {
      status: "loading",
      accountID: next.accountID,
      sessionActor: hex(ed25519.getPublicKey(observer)),
      recoveryPublicKey: next.recoveryPublicKey,
      connected: false,
      relays,
      recoveryLocations: settings.recoveryLocations,
      receivingEnabled: settings.receivingEnabled,
      delegationEnabled: settings.delegationEnabled,
      automaticSaleFunding: autoFundSales,
      discoveryRequired: settings.discoveryRequired,
      marketRecoveryRequired: settings.marketRecoveryRequired,
      ...(saved?{address:saved.address,totalSats:saved.totalSats,availableSats:saved.availableSats,reservedSats:saved.reservedSats,
        recoverableSats:saved.recoverableSats,pendingRecoverySats:saved.pendingRecoverySats,
        belowMinimum:saved.belowMinimum}:{}),
    };

  } catch (error) {
    if (keys === next) discardKeys();
    else {
      next.lifecycles.fill(0);
      next.recovery.fill(0);
      next.coordination.fill(0);
    }
    throw error;
  }
}
async function finishOpening(phrase:string,vault:VaultEnvelope,ticket?:string):Promise<WalletReply>{
  const owner=keys;
  let reload:WalletReply["reload"];
  if(ticket)try{reload={ticket,capsule:await sealReload(phrase,vault,ticket)};}catch{}
  if(!owner||owner!==keys)throw new Error("Wallet session changed.");
  state={...state,status:"unlocked"};
  return {state,reload};
}
// Configuration flags also arrive from its background refresh.
function applyNetworkFlags(){
  if(!keys)return;
  state = { ...state, setupAvailable: !!walletNetwork.recoveryRelays,boardingEnabled:walletNetwork.boardingEnabled,lightningEnabled:walletNetwork.lightningEnabled,
    bitcoinDisputesAcceptance:walletNetwork.bitcoinDisputesAcceptance,...(recoveryReaders?.active||!walletNetwork.recoveryRelays?{}:{relays:validateReplicas(walletNetwork.recoveryRelays)}) };
  self.postMessage({state});
}
async function refreshConfigurationView(owner:WalletKeys){
  applyNetworkFlags();attachReplicas();refreshDeliveries();
  try { if(keys===owner) state = { ...state, standing: await standingFor().projection() }; }
  catch { if(keys===owner) state = { ...state, standing: undefined }; }
}
function attachReplicas(){
  if(!keys||!financialJournal)return;
  let replicas = recoveryReaders?.active;
  if (!replicas && walletNetwork.recoveryRelays) {
    replicas = recoveryReaders!.ensure(walletNetwork.recoveryRelays);
    financialJournal.configureReplicas(replicas);
    state = {...state, relays: replicas.relays};
  }
  if(!outbox&&replicas){outbox=createOutbox(keys,financialJournal,replicas);outbox.wake();}
}
let disputeDeliveries: DisputeDeliveries | undefined;
async function caseDeliveries() {
  if (disputeDeliveries) return disputeDeliveries;
  const next=keys, session=state.sessionActor;
  if (!next) throw new Error("Unlock your wallet first.");
  const {DisputeDeliveries}=await import("./dispute-deliveries");
  if (!unlockedSessionIsCurrent(next,session)) throw new Error("Wallet session changed.");
  return disputeDeliveries ??= new DisputeDeliveries(next, () => unlockedSessionIsCurrent(next, session),
      (trade, status, note) => {
        const relayDeliveries={...state.relayDeliveries};
        if(status===undefined){
          if(relayDeliveries[trade]?.status!=="incomplete")return;
          delete relayDeliveries[trade];
        }else{
          if(status==="incomplete"&&relayDeliveries[trade]&&relayDeliveries[trade].status!=="incomplete")return;
          relayDeliveries[trade]={status,note,at:Date.now()};
        }
        state={...state,relayDeliveries};
        self.postMessage({ state });
      },
      newRecord => {
        outbox?.wake();
        if (newRecord) activityChanged();
      });
}
function refreshDeliveries() {
  const replicas = recoveryReaders?.active;
  if (replicas) void disputeDeliveries?.refresh(replicas).catch(() => {});
}
async function retainTradeContext(trade: Trade, owner: WalletKeys, guard: () => void) {
  // The coordinator can restore a ruled trade before this device has imported
  // its backup chain. Extend the archived head instead of creating a second root.
  const row=typeof trade.details==="string"?details(trade):trade.details as unknown as import("../trade/model").TradeDetails;
  if(!row?.ruling)return;
  const entity=`trade-context:${trade.id}`;
  if(!state.recoveryVerified && !await recoveryRecord(owner.accountID,entity)){
    guard();
    const reader=recoveryReaders?.active;
    if(!reader)throw new RecoveryFailure("unavailable");
    const head=await reader.readContext(owner.recovery,entity);
    guard();
    if(head)await saveRecovery(owner.accountID,{entity,event:head.event,parts:head.parts,
      digest:recoveryDigest(head.record.payload),pending:1,background:1},guard,null);
  }
  guard();
  const deliveries = disputeDeliveries;
  await saveTradeContext(trade, owner.accountID, owner.recovery, guard, id => deliveries?.retry(id) ?? Promise.resolve());
}

// Publish the connection only once every caller can use the same observation
// and withdrawal handlers. Until then concurrent connect requests join opening.
async function openWallet(owner:WalletKeys,coordinator:WriterSession) {
  const connectStarted=performance.now();let firstSnapshot=false;
  let active:Awaited<ReturnType<typeof connectArk>>;
  const current=()=>keys===owner&&writer===coordinator&&sessionWallet===active;
  const guard=()=>{if(!current())throw new Error("Financial wallet session changed.");};
  active = await connectArk(
    owner.bitcoin,
    owner.accountID,
    () => (current() ? financialJournal : undefined),
    {current,reservationsKnown:()=>!state.marketRecoveryRequired,
      maintenanceAllowed:reviewedWithdrawal=>current()&&!ordinaryBitcoinBusy()&&(reviewedWithdrawal||!withdrawals?.running)&&!state.ordinaryCheckNeeded,
      receiving:()=>current()&&!!state.receivingEnabled,
      watchingDeposit:()=>receiveViewOpen||BigInt(state.receiving?.pendingSats??"0")>0n,
      delegating:()=>current()&&!!state.delegationEnabled&&!ordinaryBitcoinBusy(),
      boardingChanged:next=>{
        if(!current()||!state.receivingEnabled)return;
        const previous=state.receiving;
        if(next.error)next={...next,pendingSats:previous?.pendingSats??"0"};
        if(next.stage==="Waiting for Bitcoin"&&previous?.stage==="Bitcoin conversion completed")next={...next,stage:previous.stage};
        if(next.deposits===undefined&&next.pendingSats!=="0")next={...next,deposits:previous?.deposits};
        const sameDeposits=next.deposits===previous?.deposits||next.deposits?.length===previous?.deposits?.length&&
          next.deposits?.every((coin,i)=>coin.outpoint===previous?.deposits?.[i].outpoint&&coin.confirmed===previous.deposits[i].confirmed);
        if(sameDeposits&&previous?.pendingSats===next.pendingSats&&previous.stage===next.stage&&previous.error===next.error)return;
        state={...state,receiving:{address:previous?.address,...next}};self.postMessage({state});
      },
      conversionChanged:next=>{
        if(!current())return;
        const previous=state.conversion;
        if(previous?.phase===next.phase&&previous.id===next.id&&previous.stage===next.stage&&previous.error===next.error&&previous.review?.id===next.review?.id&&
          previous.pending?.length===next.pending?.length&&(previous.pending?.every((value,i)=>value.id===next.pending![i].id&&value.gross===next.pending![i].gross)??true))return;
        state={...state,conversion:next};self.postMessage({state});
      },
      maintenanceChanged:renewal=>{if(current()){state={...state,renewal};self.postMessage({state});}},
      settled:()=>{if(current())wakeTradeSync();},
      refresh:async()=>{if(current())await observation?.refresh();},
      writer:coordinator,key:owner.recovery,escrowOwner:async binding=>{guard();return escrowPublicKey(binding);},
      tradeWriter:trade=>{guard();return trades().writer(trade);},
      withdrawalObserved:(id,status)=>{if(current())void withdrawalObserved(id,status).catch(()=>{});},
      sdkWithdrawalChanged:withdrawal=>{if(current()){
        state={...state,withdrawal};
        // The Activity row is per-intent history, not a selected-receipt
        // overlay. An observed outcome invalidates exactly that row so
        // the existing history owner re-projects it from saved state.
        if(withdrawal?.id&&["confirmed","broadcast"].includes(withdrawal.phase)){
          observation?.invalidateHistory("withdrawal",withdrawal.id);activityChanged();
        }
        self.postMessage({state});
      }},
      intentChanged:(id,phase)=>{if(current()){
        // Authorization changes availability, not transaction history. Wake
        // the existing display owner without retaining the SDK effect lock.
        if(phase.startsWith("delegation_")){void observation?.refresh().catch(()=>{});return;}
        observation?.invalidateHistory("withdrawal",id);activityChanged();self.postMessage({state});
      }},
      fence:()=>current()&&state.recoveryVerified && state.writer?.owned ? state.writer.fence : undefined},
  );
  diagnosticStage("session.sdk",connectStarted);
  if(keys!==owner||writer!==coordinator){await active.close();throw new Error("Wallet session changed.");}
  sessionWallet=active;
  try {
    const ordinaryCheckNeeded=await active.ordinaryPending();guard();
    const maintenancePending=await active.maintenancePending();guard();
    if(maintenancePending){
      const withdrawal=await active.pendingWithdrawal();guard();
      // Identify a retained boarding intent from the same SDK records at
      // unlock, so Home opens its details without another Receive ceremony.
      if(!withdrawal){await active.conversion("inspect");guard();}
      state=withdrawal?{...state,withdrawal}:{...state,renewal:{phase:"paused",reason:"outcome",
        stage:"Saved wallet maintenance is waiting for provider confirmation. Its inputs stay reserved; other available funds can still be used."}};
    }
    const withdrawal=withdrawalSession(active,
      next=>{if(withdrawals===withdrawal){observation?.invalidateHistory("ark");activityChanged();state={...state,withdrawal:next.phase==="paused"?{...state.withdrawal,...next}:next};self.postMessage({state});}},
      async id=>{
        if(financialJournal?.operations.has(id))await financialJournal.reconcile(observeArkFinalization,active.observeBoarding);
        else await active.checkWithdrawal(id);
      },
      ()=>{
        if(withdrawals!==withdrawal)return;
        wakeTradeSync();
        publishFinancialRecovery();void observation?.refresh().catch(()=>{});
        writer?.reconcile();collectExits();receiving?.receivingHint();self.postMessage({state});
      });
    const cacheSnapshot=walletSnapshotWriter(guard);
    const observed=observeWallet(active.wallet,owner.accountID,()=>({operations:financialJournal?.operations.values()??[]}),
      ({coins:_,...snapshot})=>{
        if(observation!==observed)return;
        if(!firstSnapshot){firstSnapshot=true;diagnosticStage("session.firstSnapshot",connectStarted);}
        activityChanged();
        state={...state,...snapshot,connected:true,boardingEnabled:walletNetwork.boardingEnabled,lightningEnabled:walletNetwork.lightningEnabled,
          bitcoinDisputesAcceptance:walletNetwork.bitcoinDisputesAcceptance};
        cacheSnapshot({accountID:owner.accountID,address:snapshot.address,totalSats:snapshot.totalSats,availableSats:snapshot.availableSats,
          reservedSats:snapshot.reservedSats,recoverableSats:snapshot.recoverableSats,
          pendingRecoverySats:snapshot.pendingRecoverySats,belowMinimum:snapshot.belowMinimum});
        startWalletMaintenance();
        self.postMessage({state});
        if(state.renewal?.reason==="outcome")void active.maintenancePending().then(pending=>{
          if(current()&&!pending&&state.renewal?.reason==="outcome"){
            state={...state,renewal:{phase:"ready",stage:"SDK settlement outcome observed"}};self.postMessage({state});
          }
        }).catch(()=>{});
        collectExits();refreshFinancialRecovery();receiving?.receivingHint();
      },()=>{
        if(observation!==observed)return;
        financialJournal?.invalidateFinalize();state={...state,connected:false};self.postMessage({state});
      },owned=>{
        if(observation!==observed)return;
        if(!owned){activityChanged();self.postMessage({state});}
        receiving?.receivingHint();
        const payment=state.payment;
        if(owned&&payment&&!payment.observed&&!financialJournal?.operations.has(payment.id))
          void observeOrdinaryPayment(active,owner,payment,true).catch(()=>{});
      },active.swaps,active.inputBindingsKnown,()=>{
        if(observation===observed){activityChanged();self.postMessage({state});}
      });
    state={...state,executorURL:active.executorURL,inputBindingsKnown:active.inputBindingsKnown,ordinaryCheckNeeded};
    withdrawals=withdrawal;
    observation=observed;
    connection=active;
  } catch(error) {
    if(sessionWallet===active){
      sessionWallet=undefined;
      await active.close().catch(()=>{});
    }
    throw error;
  }
  void active.registerOfflineRenewal().then(()=>{if(current())void observation?.refresh().catch(()=>{});}).catch(()=>{});
  attachReplicas();
  outbox?.wake();
  publishFinancialRecovery();
  if(state.totalSats===undefined)void localArkSnapshot(active.wallet,active.inputBindingsKnown).then(({coins:_,...snapshot})=>{
    if(firstSnapshot||!current())return;
    activityChanged();state={...state,...snapshot};self.postMessage({state});
  }).catch(()=>{});
  diagnosticStage("session.connect",connectStarted);
  if(financialJournal&&recoveryReaders?.active&&outbox&&!state.marketRecoveryRequired)
    trades().recoverTakes();
}

function discardKeys(yieldWriter=false) {
  lockGeneration++;
  receiveViewOpen=false;
  disputeDeliveries?.close();
  disputeDeliveries = undefined;
  // The SDK wallet belongs to the discarded session: its subscriptions,
  // maintenance and signer callbacks close before any later session opens
  // its own, while the worker and its relay transport stay alive.
  const active=sessionWallet;connection=sessionWallet=undefined;opening=undefined;
  const closing=active?.close().catch(()=>{});
  tradeQueue?.close();tradeQueue=undefined;
 marketObservation?.stop?.();marketObservation=undefined;marketIdle=false;
  withdrawals?.close();withdrawals=undefined;
  observation?.close();observation=undefined;
  bitcoinExit?.abort();
  knownBoarding=[];
  trading?.close();
  stopStandingRetry();
  retention?.close();retention=undefined;
  writer?.close();
  device?.fill(0);device=undefined;
  receiving?.close();receiving=undefined;
  void exitCollector?.close();
  exitCollector = undefined;
  keys?.lifecycles.fill(0);
  observer?.fill(0);
  observer = undefined;
  keys?.recovery.fill(0);
  keys?.coordination.fill(0);
  keys = undefined;
  financialJournal = undefined;
  trading=undefined;
  standing=undefined;standingAccount="";standingIssuer="";
  outbox?.close();
  outbox = undefined;
  stopWatch?.();
  stopWatch = undefined;
  recoveryReaders?.close();recoveryReaders=undefined;closeCoordinator();reportTorRoute?.(false);
  creationPhrase=undefined;
  writer = undefined;
  const unlockWriter=release;release=undefined;
  if(yieldWriter&&closing)void closing.then(()=>unlockWriter?.());
  else unlockWriter?.();
  state = { status: "locked", connected: false };
}
function publishFinancialRecovery() {
  if (!financialJournal) return;
  activityChanged();
  state={...state,timings:{...timings}};
  const financial = financialJournal.operations;
  const summary:NonNullable<WalletState["financialRecovery"]>={unresolved:0,exitTargets:0,backupPending:0,observed:0};
  let payment:FinancialOperation|undefined;
  let renewed:FinancialOperation|undefined;
  let incoming:FinancialOperation|undefined;
  let uncertainWithdrawal:FinancialOperation|undefined;
  let selectedWithdrawal:FinancialOperation|undefined;
  let latestWithdrawal:FinancialOperation|undefined;
  // Derive display state from the journal once. Keep the first uncertain
  // operation, otherwise the selected withdrawal or latest completed record.
  for(const operation of financial.values()){
    const display=financialDisplay(operation);
    if(operation.status==="uncertain"){
      summary.unresolved++;
      if(!summary.pending||state.writer?.operationID===operation.id){
        const submit=operation.stages.get("submit");
        const tradeID=submit?.stage==="submit"?(submit.funding?.trade??submit.payment?.trade)?.member.id:undefined;
        summary.pending={id:operation.id,kind:display.kind,tradeID};
      }
    }
    if(operation.backupPending)summary.backupPending++;
    if(display.observed)summary.observed++;
    summary.exitTargets+=operation.exitTargets.length;
    if(display.payment&&payment?.status!=="uncertain")payment=operation;
    if(display.batch?.renewal)renewed=operation;
    if(display.kind==="withdrawal"){
      latestWithdrawal=operation;
      if(operation.status==="uncertain")uncertainWithdrawal??=operation;
      if(operation.id===state.withdrawal?.id)selectedWithdrawal=operation;
    }
    if(display.kind==="boarding")incoming=operation;
  }
  const submit=payment&&financialDisplay(payment).payment;
  state = {
    ...state,
    // Historical guarded receipts cannot replace the current SDK payment.
    // Their exact operations remain in the journal/Activity and pending summary.
    payment:payment && (!state.payment||financial.has(state.payment.id)) && submit ? {id:payment.id,
      ...paymentRecipient(submit,walletNetwork.signer.slice(2)),observed:payment.status==="observed",backupPending:payment.backupPending}:state.payment,
    financialRecovery:summary,
  };
  const renewal=renewed&&financialDisplay(renewed);
  if(renewal?.observed)state={...state,renewal:{phase:"ready",stage:"Renewed Ark outputs observed"}};
  else if(renewal?.aborted)state={...state,renewal:{phase:"paused",stage:"Previous renewal cancelled safely; start a fresh SDK round"}};
  else if(renewal&&state.renewal?.phase!=="paused")
    state={...state,renewal:{phase:"running",stage:renewal.batchFinal?"Checking the saved renewed Ark outputs":"Renewing ordinary Ark funds"}};
  const withdrawal=uncertainWithdrawal??selectedWithdrawal??latestWithdrawal;
  if(withdrawal&&state.withdrawal?.source!=="sdk"&&state.withdrawal?.phase!=="review"&&!(withdrawals?.running&&!state.withdrawal?.id)){
    const {batch, batchFinal, aborted, observed}=financialDisplay(withdrawal);
    if(batch){
      const previous=state.withdrawal?.id===withdrawal.id||state.withdrawal&&!state.withdrawal.id?state.withdrawal:undefined;
      const txid=batchFinal?financialPSBT(batchFinal.request.commitmentTx!).id:previous?.txid;
      const phase=aborted?"paused":observed?previous?.confirmed?"confirmed":"broadcast":withdrawals?.running?"running":"paused";
      let stage:string;
      if(aborted)stage="Withdrawal round cancelled safely; review again";
      else if(observed)stage=phase==="confirmed"?"Bitcoin withdrawal confirmed":"Bitcoin withdrawal broadcast";
      else if(previous?.txid)stage="Bitcoin payout observed; checking Ark input retirement";
      else if(previous?.error)stage=previous.stage;
      else stage=withdrawals?.running?"Submitting the reviewed Bitcoin withdrawal":"Withdrawal outcome unknown; exact saved work is retained";
      state={...state,withdrawal:{...previous,...withdrawalDetails(batch.intent),id:withdrawal.id,txid,phase,
        ...(observed?{error:undefined}:{}),stage}};
    }
  }
  const boarding=incoming&&financialDisplay(incoming);
  if(boarding && state.receiving) state={...state,receiving:{...state.receiving,
    stage:boarding.observed ? "Bitcoin is ready in Ark" : boarding.aborted ? "Previous attempt cancelled safely" :
      boarding.batchFinal ? "Checking the saved Ark output" : "Preparing automatic conversion"}};
  self.postMessage({state});
  if(summary.observed){trading?.reconcile();if(state.writer?.activeOperation)writer?.reconcile();}
}
// Only Linux's already-proxied wallet window gives its worker this name.
const reportTorRoute=["arket-wallet-tor","arket-wallet-tor-onion"].includes(self.name)?(ready:boolean)=>self.postMessage({torReady:ready}):undefined;
async function coordinator(){
 const channel=await rawCoordinator(reportTorRoute),owner=keys,session=state.sessionActor,signer=observer;
 if(owner&&session&&signer)channel.bindSession(session,nonce=>hex(ed25519.sign(channelSessionBytes(nonce,session,channel.publicKey),signer)),()=>{
  if(keys!==owner||state.sessionActor!==session||observer!==signer)throw new Error("Wallet session changed.");
 });
 return channel;
}
async function grantTrade(id:string,owner:NonNullable<typeof keys>,session:string,guard:()=>void){
 const channel=await coordinator();guard();const actor=tradeActor(owner,id);
 await channel.grant(actor,nonce=>signTrade(sessionActorBytes(nonce,session,actor),owner,id),guard);guard();return actor;
}
function refreshFinancialRecovery() {
  const journal = financialJournal;
  if (!journal) return;
  // Hints join one bounded pass. Balance/UI publication never awaits this work.
  void journal.reconcile(observeArkFinalization,connection?.observeBoarding);
}
function canCollectExits() {
  // Content-bound snapshots can be collected independently of device leases.
  // This is a capture gate, not financial authority or independent-exit authority.
  return !!keys&&!!connection&&!ordinaryBitcoinBusy()&&!withdrawals?.running;
}
async function escrowPublicKey(binding:EscrowBinding) {
  if(!knownSigner(binding.keys?.operator,walletNetwork.signer.slice(2)))
    throw new Error("Recovery exit differs from the configured platform.");
  const child=escrowKey(keys!,binding.tradeID,binding.generation);
  try { return hex(await SingleKey.fromPrivateKey(child).xOnlyPublicKey()); }
  finally { child.fill(0); }
}
function collectExits() {
  if (!keys || !connection || !canCollectExits() || !outbox) return;
  if (!exitCollector) {
    const active = connection;
    const collector = new ExitCollector(active.wallet, keys.accountID, keys.recovery, outbox,
      () => !admission.foregroundBusy(),
      () => connection === active && canCollectExits(),
      exitRecovery => {
        if (exitCollector !== collector) return;
        state = { ...state, exitRecovery };
        self.postMessage({ state });
      });
    exitCollector = collector;
  }
  const escrow:import("./contracts").EscrowExitRequest[]=[];
  const consumed=new Set<string>();
  for(const operation of financialJournal?.operations.values()??[]){
    if(operation.status!=="observed")continue;
    const submit=operation.stages.get("submit");
    if(submit?.stage!=="submit"||submit.protocol!=="arket.market.v1")continue;
    for(const input of selectedInputs(submit.request))consumed.add(`${input.txid}:${input.vout}`);
    for(const target of submit.funding?.targets??[]){
      escrow.push({...target,txid:operation.id});
    }
  }
  exitCollector.update(observation?.coins??[],escrow.filter(target=>!consumed.has(`${target.txid}:${target.vout}`)));
}
const admission=commandAdmission({
  withdrawal:()=>withdrawals?.running,
  bitcoinBusy:ordinaryBitcoinBusy,
  sdkBusy:()=>!!(connection?.batchActive()||connection?.wallet.isTransactionBusy()),
  deferTrade:deferTradeSync,
});
async function handleTradeCommand(command: Extract<WalletCommand,{method:"tradeStart"|"tradeAction"|"tradeChat"|"tradeEvidence"|"escrowRenewal"}>):Promise<WalletReply>{
  if(!keys||!financialJournal)throw new Error("Unlock your wallet before opening this trade.");
  if(!connection)await handle({method:"connect"});
  const owner=keys;
  if(!owner)throw new Error("Wallet session changed.");
  try{
    if(command.method==="tradeStart")return {trade:await trades().start(command.terms)};
    if(command.method==="escrowRenewal")return trades().sponsoredRenewal(command.trade,command.reviewID);
    if(command.method==="tradeEvidence")return {trade:await trades().evidence(command.trade,command.statement,command.chatDisclosure)};
    if(command.method==="tradeChat")return command.text===undefined
      ? {messages:await trades().chat(command.trade,false,command.after,command.admissionOnly)}
      : {chatSaved:await trades().sendChat(command.trade,command.text)};
    if(offerAvailability(command.action))throw new Error("Use the offer availability command owner.");
    const trade=await trades().action(command);
    if(keys===owner){
      if(owner&&command.action==="release"&&trade.state==="releasing")tradeFollowUpFor(owner,state.sessionActor).observe(trade);
      else tradeQueue?.update(trade);
      if(state.tradeFeedback?.[trade.id]?.error)
        recordTradeProgress({id:trade.id,stage:"Checked your trade",pending:false,trade});
    }
    return {trade};
  }catch(error){
    if(keys===owner&&command.method==="tradeAction"&&error instanceof PairingObservationPending){
      awaitPairing(owner,error);
      return {trade:error.trade};
    }
    if(keys===owner&&error instanceof WalletPaymentPending)state={...state,ordinaryCheckNeeded:true};
    const feedback=command.method==="tradeAction"?state.tradeFeedback?.[command.trade.id]:undefined;
    // The saved take is now owned by the journal retry. Finishing the UI
    // command must not replace that progress with a second acceptance prompt.
    const recovering=feedback?.takeRecovery&&feedback.pending&&error instanceof FinancialPending;
    if(keys===owner&&command.method==="tradeAction"&&!recovering&&!(error instanceof FinancialBusy)){
      recordTradeProgress({id:command.trade.id,stage:feedback?.stage??"Checking your trade",funding:feedback?.funding,pending:false,
        blocked:tradeProgressBlock(error),
        error:walletErrorMessage(error)??"The next trade step couldn’t be verified. Your saved records are intact."});self.postMessage({state});
    }
    throw error;
  }finally{
    if(keys===owner){
      const feedback=command.method==="tradeAction"?state.tradeFeedback?.[command.trade.id]:undefined;
      if(feedback?.pending&&!feedback.takeRecovery)recordTradeProgress({...feedback,pending:false});
      state={...state,timings:{...timings}};self.postMessage({state});
    }
  }
}

async function handle(command: Exclude<WalletCommand,{method:"networkChanged"|"marketIdle"|"resume"|"receiveView"|"retryTorRelay"|"destination"|"tradeObserved"|"offerPresets"|"tradeUpdateRead"|"deviceVaultKey"}>, display?:(reply:WalletReply)=>void): Promise<WalletReply> {
  if(command.method==="reviewTrade"){if(!admission.foreground)await trades().review(command.trade);return {};}
  if(command.method==="serviceWatch")throw new Error("Market observations use the session owner.");
  if(command.method==="service")throw new Error("Service requests use the session owner.");
  if(command.method==="activity")return readActivity(command);
  const wait=admission.admit(command);
  if(wait)await wait;
  if (command.method === "inspect") {
    const vault = await loadVault();
    if (!keys) state = { status: vault ? "locked" : creationPhrase?"backup":"empty", connected: false };
    if(!keys&&vault&&command.handoff){
      const {ticket,capsule}=command.handoff;
      try{
        const phrase=await openReload(vault,ticket,capsule);
        await adopt(phrase);
        if(keys!.accountID!==vault.accountID)throw new Error("The vault identity does not match.");
        return finishOpening(phrase,vault);
      }catch{
        if(keys)discardKeys();
        state={status:"locked",connected:false};
      }
    }
    return { state };
  }
  if(command.method==="create"){
    if(keys||await loadVault())throw new Error("This browser already has a wallet.");
    creationPhrase??=newPhrase();
    state={status:"backup",connected:false};
    return {state,phrase:creationPhrase};
  }
  if (command.method === "protect" || command.method === "restore") {
    if (keys || (await loadVault()))
      throw new Error("This browser already has a wallet.");
    const creating=command.method==="protect",phrase=creating?creationPhrase:normalizePhrase(command.phrase);
    if(!phrase)throw new Error("Create or restore a wallet first.");
    let vault:VaultEnvelope;
    const generation=lockGeneration;
    try {
      await adopt(phrase);
      vault=await encryptPhrase(phrase,command.password,keys!.accountID);
      await installVault(
        vault,
        !creating,
        command.method === "restore"&&command.ordinaryOnly===true,
      );
    } catch (error) {
      if(generation===lockGeneration){
        if(keys)discardKeys();
        if(creating)creationPhrase=phrase;
        state = { status: creating?"backup":"empty", connected: false };
      }
      throw error;
    }
    creationPhrase=undefined;
    // adopt() precedes vault installation. Only restored phrases need discovery.
    state={...state,discoveryRequired:!creating,marketRecoveryRequired:command.method==="restore"&&command.ordinaryOnly!==true};
    return finishOpening(phrase,vault,command.reloadTicket);
  }
  if (command.method === "unlock") {
    if (keys) return { state };
    const vault = await loadVault();
    state = { status: vault ? "locked" : "empty", connected: false };
    if (!vault) throw new Error("Create or restore a wallet first.");
    const phrase="password" in command
      ?await decryptPhrase(vault,command.password)
      :await openDeviceVault(vault,command.device.binding,command.device.key);
    await adopt(phrase);
    if (keys!.accountID !== vault.accountID) {
      discardKeys();
      throw new Error("The vault identity does not match.");
    }
    return finishOpening(phrase,vault,command.reloadTicket);
  }
  if (!keys) throw new Error("Unlock your wallet first.");
  if (state.status !== "unlocked")
    throw new Error("Save your recovery phrase first.");
  if (command.method === "configure") {
    await configureWalletNetwork();
    applyNetworkFlags();
    // The standing self-view projects this wallet's verified pass or its
    // explicit New state: the mandatory path always has one answer.
    if (keys) {
      try { state = { ...state, standing: await standingFor().projection() }; }
      catch { state = { ...state, standing: undefined }; }
    }
    attachReplicas();
    // Subscriptions follow the unlocked session and its members, not the
    // optional archive audit: configure alone starts receiving.
    refreshDeliveries();
    return { state };
  }
  if(command.method==="quoteLightning"||command.method==="payLightning"){
    await receiving!.send(command);
    return {state};
  }
  if(command.method==="receiveLightning"){
    const lightningInvoiceID=await receiving!.receive(command);
    return command.reusable ? {state,receiverLnurl:lightningInvoiceID} : {state,lightningInvoiceID};
  }
  if(command.method==="automaticSaleFunding"){
    const owner=keys,session=state.sessionActor;
    const current=()=>requireUnlockedSession(owner,session);
    const enabled=await automaticSaleFunding(owner,command.enabled,current);
    current();
    state={...state,automaticSaleFunding:enabled};
    return {state};
  }
  if(command.method==="delegation"){
    const owner=keys;
    await delegationEnabled(command.enabled);
    if(keys!==owner)throw new Error("Wallet session changed.");
    state={...state,delegationEnabled:command.enabled};
    startWalletMaintenance();
    if(command.enabled){
      await connection?.registerOfflineRenewal();
      void observation?.refresh().catch(()=>{});
    }
    return {state};
  }
  if(command.method==="receiveBitcoin"){
    if(command.enabled===false){
      await receivingEnabled(false);state={...state,receivingEnabled:false,
        receiving:{...state.receiving,pendingSats:state.receiving?.pendingSats??"0",stage:"Automatic conversion is paused"}};
      receiving?.receivingHint();return {state}; // Finish retained work; start no new batch.
    }
    if(!connection)await handle({method:"connect"});
    if(!state.boardingEnabled)throw new Error("Financial Bitcoin receiving is unavailable in this session.");
    // First use prepares the authorized zero-fee conversion. Reopening an
    // explicitly paused receiver is a read, never implicit renewed consent.
    if(command.enabled===true||state.receivingEnabled===undefined){
      await receivingEnabled(true);
      state={...state,receivingEnabled:true};
    }
    const active=connection!;
    const address=await active.wallet.getBoardingAddress();
    if(connection!==active)throw new Error("Wallet session changed.");
    // The wallet observer can publish a new Ark address during the boarding lookup.
    state={...state,receiving:{...state.receiving,address,pendingSats:state.receiving?.pendingSats??"0",
      stage:state.receivingEnabled?state.receiving?.stage??"Waiting for Bitcoin":"Automatic conversion is paused"}};
    await active.conversion("inspect");
    startWalletMaintenance();
    receiving?.receivingHint();return {state};
  }
  if(command.method==="tradeIDs"){
    const owner=keys;
    const session=state.sessionActor;
    const current=()=>requireUnlockedSession(owner,session);
    const members=await allMarket<TradeMember>("members");
    current();
    const pendingTradeIDs=[...financialJournal?.operations.values()??[]].flatMap(op=>{
      const submit=op.stages.get("submit");
      const member=submit?.stage==="submit"?(submit.funding?.trade?.member??submit.payment?.trade?.member):undefined;
      return op.status==="uncertain"&&member?.protocol==="arket.market.v1"?[member.id]:[];
    });
    const own=members.filter(m=>m.protocol==="arket.market.v1"&&m.actor===tradeActor(owner!,m.id));
    const pendingAvailability:NonNullable<WalletReply["pendingAvailability"]>=[];
    const pendingTakes:SavedCommand[]=[];
    const ownActors=new Map(own.map(member=>[member.id,member.actor]));
    // Display and discovery share authenticated membership, not a wait for
    // pending commands. An ended session cannot publish either result.
    const projection=cachedTrades(owner!,undefined,current).then(saved=>{
      const view={cachedTrades:saved.filter(trade=>ownActors.has(trade.id)),cachedActors:Object.fromEntries(ownActors)};
      if(unlockedSessionIsCurrent(owner,session))display?.(view);
    });
    for await(const saved of pendingCommands<SavedCommand>({})){
      if(keys!==owner)break;
      const command=saved.signed.command,id=command.trade_id;
      if(ownActors.get(id)!==command.actor)continue;
      const kind=pendingCommandKind(command);
      if(kind==="take")pendingTakes.push(saved);
      else if(kind==="review"||!needsPendingDetail(saved))continue;
      pendingTradeIDs.push(id);
      if(command.action==="chat"&&connection&&financialJournal&&recoveryReaders?.active&&outbox)
        trades().resumeChat(saved);
      if(offerAvailability(command.action))pendingAvailability.push({id,action:command.action,revision:command.expected_revision});
    }
    if(keys===owner&&connection&&financialJournal&&recoveryReaders?.active&&outbox&&!state.marketRecoveryRequired)
      trades().recoverTakes(pendingTakes);
    await projection;
    current();
    return {tradeIDs:own.map(m=>m.id),pendingTradeIDs:[...new Set(pendingTradeIDs)],pendingAvailability};
  }
  if(command.method==="bitcoinDisputeDelivery"){
    const deliveries=await caseDeliveries();
    return {bitcoinDispute: await deliveries.importFile(command.trade, command.delivery)};
  }
  if(command.method==="bitcoinDisputeState"){
    const deliveries=await caseDeliveries();
    deliveries.include(command.trade);
    refreshDeliveries();
    return {delivery: await deliveries.state(command.trade)};
  }
  if(command.method==="bitcoinDispute"){
    const replicas = recoveryReaders?.active;
    if(!walletNetwork.bitcoinDisputesAcceptance||!keys||!replicas||!state.sessionActor)throw new Error("Connect a recovery wallet to a coordinator that supports unilateral exit.");
    if(bitcoinExit)throw new Error("Financial a unilateral exit is already running. Pause it before starting another.");
    if(!connection)await handle({method:"connect"});
    const owner=keys,active=connection!,session=state.sessionActor,reader=replicas,abort=new AbortController();
    // Reuse the existing Bitcoin operation/session owner during preparation
    // too. Its waits do not occupy the ordinary financial command queue.
    bitcoinExit=abort;bitcoinExitTrade=command.trade.id;
    try{
    const guard=()=>{abort.signal.throwIfAborted();if(keys!==owner||connection!==active||state.sessionActor!==session)throw new Error("Wallet session changed.");};
    const commands=tradeCommands(owner,session,guard,coordinator),member=await readMarket<TradeMember>("members",command.trade.id);guard();
    const reviewed=details(command.trade);
    if(!member||member.actor!==tradeActor(owner,command.trade.id)||member.generation!==reviewed.generation)throw new Error("Financial restore this trade's exact wallet membership first.");
    let trade=command.trade;
    if(command.action==="review"||command.action==="approve"){
      await commands.grant(trade.id);trade=await commands.call<Trade>("trade",{id:trade.id});guard();
    }else if(!reviewed.bitcoin){
      const {readDisputeTrade}=await import("./dispute-deliveries");guard();
      trade=await readDisputeTrade(owner,trade.id,guard)??trade;
      guard();
    }
    // Coordinator admission and optional Bitcoin archives are independent.
    // A fresh account can already know its market row without having installed
    // the exact signed Bitcoin attempt. Import authenticated heads before any
    // preparation decision; a missing local row is never a replacement license.
    const records=await reader.read(owner.recovery,(await localRecovery(owner.accountID)).flatMap(saved=>[saved.event,...saved.parts??[]]));guard();
    for(const [entity,head]of records)if(entity.startsWith("bitcoin:")||entity===`bitcoin-preparation:${trade.id}`||entity.startsWith(`bitcoin-preparation:${trade.id}:`)||entity.startsWith(`bitcoin-outcome:${trade.id}:`)){
      const existing=await recoveryRecord(owner.accountID,entity);guard();
      if(existing?.event.id===head.event.id)continue;
      // A readable copy authenticates bytes, not all-replica retention. Keep
      // background retries and never rewrite an unchanged local head/ACK.
      await saveRecovery(owner.accountID,{entity,event:head.event,parts:head.parts,digest:recoveryDigest(head.record.payload),pending:1,background:1});guard();outbox?.wake();
    }
    const id=(await recoveryRecordKeys(owner.accountID,`bitcoin-outcome:${trade.id}:`))[0]?.split(":").at(-1);guard();
    const savedPayout=async()=>{
      const saved=id&&await recoveryRecord(owner.accountID,`bitcoin-outcome:${trade.id}:${id}`);guard();
      if(!saved)throw new Error("Arket couldn’t find the approved payout for this unilateral exit.");
      return decodeRecovery(owner.recovery,saved.event,saved.parts).payload.package as import("./bitcoin-dispute").BitcoinDisputePackage;
    };
    if(command.action==="export")return {bitcoinPackage:await savedPayout()};
    const {bitcoinRecoveryProvider} = await import("./bitcoin-recovery");
    const {approveBitcoinDispute, prepareBitcoinDispute, checkpointBitcoinOutcome, handoffBitcoinDispute} = await import("./bitcoin-dispute-execution");
    guard();
    const executor=roleOf(command.trade,member.actor);
    const reviewedRuling=(current:Trade)=>{
      const d=details(current);
      if(current.id!==command.trade.id||!sameSignedRuling(reviewed,d)||roleOf(current,member.actor)!==executor)
        throw new Error("The ruling changed. Open the latest ruling before continuing.");
      return d;
    };
    let selected=reviewedRuling(trade);
    const ruling=selected.ruling!.command.command_id;
    if(command.action==="approve"){
      const provider=bitcoinRecoveryProvider(walletNetwork.bitcoinURL,abort);
      const result=await approveBitcoinDispute({keys:owner,trade,id:command.id??"",replicas:reader,provider,intents:active,current:guard,commands});guard();
      state={...state,bitcoinDispute:{trade:trade.id,ruling,phase:"ready",stage:"Sending your approved payout. Keep Arket open until the coordinator confirms receipt.",packageID:result.id}};
      self.postMessage({state});
      const accepted=await handoffBitcoinDispute({keys:owner,trade:result.trade,value:result.value,commands,current:guard,intents:active});guard();
      return {state,trade:accepted};
    }
    if(command.action==="review"){
      if(id&&selected.bitcoin){
        const {verifyBitcoinAuthorization} = await import("./bitcoin-dispute");
        guard();
        verifyBitcoinAuthorization(trade);
        state={...state,bitcoinDispute:{trade:trade.id,ruling,phase:"ready",stage:"Your signed payout is saved. Continue sending it to the coordinator.",packageID:id}};
        return {state};
      }
      if(!selected.rulingSelection){
        trade=await commands.acceptRuling(trade,member.actor,true);guard();
        selected=reviewedRuling(trade);
      }
      if(selected.executor!==executor||!rulingUsesBitcoin(trade,selected))
        throw new Error("Financial this ruling already has a selected settlement. Continue its saved operation.");
      const preparing=(stage:string)=>{
        guard();
        // Keep the funding instructions in place throughout a balance recheck.
        const current=state.bitcoinDispute;
        if(current?.trade===trade.id&&current.ruling===ruling&&current.phase==="funding")return;
        state={...state,bitcoinDispute:{trade:trade.id,ruling,phase:"preparing",stage}};
        self.postMessage({state});
      };
      preparing("Checking your saved trade…");
      await retainTradeContext(trade,owner,guard);guard();
      const holder=await escrowPublicKey(binding(trade,selected.locks[0].role,selected));guard();
      const targets=selected.locks.map(lock=>({binding:binding(trade,lock.role,selected),txid:lock.txid,vout:lock.vout,value:lock.value,holder}));
      const savedMaterials=()=>{
        const available=savedExitMaterials(records);
        return targets.map(lock=>available.find(item=>item.kind==="escrow"&&item.outpoint===`${lock.txid}:${lock.vout}`));
      };
      let materials=savedMaterials();
      if(!records.has(`bitcoin-preparation:${trade.id}`)&&materials.some(value=>!value)){
        preparing("Checking the escrow transactions…");
        collectExits();
        if(!exitCollector)throw new Error("Unilateral exit is unavailable in this session.");
        await exitCollector.flush(targets.filter((_,index)=>!materials[index]));guard();
        for(const target of targets){
          const found=await savedExit(owner.accountID,owner.recovery,target.txid,target.vout);guard();
          if(found)records.set(found.saved.entity,{event:found.saved.event,parts:found.saved.parts,record:decodeRecovery(owner.recovery,found.saved.event,found.saved.parts)});
        }
        materials=savedMaterials();
      }
      preparing("Calculating network fees…");
      const provider=bitcoinRecoveryProvider(walletNetwork.bitcoinURL,abort);
      const feeWallet=await OnchainWallet.create(owner.bitcoin,CHAIN.sdk,provider);guard();
      const review=await prepareBitcoinDispute({keys:owner,trade,materials:materials.filter(value=>value?.kind==="escrow") as import("./escrow-exit").EscrowExitMaterial[],feeWallet,provider,intents:active,current:guard,replicas:reader,records,abort});guard();
      state={...state,bitcoinDispute:"funding" in review
        ?{trade:trade.id,ruling,phase:"funding",stage:"Fund unilateral exit",funding:review.funding}
        :{trade:trade.id,ruling,phase:"review",stage:"Review the payout and network fees.",review}};
      return {state,trade};
    }
    if(!id||command.id!==id)throw new Error("Financial reopen the saved unilateral exit first.");
    const value=await savedPayout();
    await commands.grant(trade.id);trade=await commands.call<Trade>("trade",{id:trade.id});guard();
    if(!reviewedRuling(trade).bitcoin?.handoff){
      // A previous approval may have stopped after saving the signed payment
      // locally, before all backups acknowledged it and its trade context.
      await checkpointBitcoinOutcome({keys:owner,replicas:reader,current:guard},trade,value);
      trade=await handoffBitcoinDispute({keys:owner,trade,value,commands,current:guard,intents:active});
    }
    return {state,trade};
    }finally{
      if(bitcoinExit===abort){bitcoinExit=undefined;bitcoinExitTrade=undefined;wakeTradeSync();}
    }
  }
  if(command.method==="tradeStart"||command.method==="tradeAction"||command.method==="tradeChat"||command.method==="tradeEvidence"||command.method==="escrowRenewal"){
    return handleTradeCommand(command);
  }
  if(command.method==="recoverOrdinary"){
    if(!connection)await handle({method:"connect"});
    const active=connection!,owner=keys;
    try{
      const result=await active.recoverOrdinary();
      const pending=result.pending.some(id=>!result.finalized.includes(id))||await active.ordinaryPending();
      if(connection!==active||keys!==owner)throw new Error("Wallet session changed.");
      state={...state,ordinaryOutcomeUnknown:false,ordinaryCheckNeeded:pending};
    }catch(error){
      if(connection!==active||keys!==owner)throw new Error("Wallet session changed.");
      const unknown=error instanceof ProviderConfirmationRequired;
      state={...state,ordinaryOutcomeUnknown:unknown,ordinaryCheckNeeded:unknown||state.ordinaryCheckNeeded};
      if(error instanceof FinancialPending)throw error;
      throw new FinancialPending("Submission outcome is not confirmed. The provider could not finish checking pending wallet payments. No replacement was sent.");
    }
    void observation?.refresh().catch(()=>{});
    return {state};
  }
  if(command.method==="restoreReservations"){
    if(!state.marketRecoveryRequired)return {state};
    const owner=keys,journal=financialJournal,coordinator=writer;
    if(!journal||!coordinator)throw new Error("Financial reservation recovery needs its original platform.");
    const current=()=>keys===owner&&financialJournal===journal&&writer===coordinator;
    const guard=()=>{if(!current())throw new Error("Wallet session changed.");};
    const recoveryAt=performance.now();
    try{
    await journal.run(()=>restoreCoordinatorHistory(owner,walletNetwork.arbiter,cursor=>coordinator.archive(cursor),guard,
      async member=>{
        guard();
        if(member.actor!==tradeActor(owner,member.id))throw new RecoveryFailure("invalid");
        if(!connection)await handle({method:"connect"});
        guard();
        await installTradeMember(connection!.wallet,owner,member);guard();
        await writeMember(member);guard();
      },
      async operation=>{
        guard();
        journal.operations.set(operation.id,operation);
        // Import exact exclusions now. The existing observation owner checks
        // historical completion independently after reservation admission.
      },points=>journal.retainInputs(points),async checkpoint=>{
        guard();await standingFor().restore(checkpoint);guard();
      }));
    guard();
    await reservationRestorePending(owner.accountID);
    if(!current())throw new Error("Wallet session changed.");
    // Newly restored members must wake the existing marketplace observer too.
    // Admission and exclusions are already durable; this is a discovery hint.
    diagnosticStage("session.accountRecovery",recoveryAt,{outcome:"ok"});
    state={...state,marketRecoveryRequired:false,recoveryRevision:(state.recoveryRevision??0)+1};
    // A match can arrive before its input reservations. The same revision
    // won't be sent again, so resume the queued work as soon as it's safe.
    tradeQueue?.wake();
    receiving?.receivingHint();
    startWalletMaintenance();
    publishFinancialRecovery();refreshFinancialRecovery();void observation?.refresh().catch(()=>{});
    refreshDeliveries();
    if(connection&&recoveryReaders?.active&&outbox){
      const recovered=trades();
      recovered.recoverTakes();
      void recovered.retryReputation().catch(()=>{});
    }
    return {state};
    }catch(error){
      if(!current())throw new Error("Wallet session changed.");
      diagnosticStage("session.accountRecovery",recoveryAt,{outcome:"failed"});
      throw error instanceof RecoveryFailure?error:new RecoveryFailure("invalid");
    }
  }
  if(command.method==="send" || command.method==="resumePayment") {
    if(!financialJournal)throw new Error("Wallet records are unavailable. Reopen your wallet.");
    if(!connection) await handle({method:"connect"});
    const active=connection!,owner=keys;
    const sameSession=()=>connection===active&&keys===owner;
    try {
      if(command.method==="send") {
        try{
          const address=command.address.trim(),id=await active.send(address,command.amount);
          if(!sameSession())throw new Error("Wallet session changed.");
          state={...state,ordinaryCheckNeeded:false,ordinaryOutcomeUnknown:false,payment:{id,address,amount:command.amount,observed:false,backupPending:false}};
          self.postMessage({state});
          // SDK finalization/local persistence finished; publish independent
          // observation when it arrives, without keeping the command queue busy.
          void observeOrdinaryPayment(active,owner,state.payment!).catch(()=>{});
        }catch(error){
          if(sameSession()&&error instanceof FinancialPending){
            const pending=await active.ordinaryPending().catch(()=>true);
            if(sameSession())state={...state,ordinaryCheckNeeded:pending};
          }
          throw error;
        }
      } else {
        const submit=await financialJournal.saved(command.id,"submit");
        if(submit?.stage!=="submit" || !submit.payment)
          throw new Error("Recover the exact saved wallet payment first.");
        const current=await writer!.status();
        if(current.active_operation && current.active_operation!==command.id)
          throw new Error("Another exact operation holds the writer fence.");
        if(current.active_operation===command.id) await writer!.recover("resume",command.id,submit.request);
        else {
          if(!canCollectExits()) throw new FinancialPending("A wallet operation is finishing. Retry this saved payment when it finishes.");
        }
        await connection!.resume(command.id);
      }
    } finally {
      // Balance/observation feedback does not wait for completion replication or
      // coordinator clearing. A failed RPC never creates a second SDK send.
      if(sameSession())state={...state,timings:{...timings}};
      void observation?.refresh().catch(()=>{});
      if(state.writer?.activeOperation)writer?.reconcile();
    }
    return {state};
  }
  if (command.method === "prepareTradeExit") {
    if (!recoveryReaders?.active || !outbox)
      throw new Error("Open this wallet before saving its exit material.");
    const request=command.request,binding=request?.binding;
    if(!binding || JSON.stringify(request).length>4000 || !knownSigner(binding.keys?.operator,walletNetwork.signer.slice(2)))
      throw new Error("Recovery exit needs complete material for the configured platform.");
    const owner=await escrowPublicKey(binding);
    const destination=await onchainAddress(keys.bitcoin);
    try { await saveEscrowExit(async()=>{
      if(!connection) await handle({method:"connect"});
      return connection!.wallet;
    },keys.accountID,keys.recovery,request,owner,destination,outbox,canCollectExits); }
    catch(error) {
      if(error instanceof Error && /^(Recovery exit|Writer coordination)/.test(error.message)) throw error;
      throw new Error("Recovery exit backup did not finish. Retry these exact terms to finish saving both replicas.");
    }
    state={...state,savedTradeExit:`${request.txid}:${request.vout}`};
    return {state};
  }
  if(command.method==="withdrawal"||command.method==="conversion"||command.method==="renew"){
    const owner=keys,session=state.sessionActor;
    let active=connection;
    const read=()=>{
      requireUnlockedSession(owner,session);
      if(active&&active!==connection)throw new Error("Wallet session changed.");
      return state;
    };
    const connect=async()=>{
      if(!connection)await handle({method:"connect"});
      active??=connection;
      read();
      if(!active)throw new Error("Wallet connection is unavailable.");
      return active;
    };
    if(command.method==="withdrawal"){
      await connect();
      if(command.action==="check")return checkWithdrawal(command.id);
      await withdrawals!.command(command,()=>({recoveryRequired:read().marketRecoveryRequired,bitcoinBusy:ordinaryBitcoinBusy()}));
    }else{
      await maintenanceCommand(command,connect,read,()=>ordinaryBitcoinBusy()||!!withdrawals?.running,
        renewal=>{state={...state,renewal};});
    }
    return {state:read()};
  }
  if(command.method==="exportExits"){
    const owner = keys;
    const {reader, release} = recoveryReaders!.borrow(command.relays);
    const {exitPackages} = await exitArchive(owner, reader).finally(release);
    if(!exitPackages.length)throw new Error("No unilateral exit records have been saved yet.");
    // Compress the unchanged portable JSON here, keeping large stringify and
    // compression work off the UI thread. No provider read or graph rebuild.
    // Native streaming compression keeps SDK observation callbacks responsive
    // during large, explicitly requested downloads. Financial bytes stay exact.
    const compressed=new Blob([JSON.stringify(exitPackages)]).stream().pipeThrough(new CompressionStream("gzip"));
    const exitExport = new Uint8Array(await new Response(compressed).arrayBuffer());
    if (keys !== owner) throw new Error("The wallet session changed during the unilateral exit.");
    return {exitExport};
  }
  if(command.method==="bitcoinRecovery"){
    if(command.action==="stop"){bitcoinExit?.abort();return {state};}
    if(bitcoinExit)throw new Error("A unilateral exit is running. Pause it before reviewing another exit.");
    const owner = keys, readers = recoveryReaders!;
    const requireCurrent = () => {
      if (keys !== owner) throw new Error("The wallet session changed during the unilateral exit.");
    };
    if(command.action!=="review"&&command.action!=="quote"&&await sdkPending(sdkWalletRepository(owner.accountID)))
      throw new FinancialPending("A pending SDK payment may still spend these inputs. Check its provider outcome before starting a unilateral exit.");
    requireCurrent();
    const {reader, release} = readers.borrow(command.relays);
    let detached = false;
    try {
      const {records, exitPackages, destination} = await exitArchive(owner, reader).catch(error => {
        throw new Error(`Could not read the saved unilateral exit records (${error instanceof Error ? error.name : "unknown"}).`);
      });
      const abort = new AbortController();
      requireCurrent();
      // This view drives exit conflict checks. Keep the signed archive intact.
      for(const [entity,{record}] of records){
        if(reservesWalletInputs(entity)&&!(await activeEscrowInputs(entity,record.payload)).length)records.delete(entity);
      }
      for(const [entity,{event,record,parts}]of records)if(entity.startsWith("bitcoin:"))await saveRecovery(owner.accountID,{entity,event,parts,digest:recoveryDigest(record.payload),pending:1});
      const {bitcoinRecoveryProvider, readBitcoinFees, bitcoinRecoveryPackages, bitcoinRecoveryReview,
        savedBitcoinOutput, sweepSpendIssue, settledArkIssue, quoteExitFees, prepareFeeSponsorship, executeSavedExit} = await import("./bitcoin-recovery");
      const {boardingRecoveryInputs, knownBoardingInputs, prepareBoardingRecovery} = await import("./boarding-recovery");
      requireCurrent();
      const provider=bitcoinRecoveryProvider(walletNetwork.bitcoinURL,abort),feeWallet=await OnchainWallet.create(owner.bitcoin,CHAIN.sdk,provider);
      if(feeWallet.address!==destination)throw new Error("Bitcoin fee wallet differs from the saved destination.");
      const feeRate=await provider.getFeeRate().catch(()=>{throw new Error("Bitcoin provider fee estimate could not be read.");});
      if(!feeRate||!Number.isFinite(feeRate)||feeRate<1||feeRate>1000)throw new Error("Current Bitcoin fee estimate is unavailable or outside the supported limit.");
      let partialDeposits=false;
      if(command.action==="review"){
        const contracts=sdkContracts(owner.accountID);
        try {
          const inputs = await knownBoardingInputs(await collectContracts(contracts, {type:["boarding","executor"]}), owner.bitcoin, provider, feeWallet.network,()=>{partialDeposits=true;});
          requireCurrent();
          knownBoarding = inputs;
        }
        finally{await contracts[Symbol.asyncDispose]();}
      }
      const historyVerified=()=>!!state.recoveryVerified&&reader === readers.active;
      const fees = await readBitcoinFees(owner.accountID, owner.recovery, feeWallet);
      const boardingInputs=boardingRecoveryInputs(records,destination,knownBoarding,historyVerified());
      const {selections,packages}=await bitcoinRecoveryPackages(exitPackages,records,owner.bitcoin,fees.sponsorships,boardingInputs,financialJournal?.operations.values());
      requireCurrent();
      if(command.action==="review"){
        const feeBalance = await fees.balance();
        requireCurrent();
        const previous = state.bitcoinRecovery?.feeShortfall;
        const review = bitcoinRecoveryReview(packages, destination, feeRate, feeBalance,
          "Review the saved output and additional Bitcoin fee budget.");
        review.partialDeposits=partialDeposits;
        review.transactions=state.bitcoinRecovery?.transactions;review.outpoint=state.bitcoinRecovery?.outpoint;
        if(previous && (!feeBalance || (feeBalance.confirmed === previous.confirmed && feeRate === state.bitcoinRecovery?.feeRate))) review.feeShortfall=previous;
        state = {...state, bitcoinRecovery:review};
        return {state};
      }
      const choice = selections.get(command.outpoint ?? "");
      const original = choice?.original;
      if(original?.blocked)throw new Error(original.blocked);
      if(choice?.blocked)throw new Error(choice.blocked);
      const targets = choice?.targets ?? new Set<string>();
      const exitAccount=owner.accountID;
      const checkExitConflict=async()=>{
        requireCurrent();
        const sdk=sdkIntents(exitAccount);
        try{await assertSdkOutpointsUnlocked([...targets].map(point=>{const [txid,vout]=point.split(":");return {txid,vout:Number(vout)};}),sdk);}
        finally{await sdk[Symbol.asyncDispose]();}
        requireCurrent();
        choice?.checkRecords(financialJournal?.operations.values() ?? []);
      };
      if(command.action==="prepare"){
        if(!original&&!choice?.parts&&!choice?.material?.claim)throw new Error("Review original boarding inputs or Lightning fragments first.");
        await receiving?.pending;
        requireCurrent();
        await exitCollector?.close();
        requireCurrent();
        exitCollector=undefined;
        const account=owner.accountID;
        bitcoinExit=abort;
        try{
          await checkExitConflict();
          await writer!.status().catch(error=>{if(error?.code)throw error;});
          if(state.writer&&!state.writer.owned&&(!state.writer.leaseExpired||state.writer.activeOperation))throw new Error("Another device is active. Continue the unilateral exit there.");
          const retained=records.get(choice?.material?.claim?`exit-combined:${choice.material.claim}`:`exit:${command.outpoint}`);
          const material=retained&&(!choice?.parts||retained.record.payload.claim)?retained.record.payload as ExitMaterial:original?
            await prepareBoardingRecovery(original,owner.bitcoin,feeWallet,provider,feeRate):await prepareCombinedClaim(choice!.parts!,records,owner.bitcoin,feeWallet,Math.ceil(feeRate));
          requireCurrent();
          const checked=boardingRecoveryInputs(records,destination,knownBoarding,historyVerified()).get(command.outpoint!);
          if(checked?.blocked)throw new Error(checked.blocked);
          await checkExitConflict();
          // This signature has no financial effect until broadcast. Save exactly
          // once, then ACK + exact readback on both replicas before offering it.
          const combined=!!material.claim,previous=combined?records.get(`exit-combined:${material.claim}`):retained;
          if(previous)await saveRecovery(account,{entity:previous.record.entity,event:previous.event,parts:previous.parts,digest:recoveryDigest(previous.record.payload),pending:1});
          const saved=previous?{entity:previous.record.entity,event:previous.event,parts:previous.parts}:await queueRecovery(account,owner.recovery,combined?`exit-combined:${material.claim}`:`exit:${material.outpoint}`,material);
          await reader.checkpoint(saved.event,saved.parts);await acknowledgeRecovery(account,saved.entity,saved.event.id);
          const prepared = savedBitcoinOutput(material, combined ? "lightning-claim" : "exit", fees.sponsorships);
          const updated = packages.map(output => output.outpoint === material.outpoint ? prepared : output);
          // Preparing the sweep uses its saved inputs without reserving fee-wallet funds.
          const feeBalance = state.bitcoinRecovery?.feeBalance;
          requireCurrent();
          state = {...state, bitcoinRecovery: bitcoinRecoveryReview(updated, destination, feeRate, feeBalance, combined
            ? "Combined Lightning claim verified and backed up on both replicas. Review its exact fee before execution."
            : "Boarding sweep verified and backed up on both replicas. Review its exact fee before execution.")};
        }finally{if(bitcoinExit===abort){bitcoinExit=undefined;wakeTradeSync();}collectExits();receiving?.receivingHint();}
        return {state};
      }
      const material=choice?.material;
      if((command.action==="quote"||command.action==="execute"||command.action==="sponsor") && material && state.bitcoinRecovery){
        const issue=await sweepSpendIssue(material,provider) ?? await settledArkIssue(material,walletNetwork.url,abort.signal,provider);
        requireCurrent();
        if(issue){
          const view=state.bitcoinRecovery;
          state={...state,bitcoinRecovery:{...view,quote:undefined,error:undefined,feeShortfall:undefined,outpoint:material.outpoint,
            packages:view.packages.map(output=>output.outpoint===material.outpoint?{...output,blocked:issue.message,spendCheckTxid:issue.txid}:output)}};
          self.postMessage({state});
          throw new Error(issue.message);
        }
      }
      if(command.action==="quote" && material && state.bitcoinRecovery){
        const {transactions,feeBalance,...quote}=await quoteExitFees(material,provider,feeRate,fees.records,feeWallet,command.parent);
        requireCurrent();
        state={...state,bitcoinRecovery:{...state.bitcoinRecovery,feeBalance:feeBalance??state.bitcoinRecovery.feeBalance,feeRate,quote,transactions,outpoint:material.outpoint}};
        return {state};
      }
      await checkExitConflict();

      if(!material||!state.bitcoinRecovery||state.bitcoinRecovery.feeRate!==feeRate)throw new Error("The network fees or selected funds changed. Review the unilateral exit again.");
      if(!/^(0|[1-9][0-9]{0,6})$/.test(command.maxFee??""))throw new Error("Set an additional Bitcoin fee limit in whole sats.");
      const maxFee=Number(command.maxFee),account=owner.accountID;
      if(command.action==="execute"){
        const expected=state.bitcoinRecovery.packages.find(value=>value.outpoint===material.outpoint)?.sponsorships?.map(value=>value.child)??[];
        if(JSON.stringify(command.sponsorships??[])!==JSON.stringify(expected))throw new Error("Saved fee sponsorship changed. Review its exact inputs, fees and destination again.");
      }
      const identity=owner.bitcoin;
      if(command.action==="sponsor")await lightningExitPolicy(material,records,identity);
      // Do not race an already-running automatic claim/boarding with independent
      // Bitcoin recovery. New receiving work yields while this foreground RPC runs.
      await receiving?.pending;
      requireCurrent();
      await exitCollector?.close();
      requireCurrent();
      exitCollector=undefined;
      let offline=false;
      const authority=async()=>{
        requireCurrent();
        if(await sdkPending(sdkWalletRepository(account)))throw new FinancialPending("A pending SDK payment may still spend these inputs. Check its provider outcome before starting a unilateral exit.");
        requireCurrent();
        await checkExitConflict();
        for(const operation of financialJournal?.operations.values()??[])if(operation.status==="uncertain"){
          const submit=operation.stages.get("submit");
          if(material.kind==="exit"&&submit?.stage==="submit"&&selectedInputs(submit.request).some(input=>targets.has(`${input.txid}:${input.vout}`)))throw new Error("An Ark payment is pending for these funds. Check that payment before continuing.");
        }
        if(!offline){
          try{await writer!.status();}
          catch(error){if((error as {code?:string}).code)throw error;offline=true;}
        }
        if(state.writer&&!state.writer.owned&&(!state.writer.leaseExpired||state.writer.activeOperation))throw new Error("Another device is active. Continue the unilateral exit there.");
      };
      await authority();
      requireCurrent();
      const approvedQuote=state.bitcoinRecovery?.quote;
      const key=owner.recovery.slice();bitcoinExit=abort;
      state={...state,bitcoinRecovery:{packages,transactions:state.bitcoinRecovery?.outpoint===material.outpoint?state.bitcoinRecovery.transactions:[],feeAddress:feeWallet.address,feeRate,outpoint:material.outpoint,phase:"running",stage:"Checking your saved records and available funds"}};
      // SDK owns iteration/broadcast order. This is detached only to keep pause
      // and UI RPCs responsive; the same wallet lock/journal persists exact bytes.
      detached = true;
      void (async()=>{
       if(command.action==="sponsor")return prepareFeeSponsorship({account,key,replicas:reader,material,feeWallet,provider,abort,feeRate,maxFee,authority,records,progress:()=>{}},command.parent??"");
       return executeSavedExit({account,key,replicas:reader,material,feeWallet,provider,abort,feeRate,maxFee,authority,records,sponsorships:command.sponsorships,
        boardingInput:!!original,activeReader:()=>readers.active,lightning:{identity},
        progress:event=>{if(keys!==owner)return;
          const transactions=[...(state.bitcoinRecovery?.transactions??[])];
          if(event.txid && (event.status==="broadcast"||event.status==="confirmed")){
           const existing=transactions.find(item=>item.txid===event.txid);
           if(!existing)transactions.push({txid:event.txid,status:event.status});
           else if(event.status==="confirmed")existing.status="confirmed";
          }
          state={...state,bitcoinRecovery:{...state.bitcoinRecovery!,transactions,phase:event.status==="waiting_csv"?"waiting":"running",
          stage:event.status==="waiting_csv"?`Waiting for Bitcoin’s required delay. ${event.remainingMinutes ? "About "+event.remainingMinutes+" min remaining. " : event.remainingBlocks ? event.remainingBlocks+" blocks remaining. " : ""}Keep this wallet open to continue automatically.`:event.status==="broadcast"?(event.kind==="sweep"?"Your final payment was sent. Waiting for Bitcoin to confirm it.":"An earlier exit transaction was sent. Waiting for Bitcoin to confirm it."):event.status==="confirmed"?(event.kind==="sweep"?"Checking confirmation of your final payment.":"An earlier exit transaction confirmed. Checking the next step."):event.status==="skipped"?"An earlier transaction is already on Bitcoin. Checking the next step.":"Checking Bitcoin recovery progress"}};self.postMessage({state});},
       });
      })().then(result => {
        if (keys !== owner) return;
        if ("sponsorships" in result) {
          const updated = packages.map(output => output.outpoint === material.outpoint
            ? {...output, sponsorships: result.sponsorships} : output);
          state = {...state, bitcoinRecovery: bitcoinRecoveryReview(updated, destination, feeRate, result.feeBalance,
            "Fee sponsorship saved on both replicas. Review its exact inputs, fee and wallet destination before execution.")};
        } else state={...state,bitcoinRecovery:{...state.bitcoinRecovery!,phase:"done",stage:result.preserved?"The unilateral exit kept the escrow locked under its original terms. No funds were refunded.":"Unilateral exit confirmed"}};
      }).catch(error => {
        if (keys === owner) state={...state,bitcoinRecovery:{...state.bitcoinRecovery!,phase:"paused",...(error?.spendIssue&&{quote:undefined,packages:state.bitcoinRecovery!.packages.map(output=>output.outpoint===material.outpoint?{...output,blocked:error.spendIssue.message,spendCheckTxid:error.spendIssue.txid}:output)}),...(error?.feeShortfall && {feeBalance:error.feeShortfall,feeShortfall:{outpoint:material.outpoint,confirmed:error.feeShortfall.confirmed,topUp:approvedQuote?.limit===maxFee ? Math.max(error.feeShortfall.topUp,maxFee-error.allocatedFees+546-error.feeShortfall.confirmed) : error.feeShortfall.topUp}}),stage:"Bitcoin recovery paused; exact saved transactions are retained",error:abort.signal.aborted&&error?.name==="AbortError"?undefined:error instanceof Error?error.message:"Recovery did not finish."}};
      }).finally(() => {
        key.fill(0);
        release();
        if (bitcoinExit === abort) { bitcoinExit = undefined; wakeTradeSync(); }
        if (keys === owner) { self.postMessage({state}); collectExits(); receiving?.receivingHint(); }
      });
      return {state};
    } finally {
      if (!detached) release();
    }
  }
  if (command.method === "writer") {
    // Account authority does not own read-only exit capture. Session changes and
    // explicit Bitcoin execution stop it at their existing lifecycle boundaries.
    try {
      let result;
      if (command.action === "reconcile" || command.action === "resume" || command.action === "cancel") {
        if (!state.recoveryVerified || !financialJournal)
          throw new Error("Writer coordination: verify recovery before device handover.");
        const current = await writer!.status();
        if(current.active_operation&&command.expectedOperation&&current.active_operation!==command.expectedOperation)
          throw new FinancialPending("The saved action changed. Review its latest status before continuing.");
        if(!current.active_operation){
          // A completion hint can clear the fence after this control rendered.
          // Idle status alone never resolves uncertain local work.
          if([...financialJournal.operations.values()].some(operation=>operation.status==="uncertain"))
            throw new FinancialPending("Writer coordination: saved work still needs its exact provider outcome. No replacement was started.");
          publishFinancialRecovery();
          collectExits();
          return {state};
        }
        const submit = await financialJournal.saved(current.active_operation, "submit") ?? await financialJournal.saved(current.active_operation,"boarding");
        if (submit?.stage !== "submit" && submit?.stage!=="boarding"){
          throw new Error("Writer coordination: recover the active submission before device handover.");
        }else {
          if(submit.stage==="boarding"&&command.action!=="reconcile")
            throw new FinancialPending("This saved batch is read-only. Its exact records and input reservations are retained; check its observed completion.");
          result = await writer!.recover(command.action, current.active_operation, submit.request);
        }
      } else if (command.action === "initialize") {
        // Setup may initialize only an account that has never had a writer.
        // A concurrent claim changes fence zero and is rejected atomically.
        result = await writer!.status();
        if (result.fence === "0" && !result.device && !result.active_operation)
          result = await writer!.command("claim", "0");
      } else result = await writer![command.action]();
      publishFinancialRecovery();
      collectExits();
      if(command.action==="resume") {
        if(!connection) await handle({method:"connect"});
        await connection!.resume(result.active_operation);
        // Observation is local/UI-first; clearing the coordinator fence remains
        // an independent exact Ark check, never a client completion boolean.
        await handle({method:"connect"});
        writer?.reconcile();
      }
      return { state };
    } catch (error) {
      // Failed observation grants no new authority and does not release its
      // existing fence. Keep the exact completion action available for retry.
      if((error as {code?:string})?.code!=="writer_unobserved"){
        writer?.unavailable();
      }
      throw error;
    }
  }
  if (command.method === "recovery") {
    // Full restore is used by account opening and explicit Settings recovery.
    // Live record writes never download the archive or use a mutable relay head
    // as proof of exclusive ownership.

    const owner = keys, readers = recoveryReaders!;
    const requireCurrent = () => {
      if (keys !== owner) throw new Error("Recovery wallet session changed.");
    };
    financialJournal?.invalidateFinalize();
    state={...state,recoveryVerified:false};
    // Financial phases already underway finish before the audit snapshot;
    // graph reads are abandoned by their authority predicate, not awaited.
    await financialJournal?.run(async()=>{});
    const relays = validateReplicas(command.relays);
    const original = await loadReplicas();
    requireCurrent();
    await exitCollector?.close();
    requireCurrent();
    exitCollector = undefined;
    outbox?.close();
    outbox=undefined;
    stopWatch?.();
    // Keep authenticated local input exclusions while the candidate archive is
    // checked. A failed optional audit must neither free those inputs nor
    // disconnect otherwise eligible ordinary SDK payments.
    trading?.close();stopStandingRetry();trading=undefined;
    standing=undefined;standingAccount="";standingIssuer="";
    state = { ...state, recoveryVerified: false, recoveryIssue:undefined,
      backupSync:{phase:"checking",batch:0,destinations:relays.map(url=>({url,copied:0}))} };
    self.postMessage({ state });
    const {reader: candidate, release} = readers.borrow(relays);
    let validatingRecords=false;
    try {
      const replacing = original && !candidate.matches(original);
      const local = await localRecovery(owner.accountID);
      const destination=await onchainAddress(owner.bitcoin);
      const heads = await candidate.restore(
        owner.recovery,
        local.flatMap(record=>[record.event,...record.parts??[]]),
        async (records) => {
          requireCurrent();
          validatingRecords=true;
          validateBitcoinRecords(records,destination);
          for(const {record}of records.values())if(record.payload.kind==="trade"){
            const member=record.payload.member as TradeMember;
            if(member.actor!==tradeActor(owner,member.id))throw new RecoveryFailure("invalid");
          }
          financialOperations(records);
          for(const [entity,{record}]of records)if(entity.startsWith("rfq:")){
            const swap=record.payload as unknown as import("@arkade-os/swap").CorridorSwapRecord;
            if(entity!==`rfq:${swap.id}`)throw new Error("Saved Lightning record binding differs.");
            lightningExitTerms(swap);
          }
          if([...records.values()].some(({record})=>record.payload.kind==="trade")&&!connection){
            validatingRecords=false;
            await handle({method:"connect"});
            validatingRecords=true;
          }
          await validateExitRecords(records,destination,escrowPublicKey,new EsploraProvider(walletNetwork.bitcoinURL));
          for(const material of savedExitMaterials(records))if(material.claim){
            const policy=await lightningExitPolicy(material,records,owner.bitcoin);
            if(policy?.kind!=="claim")throw new Error("Recovery combined claim is missing its exact Lightning terms.");
          }
          validatingRecords=false;
        },
        replacing?original:undefined,
      );
      requireCurrent();
      const recoveredFinancial = financialOperations(heads);
      const retained=(await Promise.all([...heads.values()].map(({record})=>activeEscrowInputs(record.entity,record.payload)))).flat();
      const recoveredMembers=new Map<string,TradeMember>();
      for(const {record} of heads.values())if(record.payload.kind==="trade"){
        const member=record.payload.member as TradeMember;
        if(member.actor!==tradeActor(owner,member.id))throw new Error("Financial trade recovery belongs to another persona.");
        recoveredMembers.set(member.id,member);
      }
      for(const operation of recoveredFinancial){
        const submit=operation.stages.get("submit");if(submit?.stage!=="submit")continue;
        const member=submit.funding?.trade?.member??submit.payment?.trade?.member;if(member)recoveredMembers.set(member.id,member);
      }
      requireCurrent();
      if(recoveredMembers.size&&!connection)await handle({method:"connect"});
      for(const member of recoveredMembers.values()){
        requireCurrent();
        await installTradeMember(connection!.wallet,owner,member);
        requireCurrent();
        await writeMember(member);
      }
      for (const [entity, { event, record,parts }] of heads) {
        await saveRecovery(owner.accountID, {
          entity,
          event,parts,
          digest: recoveryDigest(record.payload),
          pending: 0,
          outputs:recoveryOutputs(record.payload),
        });
      }
      // Account keys, derivation and operator settings are fixed by the phrase
      // and app configuration. SDK restore reconstructs them; no replica record
      // or publication is needed for this reconstructible identity view.
      requireCurrent();
      await readers.adopt(candidate);
      requireCurrent();
      const journal = new FinancialJournal(
        owner.accountID,
        owner.recovery,
        candidate,
        recoveredFinancial,
        () => { if (financialJournal === journal) publishFinancialRecovery(); },
        () => outbox?.wake(),
      );
      journal.retainInputs(financialJournal?.retainedInputs.values()??[]);
      journal.retainInputs(retained);
      financialJournal = journal;
      const savedWithdrawal=[...heads.values()].filter(head=>head.record.payload.stage==="boarding"&&
        (head.record.payload as Extract<import("./boarding").BoardingRecord,{stage:"boarding"}>).request.withdrawal)
        .sort((a,b)=>a.event.created_at-b.event.created_at).at(-1);
      // A review contains only public SDK inputs/outputs, no signer session.
      // Keep it across audits; confirmation still reprices and checks authority.
      if(savedWithdrawal&&state.withdrawal?.phase!=="review"){
        const initial=savedWithdrawal.record.payload as Extract<import("./boarding").BoardingRecord,{stage:"boarding"}>,id=savedWithdrawal.record.entity.split(":")[1];
        const final=journal.operations.get(id)?.stages.get("boarding-finalize"),local=await recoveryRecord(owner.accountID,savedWithdrawal.record.entity);
        const txid=final?.stage==="boarding-finalize"?financialPSBT(final.request.commitmentTx!).id:undefined;
        const confirmed=txid===local?.bitcoinStatus?.txid?local?.bitcoinStatus?.confirmed:undefined;
        requireCurrent();
        state={...state,withdrawal:{id,...withdrawalDetails(initial.request.intent),txid,confirmed,phase:"paused",stage:"Checking the exact saved withdrawal"}};
      }
      state={...state,lightningSend:undefined};
      await receiving!.restore(heads);
      requireCurrent();
      outbox = createOutbox(owner,journal,candidate);
      const requireAudit = () => {
        if (financialJournal !== journal || !state.recoveryVerified) return;
        // The pool authenticates events and suppresses known IDs/own echoes.
        // Coalesce unknown remote hints into one authority invalidation; never
        // download history or install remote spending authority in routine sync.
        journal.invalidateFinalize();state = { ...state, recoveryVerified: false };
        self.postMessage({ state });
      };
      stopWatch = candidate.watch(owner.recoveryPublicKey, requireAudit, requireAudit,()=>journal.invalidateFinalize());
      refreshDeliveries();
      const recoveryLocations = await loadReplicas("recoveryLocations");
      requireCurrent();
      state = {
        ...state,
        relays: candidate.relays,
        recoveryLocations,
        recoveryIssue:undefined,
        recoveryVerified: true,
        recoveryRevision: (state.recoveryRevision ?? 0) + 1,
      };
      // Authenticated replicas can lag a coordinator-accepted command. Import
      // their records, but only coordinator catch-up establishes fresh-account
      // completeness; a nonempty archive is not an admission checkpoint.
      receiving?.receivingHint();
      publishFinancialRecovery();
      refreshFinancialRecovery();
      // Input exclusions can change without an SDK contract event. Recompute
      // the balance through its existing coalesced owner after admission.
      void observation?.refresh().catch(()=>{});
      // Show explicit handover for a recovered active intent. Merely auditing
      // never claims authority, and coordinator failure cannot undo the audit.
      void writer!.status().catch(()=>{});
      outbox.wake();
      collectExits();
      return { state };
    } catch (error) {
      requireCurrent();
      const failure=error instanceof RecoveryFailure?error:new RecoveryFailure(validatingRecords?"invalid":"check_failed");
      state = { ...state, recoveryVerified: false, recoveryIssue:failure.issue, backupSync:undefined };
      attachReplicas();
      refreshDeliveries();
      throw failure;
    } finally {
      release();
    }
  }
  if (command.method === "prepareExits") {
    if (!state.recoveryVerified || !recoveryReaders?.active || !outbox)
      throw new Error("Recovery verification is required before saving exit material.");
    if (!canCollectExits())
      throw new FinancialPending("A wallet operation is finishing. Retry when it finishes to collect new exit packages.");
    await handle({ method: "connect" });
    const collector = exitCollector;
    if (!collector) throw new FinancialPending("Recovery package collection is unavailable. Check the wallet connection and try again.");
    await collector.flush();
    await outbox.flush();
    if (!canCollectExits())
      throw new FinancialPending("A wallet operation is finishing. Retry when it finishes to collect new exit packages.");
    await collector.flush(); // Recount acknowledgement state; unchanged packages do no remote work.
    if (state.exitRecovery?.missing || state.exitRecovery?.pending)
      throw new Error("Recovery exit preparation did not finish. Background retries will continue.");
    return { state };
  }
  if (command.method === "discover") {
    if(!connection)await handle({method:"connect"});
    const active=connection!,owner=keys;
    const discoveryAt=performance.now();
    try{
      await active.discover(!!command.force);
      diagnosticStage("session.discovery",discoveryAt,{forced:command.force?1:0});
      if(connection!==active||keys!==owner)throw new Error("Wallet session changed.");
      await completeDiscovery(owner!.accountID);
      if(connection!==active||keys!==owner)throw new Error("Wallet session changed.");
      state={...state,discoveryRequired:false,discoveryVerified:true};
    }finally{
      if(connection===active&&keys===owner)await observation?.refresh().catch(()=>{});
    }
    return {state};
  }
  if (command.method === "connect") {
    financialJournal?.invalidateFinalize(); // Explicit reconnect/refresh replaces continuity evidence.
    if (!connection) {
      const pending=opening??=openWallet(keys,writer!);
      try{await pending;}finally{if(opening===pending)opening=undefined;}
    }
    await observation?.refresh(true);
    return { state };
  }
  if (command.method === "tradeIdentity")
    return { identity: tradeIdentity(keys, command.tradeID) };
  if (command.method === "authorize") {
    const owner=keys,session=state.sessionActor;
    if(command.sessionActor!==session)throw new Error("Invalid session request.");
    const guard=()=>{if(keys!==owner||state.sessionActor!==session)throw new Error("Wallet session changed.");};
    await grantTrade(command.tradeID,owner,session!,guard);
    return {identity:tradeIdentity(owner,command.tradeID)};
  }

  throw new Error("Unknown wallet command.");
}
// Serialize financial state changes. Independent reads/administrative work
// capture their account/session and reject stale results.
// Errors are deliberately bounded messages, never SDK causes or input values.
let marketObservation:{id:string;stop?:()=>void}|undefined;
let marketIdle=false;
self.onmessage = (
  event: MessageEvent<{ id: string; command: WalletCommand }>,
) => {
  if('arketDiagnostics' in event.data){
    const command=event.data.arketDiagnostics;
    diagnosticControl??=import('../diagnostics/worker').then(module=>module.install(()=>({...timings}),recordedTimingSpans));
    void diagnosticControl.then(control=>control(command)).catch(()=>{});
    return;
  }
  const { id, command } = event.data;
  if(reportTorRoute&&["inspect","create","protect","unlock","restore"].includes(command.method))
    void rawCoordinator(reportTorRoute).catch(()=>reportTorRoute(false));
  if(command.method==="networkChanged"){financialJournal?.invalidateFinalize();return;}
  if(command.method==="marketIdle"){marketIdle=command.idle;return;}
  if(command.method==="receiveView"){receiveViewOpen=command.open&&state.status==="unlocked";return;}
  if (command.method === "retryTorRelay") {
    if (reportTorRoute) void rawCoordinator(reportTorRoute).then(channel => channel.wake(), () => reportTorRoute(false));
    return;
  }
  if(command.method==="resume"){
    // Returning to the foreground is a real change of conditions: relay
    // backoff restarts, pending retries dial now and idle sockets are probed.
    if(keys&&state.status==="unlocked"){
      recoveryReaders?.active?.wake();wakeCoordinator();outbox?.wake();
      tradeQueue?.wake();
      if(financialJournal?.operations.size)refreshFinancialRecovery();
      if(state.writer?.activeOperation)writer?.reconcile();
      receiving?.receivingHint();
    }
    return;
  }
  if(command.method==="yieldWriter"){
    if(state.status==="unlocked"&&keys?.accountID===command.account&&!admission.handoverBusy()&&
      !admission.busy()&&!connection?.preparing){
      discardKeys(true);self.postMessage({writerYielded:true});
    }
    return;
  }
  if(command.method==="lockForRestart"){
    if(admission.handoverBusy()||admission.busy()||connection?.preparing){
      self.postMessage({id,error:"Finish the current wallet operation before changing the connection."});return;
    }
    const needsSetup=state.status==="empty"||state.status==="backup";
    discardKeys(true);
    if(needsSetup)state={status:"empty",connected:false};
    self.postMessage({id,result:{state}});
    return;
  }
  if(command.method==="lock"){
    // Keys, sessions and subscriptions end here; the relay transport stays
    // open so the next unlock does not rebuild Tor streams.
    discardKeys();
    state={status:"locked",connected:false};
    self.postMessage({state});return;
  }
  const captureSession=(message="Wallet session changed.")=>{
    const owner=keys,session=state.sessionActor;
    return unlockedSessionIsCurrent(owner,session)?()=>requireUnlockedSession(owner,session,message):undefined;
  };
  if(command.method==="caseChat"){
    const owner=keys,session=state.sessionActor;
    admission.runSessionGuard(id,msg=>self.postMessage(msg),()=>captureSession(),async guard=>{
      const channel=await coordinator();
      guard();
      const grant=()=>grantTrade(command.trade.id,owner!,session!,guard);
      return {caseChat:await caseChat(channel,owner!,walletNetwork.arbiter,command,grant,guard)};
    },error=>error instanceof CaseChatError?error.message:command.message?
      "Message delivery is unconfirmed. Retry to check it.":"Could not verify the arbiter conversation. Reopen this dispute to try again.");
    return;
  }
  if(command.method==="telegram"){
    const owner=keys,observerID=state.sessionActor;
    admission.runSessionGuard(id,msg=>self.postMessage(msg),()=>captureSession(),async guard=>{
      const {telegramSettings}=await import("./telegram-service");
      guard();
      const channel=await coordinator();
      guard();
      return {telegram:await telegramSettings(channel,owner!,observerID!,command.request,guard)};
    },error=>error instanceof ServiceError&&["telegram_settings","telegram_input","telegram_proof","telegram_unavailable"].includes(error.code)
      ?error.message:"Could not verify Telegram settings. Reopen this section to check the connection.");
    return;
  }
  if(command.method==="reveal"){
    const account=keys?.accountID;
    admission.runSessionGuard(id,msg=>self.postMessage(msg),()=>captureSession(),async guard=>{
      const vault=await loadVault();guard();
      if(!vault||vault.accountID!==account)throw new Error("The vault identity does not match.");
      return {phrase:await decryptPhrase(vault,command.password)};
    },error=>walletErrorMessage(error)??"Unlock your wallet again to view its recovery phrase.");
    return;
  }
  if(command.method==="tradeAction"&&offerAvailability(command.action)){
    const owner=keys,session=state.sessionActor,action=command.action;
    admission.runSessionGuard(id,msg=>self.postMessage(msg),()=>captureSession("Financial wallet session changed."),
      guard=>tradeCommands(owner!,session!,guard,coordinator).availability(command.trade,action),
      error=>error instanceof Error&&error.message.startsWith("Financial ")?error.message:
        action==="discard"?"Financial the draft deletion result is unknown. Retry to check the exact saved result.":`Financial checking whether your offer ${action==="pause"?"paused":"resumed"}. Retry to check the exact saved result.`);
    return;
  }
  if(command.method==="tradeObserved"){
    // Accept unfinished retention independently of connection/financial work.
    // The outbox and standing owner commit it; display receipt is not a commit.
    if(!keys||state.status!=="unlocked"){self.postMessage({id,error:"Unlock your wallet first."});return;}
    const owner=keys,journal=financialJournal,session=state.sessionActor;
    const current=()=>{if(keys!==owner||financialJournal!==journal||state.sessionActor!==session)throw new Error("Wallet session changed.");};
    void (async()=>{
      if(!command.trade.details){
        if(!journal)throw new Error("Recipient recovery needs its wallet journal.");
        const member=await readMarket<TradeMember>("members",command.trade.id);current();
        if(!member||member.actor!==tradeActor(owner,command.trade.id))throw new Error("Recipient recovery membership is missing.");
        const required=await recipientRecoveryRequired(member,command.trade,journal,current);current();
        self.postMessage({id,result:{recipientRecoveryRequired:required}});return;
      }
      const trade=command.trade;
      if(trade.state==="matched")trading?.observeMatch(trade);
      observeTrade(trade);
      if(trade.state==="matched"||trade.state==="disputed"||trade.state==="releasing"||tradeQueue||needsEscrowRenewal(trade)||escrowRenewalAt(trade)!==undefined){
        const persona=tradeActor(owner,trade.id);
        if(persona===trade.maker||persona===trade.taker){
          tradeFollowUpFor(owner,session).observe(trade);
        }
      }
      if (["disputed","adjudicating","resolved"].includes(trade.state)) {
        const d=details(trade);
        if ((d.bitcoinRecoveryRuling && d.bitcoinRecoveryRuling===d.ruling?.command.command_id) || rulingUsesBitcoin(trade,d)) {
          const deliveries=await caseDeliveries();current();
          deliveries.include(trade.id);
          refreshDeliveries();
        }
      }
      self.postMessage({id,result:{}});
    })().catch(()=>self.postMessage({id,error:"Could not retain this trade observation. Retry its saved record."}));
    return;
  }
  if(command.method==="serviceWatch"){
   if(command.after===undefined){if(marketObservation?.id===command.watch){marketObservation.stop?.();marketObservation=undefined;}self.postMessage({id,result:{}});return;}
   const owner=keys,session=state.sessionActor,entry={id:command.watch,stop:undefined as (()=>void)|undefined};
   marketObservation?.stop?.();marketObservation=entry;
   void coordinator().then(channel=>{
    if(marketObservation!==entry||keys!==owner||state.sessionActor!==session||!owner)throw new Error("Wallet session changed.");
    entry.stop=channel.observe(command.after!,change=>{if(marketObservation===entry)self.postMessage({serviceEvent:{observer:entry.id,change}});},error=>{if(marketObservation===entry)self.postMessage({serviceEvent:{observer:entry.id,error:error?.message,code:(error as {code?:string})?.code}});},()=>marketIdle);
    self.postMessage({id,result:{}});
   }).catch(error=>self.postMessage({id,error:error.message}));return;
  }
  if(command.method==="retryReputation"){
    const current=captureSession();
    void (async()=>{
      if(!current)throw new Error("Connect your wallet before retrying reputation.");
      current();stopStandingRetry();standingFor().resumeRetries();await trades().retryReputation();current();
      self.postMessage({id,result:{state}});
    })().catch(error=>self.postMessage(classifyCommandError(id,error,state)));
    return;
  }
  if(command.method==="retryBackups"){
    if(!keys||!outbox){self.postMessage({id,error:"Unlock your wallet first."});return;}
    outbox.wake();self.postMessage({id,result:{}});return;
  }
  if (command.method === "deviceVaultKey") {
    const owner=keys,session=state.sessionActor;
    const guard=()=>requireUnlockedSession(owner,session,"Wallet changed.");
    // Local enrollment must be able to prompt while network opening is pending.
    void (async()=>{
      if(import.meta.env.MODE!=="native")throw new Error("Device enrollment is unavailable here.");
      guard();
      const vault=await loadVault();
      guard();
      if(!vault||owner?.accountID!==vault.accountID||vaultDeviceBinding(vault)!==command.binding)
        throw new Error("Wallet changed.");
      const raw=await exportDeviceVaultKey(vault,command.password);
      try{
        guard();
        self.postMessage({id,result:{deviceVaultKey:raw}},[raw.buffer]);
      }finally{if(raw.byteLength)raw.fill(0);}
    })().catch(error=>self.postMessage(classifyCommandError(id,error,state)));
    return;
  }
  if(command.method==="service"){
   const owner=keys,session=state.sessionActor;
   void (async()=>{
    if(command.operation!=="configuration"&&(!owner||state.status!=="unlocked"))throw new Error("Unlock your wallet first.");
    if(["command","writer","execute","admin","arbiter","case_chat"].includes(command.operation))throw new Error("Use the operation's existing approval owner.");
    const channel=await coordinator();let payload=command.payload;
    const guard=()=>{if(keys!==owner||state.sessionActor!==session)throw new Error("Wallet session changed.");};guard();
    if(command.operation==="snapshot"&&(payload as {recent?:boolean}).recent){
     if(!writer)throw new Error("Account read authorization is unavailable.");
     payload={recent:true,known:(payload as {known?:Record<string,string>}).known,authorization:writer.archiveAuthorization()};
    }
    const operation=command.operation;
    if(operation==="authenticate"&&(payload as {public_key:string}).public_key!==session)throw new Error("Invalid observer request.");
    if(operation==="authorize")throw new Error("Use the wallet trade authorization owner.");
    const detail=operation==="trade"?payload as {id?:string;summary?:boolean;standing_actor?:string}:undefined;
    const read=(kind:"trade"|"chat"|"snapshot",input:unknown)=>channel.read(kind,input,async()=>{
      const trade=(input as {id?:string}).id;if(trade)await grantTrade(trade,owner!,session!,guard);
    },guard);
    const response=operation==="authenticate"?await channel.authenticateSession():
     detail&&typeof detail.id==="string"&&!detail.summary&&!detail.standing_actor
      ?await readTradeWithMatchReceipt(detail.id,tradeActor(owner!,detail.id),input=>read("trade",input),guard)
      :operation==="trade"||operation==="chat"||operation==="snapshot"?await read(operation,payload):await channel.send(channel.prepare(operation,payload));
    guard();
    self.postMessage({id,result:{service:response}});
   })().catch(error=>self.postMessage({id,error:error instanceof Error?error.message:"Service unavailable."}));return;
  }
  if(command.method==="discover"||command.method==="restoreReservations"){
    const owner=keys,session=state.sessionActor;
    // Administrative RPC completion is not signing. Protect the actual SDK/exit
    // owner while letting discovery join an in-progress ordinary connection.
    if(command.method==="discover"&&(connection?.wallet.isTransactionBusy()||connection?.batchActive()||ordinaryBitcoinBusy())){
      self.postMessage({id,error:"Financial signing is active. Discovery can continue when it finishes."});return;
    }
    // Read-only SDK discovery must not hold emergency export, inspection or
    // ordinary commands behind Bitcoin address reads. The client joins identical
    // requests; the public scanner coalesces contract subscription updates. This
    // never replaces the wallet or changes its receive policy.
    void handle(command).then(result=>{
      if(keys!==owner||state.sessionActor!==session){self.postMessage({id,error:"Wallet session changed."});return;}
      self.postMessage({id,result});
    },error=>self.postMessage({id,recoveryIssue:error instanceof RecoveryFailure?error.issue:undefined,
      error:error instanceof RecoveryFailure?error.message:error instanceof Error&&error.message.startsWith("Financial ")?
      error.message:"Financial wallet discovery is incomplete. Funds already found remain visible; retry when the provider is available."}));
    return;
  }
  if(command.method==="retryDelegation"){
    const active=connection,owner=keys;
    if(!active||!owner||state.status!=="unlocked"||!state.delegationEnabled){
      self.postMessage({id,error:"Enable offline renewal in your connected wallet first."});return;
    }
    void active.retryDelegation().then(()=>{
      if(active!==connection||owner!==keys)throw new Error("Wallet session changed.");
      void observation?.refresh().catch(()=>{});
      self.postMessage({id,result:{state}});
    }).catch(error=>self.postMessage({id,error:active===connection&&owner===keys&&error instanceof FinancialPending
      ?error.message:"Wallet session changed."}));
    return;
  }
  if(command.method==="destination"){
    // Local parsing is a read. Reuse this worker's public SDK and network
    // binding without waiting behind financial work or publishing a snapshot.
    try{
      if(!keys||state.status!=="unlocked")throw new Error("Unlock your wallet first.");
      self.postMessage({id,result:{destinations:paymentDestinations(command.value,state.address??"")}});
    }catch(error){self.postMessage({id,error:error instanceof Error?error.message:"Check the payment destination."});}
    return;
  }
  // Observer/persona grants sign session challenges, never spending intent.
  // Local access reads must remain available during SDK scans/financial waits.
  if((command.method==="tradeChat"&&command.text===undefined&&!!connection)||command.method==="authorize"||command.method==="tradeIdentity"||command.method==="tradeIDs"||command.method==="reviewTrade"){
    admission.runSessionGuard(id,msg=>self.postMessage(msg),()=>captureSession(),
      ()=>handle(command,command.method==="tradeIDs"?display=>self.postMessage({id,display}):undefined),()=>"Trade access is unavailable. Unlock or reconnect to retry.","Trade access is unavailable. Unlock or reconnect to retry.");
    return;
  }
  if(command.method==="inspect"&&keys){self.postMessage({id,result:{state:{...state,timings:{...timings}}}});return;}
  if(command.method==="bitcoinDisputeDelivery"){
    // Exact package verification/local retention is independent of financial
    // dispatch. It grants no payout, observation or reservation authority.
    void handle(command).then(result=>self.postMessage({id,result}),()=>self.postMessage({id,error:
      "Arket couldn’t verify the unilateral exit for this trade. Restore the trade and try again."}));return;
  }
  if(command.method==="bitcoinDispute"){
    void handle(command).then(result=>self.postMessage({id,result}),error=>self.postMessage({id,
      recoveryIssue:error instanceof RecoveryFailure?error.issue:undefined,
      error:error instanceof RecoveryFailure||error instanceof Error&&/^(Bitcoin |Financial |Recovery (replica|relay|record|history)|Wallet session|The ruling changed|The saved unilateral exit |Unilateral exit )/.test(error.message)
        ?error.message:"Arket couldn’t finish the unilateral exit. Your saved progress is safe. Try again."}));return;
  }
  if(command.method==="conversion"&&command.action!=="send"){
    admission.runSessionGuard(id,msg=>self.postMessage(msg),()=>captureSession(),
      ()=>handle(command),
      error=>error instanceof Error&&error.message.startsWith("Financial ")?error.message:"Financial Bitcoin conversion review is unavailable. Your deposits and saved attempts are unchanged.");
    return;
  }
  if(command.method==="resumePayment"&&state.payment?.id===command.id&&!financialJournal?.operations.has(command.id)){
    const owner=keys,active=connection,payment=state.payment;
    const failed=()=>self.postMessage({id,error:"Could not verify the saved payment. Its exact ID is retained; no replacement was sent."});
    if(!owner||!active){failed();return;}
    void (async()=>{
      // A retained guarded payment keeps its original execution path. This
      // branch performs only the current SDK payment's output lookup.
      if(await financialJournal?.saved(payment.id,"submit"))throw new Error("Guarded payment requires its original recovery.");
      await observeOrdinaryPayment(active,owner,payment);
      if(keys!==owner||connection!==active||state.payment?.id!==payment.id)throw new Error("Wallet session changed.");
      self.postMessage({id,result:{state}});
    })().catch(failed);return;
  }
  if(command.method==="withdrawal"&&command.action==="check"){
    void checkWithdrawal(command.id).then(result=>self.postMessage({id,result}),()=>self.postMessage({id,error:"Financial Bitcoin confirmation is unavailable or already pending. Your exact saved withdrawal is unchanged."}));return;
  }
  if(command.method==="tradeUpdateRead"){
    const owner=keys;
    admission.runSessionGuard(id,msg=>self.postMessage(msg),()=>captureSession(),
      async guard=>({tradeUpdateRead:await tradeUpdateRead(owner!,command.mark,guard)}),
      ()=>"Could not open or save read positions for trade updates.","Could not open or save read positions for trade updates.");
    return;
  }
  if(command.method==="cacheTrades"){
    if(!keys||state.status!=="unlocked"){self.postMessage({id,error:"Unlock your wallet first."});return;}
    const owner=keys;
    admission.runSessionGuard(id,msg=>self.postMessage(msg),()=>captureSession(),
      async guard=>{await cachedTrades(owner,command.trades,guard);return {};},
      ()=>"Could not save these trades for this device.","Could not save these trades for this device.");
    return;
  }
  if(command.method==="offerPresets"){
    const owner=keys;
    admission.runSessionGuard(id,msg=>self.postMessage(msg),()=>captureSession(),
      async guard=>({offerPresets:await offerPresets(owner!,command.values,guard)}),
      ()=>"Could not open or save your offer templates. Your draft is unchanged.");
    return;
  }
  // Display reads have no authority and never occupy the financial command
  // queue. A slow history provider cannot hold chat, a release or its feedback.
  if(command.method==="activity"){
    void readActivity(command).then(result=>self.postMessage({id,result}),()=>self.postMessage({id,error:connection?
      "Could not load wallet activity. Your saved operations are unchanged.":"Connect your wallet to load its activity."}));
    return;
  }
  if(command.method==="lightningDetails"){
    const failed="This device could not open the saved Lightning record. Reconnect, or restore its wallet backup.";
    admission.runSessionGuard(id,msg=>self.postMessage(msg),()=>receiving?captureSession():undefined,
      async()=>({lightningDetails:await receiving!.details(command.id)}),()=>failed,failed);
    return;
  }
  // Registering a reusable receiver involves a remote lookup. Preserve normal
  // command admission while allowing local wallet requests to finish independently.
  if(command.method==="receiveLightning"&&command.reusable&&command.amount===undefined&&command.id===undefined&&connection&&receiving){
    admission.runSessionGuard(id,msg=>self.postMessage(msg),()=>captureSession(),async()=>{
      writer?.checkLease();
      const {receiverLnurl}=await handle(command);
      return {receiverLnurl};
    },()=>"Could not get your Lightning QR code. Try again.");
    return;
  }
  const received=performance.now();
  // Queue wait and handler time are reported separately: a slow device spends
  // them in the handler, a busy wallet in the queue.
  const step=command.method==="tradeAction"?`tradeAction.${command.action}`:command.method;
  const outcome=(error?:unknown)=>!error?"ok":error instanceof RecoveryFailure?"recovery":error instanceof PaymentAmountError?"amount":error instanceof WalletPaymentPending?"paymentPending":
    error instanceof FinancialBusy?"busy":error instanceof FinancialPending?"pending":(error as {code?:string})?.code==="standing_pending"?"standing":"refused";
  void admission.enqueue(async () => {
    const run=performance.now(),commandStage=(error?:unknown)=>diagnosticStage("command",received,{step,queueMs:run-received,runMs:performance.now()-run,outcome:outcome(error)});
    try {
      writer?.checkLease(); // Also catch expiry after a suspended worker wakes.
      const before=state.status;
      const result=await handle(command);
      self.postMessage({id,result});
      if(command.method==="tradeAction"&&(command.action==="publish"||command.action==="match"))void trading?.refreshReputation();
      // Give the new client its reload capsule before replica progress can
      // publish an unlocked snapshot. All subscriptions keep this same owner.
      if(before!=="unlocked"&&result.state?.status==="unlocked"){
        attachReplicas();refreshDeliveries();
      }
      commandStage();
    } catch (error) {
      commandStage(error);
      if((error as {code?:string})?.code==="standing_pending")void trading?.refreshReputation();
      self.postMessage(classifyCommandError(id,error,state));
    }
  },()=>{
      wakeTradeSync();
      // A connect/unlock snapshot may arrive while its command is busy. Start
      // the existing SDK owner once idle, including persisted Bitcoin receiving.
      startWalletMaintenance();
      exitCollector?.wake();
      receiving?.receivingHint();
  },handoverAdmission(command.method)==="interruptible");
};
