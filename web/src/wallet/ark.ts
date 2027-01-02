import {offerPolicy,type OfferTimingPolicy} from "../trade/offer-limits";
import {observeSale,readReservedSale,salePublication,type SaleObservation} from "./sale-reserve";
import {CHAIN,COORDINATOR,DEPLOYMENT,NETWORK} from "../deployment";
import {takeRateDeadline,takeRateUsable} from "../trade/rates";
import {publicationAmounts,spendableSaleSats} from "../trade/terms";
import {contributionCoverage} from "./contribution-coverage";
import {DiscoveryReads} from "./discovery";
import {configuredRecoveryRelays,recoveryDigest} from "./recovery";
import {coordinator,defaultCoordinatorRelay} from "../service";
import {sdkMaintenance,durableSdkIntents} from "./sdk-maintenance";
import {walletDiscoveryComplete,saveNetworkConfig} from "./storage";
import {InputExclusions} from "./input-exclusions";
import {TradeValidationError,PaymentAmountError,paymentAmount,hex,unhex} from "../protocol";
import {makerInputCount,signJointFunding} from "./joint-funding";
import {
  type Recipient, type VirtualCoin,
  CachingOperatorProvider,
  collectContracts,
  DefaultContractHandler,
  IndexedDBContractRepository,
  IndexedDBBatchRegistrationRepository,
  IndexedDBWalletRepository,
  Wallet,
  EsploraProvider,
  identityDescriptor,deriveDescriptorLeafPubKey,
  RestExecutorProvider, ExecutorRequestError, type ExecutorWatchRegistration, type ExecutorDelegation, READ_TIMEOUT_MS,
  defaultEmulatorPubkey, timelockToSequence, watchExecutorContracts,
  RestOperatorProvider,
  SendDeadlineExceededError,
  RestIndexerProvider,
  type OnchainProvider,
  type Identity,
  OnchainWallet,
  getArkPsbtFields,
  VtxoTaprootTree,
  type OperatorProvider,
  type SettlementEvent,
  canSpendOffchain,
  canRecoverOnchain,
  ArkAddress,
  resolveEventSource
} from "@arkade-os/sdk";
import { IndexedDbAssetSwapRepository,type AssetSwapRepository } from "@arkade-os/swap/repositories/indexedDB";
import {prepareWithdrawal,sdkWithdrawal} from "./withdrawal";
import {
  validateFunding,
  finalizationObserved,
  recordedSigners,
  journaledOffchainProvider,
  type FinancialJournal, type FinancialOperation, type FundingApproval, type EscrowFunding, type SharedSale,
  type FinancialObserver,
  resumeFinancial,
  fundingRetryPacket,
  FundingAdmissionRefused,
  type SubmitRecord,
} from "./financial";
import {
  verifySubmissionResponse,
  parseSubmit,
  type Submit,
  financialPSBT,
  withholdCheckpoints,
  MAX_ARK_INPUTS,
  MAX_ARK_PSBT_CHARS,
} from "./psbt";
import {requireFreshInputs, type ReleaseInputs, type SelectedEligibility} from "./payment";
import {paymentAddress,withdrawalScript} from "./destination";
import {validStandingEnvelope} from "./standing-window";
import type {EscrowBinding} from "./contracts";
import {installOwnedContract,signSellerPairing} from "./trade";
import {checkSaleTransfer,installSaleCoin,isOwnedContract,ownedContractTypes,ownedLocator,saleInputs,saleSources} from "./sale-coin";
import { recoveryRecord,measured } from "./recovery-store";
import type {Trade} from "../protocol";
import {checkPaymentFields,verifyMixedPayment,details,fundingTarget,fundingRecipient,payoutPeer,roleOf,checkpointTrade,settlementPlan,type TradeInput,type TradeMember,type Payout} from "../trade/model";
import {timings} from "./timings";
import {diagnosticStage} from "../diagnostics/tap";
import {executorMaxFeeSats,WalletPaymentPending,FinancialPending,RenewalPaused,ProviderConfirmationRequired,BatchConnectionUnavailable,PublishRefusal,TradeFundsUnavailable,WalletRefusal} from "./types";
import {walletErrorMessage} from "./command-admission";
import type {FinalizationAuthorization,ReservationAuthorization,WriterSession} from "./writer";

// Invocation-local market hooks; unscoped recovery uses the same checks
// resolved from the worker's current Trade session.
export type TradeExecution = {
  releaseInputs?:ReleaseInputs;
  funding?: (id:string,submit:SubmitRecord,jointInputs?:VirtualCoin[])=>Promise<ReservationAuthorization|void>;
  finalizing?: (id:string,submit:SubmitRecord)=>Promise<FinalizationAuthorization|void>;
  payout?: (id:string,trade:Trade,archivedSubmit?:string)=>Promise<FinalizationAuthorization>;
};
type ContributionExecution<T=void> = TradeExecution & {
  authorize:(batch?:SaleObservation)=>Promise<T>;
  renewing?:(active:boolean)=>void;
  observed?:(operation:string)=>void;
  automaticSale?:boolean;
};
type PaymentPreparation={
  kind:"payment";
  dispatched:boolean;
  validUntil?:number;
  sale?:{check:()=>void;authorize:(request:Submit,parsed:ReturnType<typeof parseSubmit>)=>Promise<void>};
};
type FundingPreparation={
  kind:"funding";trade:FundingApproval;selection:SelectedEligibility;
  contracts?:EscrowFunding["contracts"];execution:TradeExecution;observed?:ContributionExecution["observed"];
};

type SpendingSession={maintenanceAllowed?:(reviewedWithdrawal?:boolean)=>boolean;receiving?:()=>boolean;delegating?:()=>boolean;
  watchingDeposit?:()=>boolean;
  boardingChanged?:(value:Omit<NonNullable<import("./types").WalletState["receiving"]>,"address">)=>void;
  conversionChanged?:(value:NonNullable<import("./types").WalletState["conversion"]>)=>void;
  maintenanceChanged?:(state:{phase:"running"|"ready"|"paused";stage:string;reason?:"provider"|"fee"|"recovery"|"outcome"})=>void;
  refresh?:()=>Promise<unknown>;
  settled?:()=>void;
  tradeWriter?:(trade:Trade)=>WriterSession;
  sdkWithdrawalChanged?:(value:NonNullable<import("./types").WalletState["withdrawal"]>)=>void;
  intentChanged?:(id:string)=>void;
  escrowOwner:(binding:EscrowBinding)=>Promise<string>;
  current?:()=>boolean;
  reservationsKnown?:()=>boolean;
};

export const walletNetwork = {
  offerPolicy:undefined as OfferTimingPolicy|undefined,
  standingKeys: undefined as import("../api.gen").components["schemas"]["WalletNetwork"]["standingKeys"],
  url: CHAIN.arkURL as string,
  signer: CHAIN.signer as string,
  bitcoinURL: CHAIN.bitcoinURL as string,
  boardingEnabled:false,
  fixture:false,
  lightningEnabled:false,
  bitcoinDisputesAcceptance:false,
  arbiter:"",feeAddress:"",
  recoveryRelays: undefined as string[] | undefined,
  executorURL: CHAIN.executorURL as string|undefined,
};
let indexer = new RestIndexerProvider(walletNetwork.url);
let configured:Promise<void>|undefined;
type NetworkConfig=import("../api.gen").components["schemas"]["WalletNetwork"];
let configRead:Promise<NetworkConfig>|undefined;
function readNetworkConfig(){
  return configRead??=coordinator().then(c=>c.call<NetworkConfig>("configuration")).finally(()=>{configRead=undefined;});
}
export function applyWalletNetwork(config:NetworkConfig){
  if(config.network!==NETWORK || config.coordinator!==COORDINATOR)
    throw new Error("Financial wallet configuration belongs to another deployment.");
  const fixture=NETWORK==="mutinynet" && config.fixture===true && ["127.0.0.1","localhost","[::1]"].includes(self.location.hostname) &&
    new URL(config.arkURL).origin===self.location.origin && new URL(config.bitcoinURL).origin===self.location.origin;
  // A market-only fixture has no wallet provider. It must never fall through
  // to public Mutinynet now that ordinary opening needs no market setup.
  if(config.fixture===true&&!fixture)
    throw new Error("Financial wallet configuration has no isolated provider. No external wallet service was contacted.");
  if(!/^(02|03)[0-9a-f]{64}$/.test(config.signer) || !fixture &&
    (config.signer!==CHAIN.signer || config.arkURL!==CHAIN.arkURL || config.bitcoinURL!==CHAIN.bitcoinURL))
    throw new Error("Financial wallet configuration differs from the pinned network.");
  const fixtureExecutor=fixture&&typeof config.executorURL==="string"&&new URL(config.executorURL).origin===self.location.origin?config.executorURL:undefined;
  // The bundled origin serves assets, not the coordinator's /relay proxy.
  // Resolve coordinator-advertised /relay for installed profiles.
  const installedRelay=import.meta.env?.MODE==="native"?defaultCoordinatorRelay():undefined;
  Object.assign(walletNetwork,{offerPolicy:offerPolicy(config),url:config.arkURL,signer:config.signer,bitcoinURL:config.bitcoinURL,fixture,
    bitcoinDisputesAcceptance:config.bitcoinDisputesAcceptance===true,
    executorURL:fixture?fixtureExecutor:CHAIN.executorURL,
    boardingEnabled:config.boardingEnabled===true,lightningEnabled:config.lightningEnabled===true,
    arbiter:config.arbiter??"",feeAddress:config.feeAddress??"",
    recoveryRelays:Array.isArray(config.recoveryRelays)?configuredRecoveryRelays(config.recoveryRelays,self.location.origin,installedRelay):undefined,
    standingKeys:Array.isArray(config.standingKeys)?config.standingKeys:undefined});
  indexer=new RestIndexerProvider(walletNetwork.url);
}
// The last validated configuration opens the wallet at once. Its live
// verification follows when the route is ready and replaces the cached flags.
let refreshNetwork:(()=>Promise<void>)|undefined;
export function useCachedWalletNetwork(config:NetworkConfig,current:()=>boolean,onRefresh?:()=>void){
  try{applyWalletNetwork(config);}catch{return;}
  configured=Promise.resolve();
  let inflight:Promise<void>|undefined;
  const refresh=()=>inflight??=readNetworkConfig().then(fresh=>{
    if(refreshNetwork!==refresh||!current())return;
    applyWalletNetwork(fresh);
    if(typeof indexedDB!=="undefined")void saveNetworkConfig(self.location.origin,fresh).catch(()=>{});
    refreshNetwork=undefined;onRefresh?.();
  }).catch(()=>{}).finally(()=>{inflight=undefined;});
  refreshNetwork=refresh;
  void refresh();
}
export function configureWalletNetwork(load?:()=>Promise<NetworkConfig>){
  if(refreshNetwork&&!load){void refreshNetwork();return configured!;}
  return configured ??= (async()=>{
    const config=await (load??readNetworkConfig)();
    applyWalletNetwork(config);
    if(!load&&typeof indexedDB!=="undefined")void saveNetworkConfig(self.location.origin,config).catch(()=>{});
  })().catch(error=>{configured=undefined;throw error;});
}
// A wizard retry can update terms, never provider bindings or SDK state.
export async function readOfferPolicy(refresh:boolean,guard:()=>void){
  if(!refresh||!configured)await configureWalletNetwork();
  else{
    const config=await readNetworkConfig();
    guard();
    if(config.network!==NETWORK||config.coordinator!==COORDINATOR||config.signer!==walletNetwork.signer||
      config.arkURL!==walletNetwork.url||config.bitcoinURL!==walletNetwork.bitcoinURL||
      (config.arbiter??"")!==walletNetwork.arbiter||(config.feeAddress??"")!==walletNetwork.feeAddress)
      throw new TradeValidationError("The market configuration has changed. Reopen the wallet.");
    walletNetwork.offerPolicy=offerPolicy(config);
  }
  if(!walletNetwork.offerPolicy)throw new TradeValidationError("Trade policy is unavailable.");
  return walletNetwork.offerPolicy;
}
export const observeArkFinalization: FinancialObserver = (request,response,saved,retain) =>
  finalizationObserved(indexer,request,response,recordedSigners(saved,walletNetwork.signer.slice(2)),retain);
export const fundingIndex=()=>({reader:indexer,active:walletNetwork.signer.slice(2)});
function operatorPin(expectedSigner: string) {
  return (info: import("@arkade-os/sdk").OperatorInfo) => {
    if (info.network !== CHAIN.sdk || info.signerPubkey !== expectedSigner)
      throw new TradeValidationError("The Ark operator does not match this wallet’s configured network and signer.");
    if (NETWORK==="mainnet" &&
      (info.checkpointTapscript!==CHAIN.checkpoint || info.unilateralExitDelay!==BigInt(CHAIN.exitDelay) ||
       info.boardingExitDelay!==BigInt(CHAIN.boardingDelay!) || info.forfeitAddress!==CHAIN.forfeitAddress ||
       info.dust!==330n || info.vtxoMinAmount!==330n || info.vtxoMaxAmount!==50_000_000n ||
       info.maxTxWeight!==40_000n || info.maxOpReturnOutputs!==2n))
      throw new TradeValidationError("The mainnet Ark operator's policy differs from this release.");
  };
}

export async function fundingOwnership(wallet:Wallet,{tx,inputs}:ReturnType<typeof parseSubmit>){
  let subdust:EscrowFunding["subdust"];
  const scripts=new Set(inputs.map(input=>input.script));
  const parked=hex(wallet.offchainTapscript.address(wallet.network.hrp,wallet.operatorPubkey).subdustPkScript);
  // Output zero is the agreed escrow. Ark parks small change at the wallet's
  // own OP_RETURN key. Anchors and extensions are checked by validateFunding.
  for(let vout=1;vout<tx.outputsLength;vout++){
    const output=tx.getOutput(vout);
    if(!output.amount)continue;
    const script=hex(output.script!);
    if(script===parked&&output.amount<330n){
      if(subdust)throw new Error("Financial funding has more than one parked change output.");
      subdust={vout,script,value:Number(output.amount)};
    }else scripts.add(script);
  }
  return {contracts:await fundingContracts(wallet,scripts),subdust};
}

async function fundingContracts(wallet:Wallet,scripts:Set<string>){
  const contracts:EscrowFunding["contracts"]={};
  const rows=await collectContracts(wallet.contractRepository,{script:[...scripts]});
  for(const contract of rows){
    if(!isOwnedContract(contract))throw new Error("Financial funding requires an ordinary wallet contract.");
    // The SDK can omit signing metadata for the identity's own contract.
    const descriptor=contract.metadata?.signingDescriptor??await identityDescriptor(wallet.identity);
    const {owner,params}=ownedLocator(contract);
    if(typeof descriptor!=="string"||hex(deriveDescriptorLeafPubKey(descriptor))!==owner)
      throw new WalletRefusal("Your wallet couldn’t verify where your change would return. Funding stopped before submission.");
    contracts[contract.script]={type:contract.type,descriptor,params};
  }
  return contracts;
}

// An unpaid HD change address may be absent from SDK discovery on a new device.
async function installFundingContracts(wallet:Wallet,funding:EscrowFunding){
  for(const [script,contract] of Object.entries(funding.contracts)){
    // A later spend of a sale coin cannot register new permissions. Only
    // its validated original publication may enrol the spendable output.
    if(contract.type==="arkade")continue;
    const address=new ArkAddress(wallet.operatorPubkey,unhex(script).slice(2),wallet.network.hrp).encode();
    await installOwnedContract(wallet,{...contract,type:contract.type,address});
  }
}

export async function restoreSaleCoins(wallet:Wallet,operations:Iterable<FinancialOperation>,guard:()=>void){
  const restored=new Set<string>();
  for(const op of operations){
    const saved=op.stages.get("submit");
    if(op.status==="refused"||saved?.stage!=="submit"||!saved.funding?.offlinePairing)continue;
    const {snapshot,member}=saved.funding;
    if(snapshot.state!=="draft"||snapshot.maker_role!=="seller"||!details(snapshot).offlinePairing)continue;
    if(validateFunding(saved.request,saved.funding).tx.id!==op.id)
      throw new TradeValidationError("The sale record differs from its original publication.");
    await installSaleCoin(wallet,snapshot,member,true);
    guard();
    restored.add(op.id);
    // An earlier listing may have expired and dropped out of the active
    // journal while a newer listing still needs its original sale output.
    const shared=saved.funding.sharedSale;
    if(shared){
      const source=financialPSBT(shared.signedArkTx).id;
      if(!restored.has(source)){
        await installSaleCoin(wallet,snapshot,member,true,shared);
        guard();
        restored.add(source);
      }
    }
  }
}

// The SDK normally refreshes the affected contracts before delivering its
// wallet event. A matching transaction on the existing stream can start the
// independent exact-output read while the coordinator reply is in flight.
class TradeIndexer extends RestIndexerProvider {
  declare scriptReadGate?: DiscoveryReads;
  finalizing?:{id:string;check:()=>void};
  override async *getSubscription(...args:Parameters<RestIndexerProvider["getSubscription"]>){
    for await(const event of super.getSubscription(...args)){
      const pending=this.finalizing;
      if(pending&&(event.txid===pending.id||event.newVtxos?.some(coin=>coin.txid===pending.id))){
        this.finalizing=undefined;
        pending.check();
      }
      yield event;
    }
  }
}

export class PinnedArkProvider extends RestOperatorProvider {
  wallet?: Wallet;
  // One preparation owns SDK exclusion and its exact consent. Lightning send
  // selection belongs to that send, not a second ordinary-payment context.
  private preparation?:
    | {kind:"loading"}
    | {kind:"sdk-recovery"}
    | PaymentPreparation
    | FundingPreparation;
  get preparing() { return this.preparation !== undefined; }
  private sdkSince?:number;
  private batchStream?:{ready:Promise<void>;signal:AbortSignal};
  maintenance?:ReturnType<typeof sdkMaintenance>;
  readonly exclusions:InputExclusions;
  constructor(
    network:Pick<typeof walletNetwork,"url"|"signer">,
    private readonly journal: () => FinancialJournal | undefined,
    private readonly account: string,
    private readonly spending?: SpendingSession,
    swaps?:AssetSwapRepository,
  ) {
    super(network.url,{validateInfo:operatorPin(network.signer)});
    this.exclusions=new InputExclusions(journal,swaps);
  }
  private tradeProvider(operation:string,recover?:SubmitRecord,execution=this.preparation?.kind==="funding"?this.preparation.execution:undefined) {
    const journal = this.journal();
    if(!journal)throw new TradeValidationError("The trade journal is unavailable.");
    const session=this.spending,wallet=this.wallet;
    if(!session || !wallet) throw new Error("Financial dispatch is disabled in this wallet session.");
    // Completed operations can be absent from startup reservations. Resume
    // already authenticated their exact submission before choosing a writer.
    const initial=recover??journal.operations.get(operation)?.stages.get("submit");
    const trade=initial?.stage==="submit"?(initial.funding??initial.payment):undefined;
    if(!trade)throw new TradeValidationError("The exact saved trade submission is required before dispatch.");
    const writer=session.tradeWriter?.(trade.snapshot);
    if(!writer)throw new TradeValidationError("This trade's device authority is unavailable.");
    const fence=()=>{
      const value=writer.dispatchFence(operation);
      if(this.journal()!==journal || !value) throw new Error("Writer coordination: verify recovery and claim this browser before financial work.");
      return value;
    };
    const submission=(id:string)=>{
      if(id!==operation)throw new Error("Financial submission belongs to another trade operation.");
      if(journal.operations.get(id)?.status==="superseded"){
        throw new Error("Financial approval was superseded by an observed settlement.");
      }
      const submit=journal.operations.get(id)?.stages.get("submit");
      if(submit?.stage!=="submit"){
        throw new Error("Financial submission is missing.");
      }
      if(submit.payment)checkPaymentFields(submit.payment);
      return submit;
    };
    let reservation:ReservationAuthorization|undefined,completion:FinalizationAuthorization|undefined;
    // Only this invocation can reuse the receipt verified by WriterSession.
    // A recovered operator response alone says nothing about archival.
    let archivedSubmit:string|undefined;
    const feed=wallet.indexerProvider;
    const transport:Parameters<typeof journaledOffchainProvider>[0]={
        submitIndex:{reader:feed,active:walletNetwork.signer.slice(2)},
        watchFinalization:feed instanceof TradeIndexer?(id,check)=>{
          const pending={id,check:()=>{if(this.journal()===journal)check();}};
          feed.finalizing=pending;
          return ()=>{if(feed.finalizing===pending)feed.finalizing=undefined;};
        }:undefined,
        submitTx: async (signedArkTx, checkpointTxs) => {
          const parsed=parseSubmit({signedArkTx,checkpointTxs}),id=parsed.tx.id,saved=submission(id);
          if(saved.payment&&parsed.inputs.some(({input})=>
            input.tapScriptSig?.length||input.tapKeySig||input.finalScriptWitness?.length||input.finalScriptSig?.length))
            throw new Error("Financial trade checkpoint signatures must remain withheld until finalization.");
          const recovery=await recoveryRecord(this.account,`financial:${id}:submit`);
          await this.exclusions.checkSubmission(parsed,wallet.intentRepository,saved);
          const reply=await writer.execute(fence(),id,"submit",{signedArkTx,checkpointTxs},recovery,fence,reservation);
          if(execution?.releaseInputs)archivedSubmit=recovery?.event.id;
          return reply;
        },
        finalizeTx: async (arkTxid,finalCheckpointTxs) => {
          submission(arkTxid);
          const beforeSend=()=>{fence();journal.checkFinalize(arkTxid);};
          beforeSend();
          const recovery=await recoveryRecord(this.account,`financial:${arkTxid}:finalize`);
          await writer.execute(fence(),arkTxid,"finalize",{arkTxid,finalCheckpointTxs},recovery,beforeSend,completion);
        },
      };
    let funded = false;
    return journaledOffchainProvider(
      transport,
      journal,
      async (id,phase,saved) => {
        if(saved.funding) {
          const binding=journal.fundingBinding(id,saved.request,saved.funding);
          const [destination,owner]=await Promise.all([onchainAddress(wallet.identity),session.escrowOwner(binding)]);
          if(saved.funding.destination!==destination) throw new TradeValidationError("Escrow recovery wallet destination differs.");
          if(binding.keys.operator!==walletNetwork.signer.slice(2)||binding.keys[binding.owner]!==owner)
            throw new TradeValidationError("Escrow funding is not bound to this wallet, platform and trade generation.");
          await installFundingContracts(wallet,saved.funding);
        }else{
          if(saved.payment.destination!==await onchainAddress(wallet.identity))throw new TradeValidationError("Payment recovery wallet destination differs.");
          if(journal.verifyPayment(saved.request,saved.payment)!==id)throw new Error("Financial payment differs from the saved operation.");
        }
        if(saved.funding&&!funded){
          const reserve=execution?.funding;
          if(!reserve)throw new Error("Financial trade funding reservation is unavailable.");
          reservation=(await reserve(id,saved))??undefined;
          funded=true;
        }
        if(phase==="finalize"&&saved.funding)completion=(await execution?.finalizing?.(id,saved))??undefined;
        if(phase==="finalize" && saved.payment&&!saved.payment.takeFunding){
          const prepare=execution?.payout;
          if(!prepare)throw new Error("Financial trade recovery acknowledgement is unavailable.");
          completion=await prepare(id,saved.payment.snapshot,archivedSubmit);
        }
        if(phase==="submit") {
          // A durable coordinator reply must remain readable after inputs are
          // spent. Skipping fresh eligibility never skips the disclosure guard
          // on pending proofs or transport, including proven-unsent retries.
          // For a never-started effect the coordinator's guarded SDK submission
          // still validates those exact inputs; it cannot rebuild/select others.
          const record=await recoveryRecord(this.account,`financial:${id}:submit`);
          if(record?.dispatch?.state!=="prepared"){
            submission(id);fence();
            return;
          }
          await requireFreshInputs(wallet,saved.request,this.preparation?.kind==="funding"?this.preparation.selection:undefined,
            execution?.releaseInputs,saved.payment);
        }
        submission(id);fence(); // Recheck after asynchronous eligibility reads.
      },
      async id => {
        const submit=await journal.saved(id,"submit");
        if(submit?.stage!=="submit") throw new Error("Financial submission is missing.");
        submission(id);
        fence();
        const parsed=parseSubmit(submit.request);
        // Pending lookup must sign only inputs owned by this wallet.
        const coins=(submit.funding?.joint?parsed.inputs.slice(makerInputCount(submit.funding)):parsed.inputs).map(input=>({
          txid:input.txid,vout:input.vout,value:Number(input.value),script:input.script,
          createdAt:new Date(),isUnrolled:false,
          tapTree:getArkPsbtFields(input.checkpoint,0,VtxoTaprootTree)[0],
          forfeitTapLeafScript:input.input.tapLeafScript![0],
          proofTapLeafScript:input.input.tapLeafScript![0],status:{confirmed:true},
        }));
        // Match the SDK's bounded pending-proof batches. One owned input
        // can discover the exact transaction. Check the complete saved request
        // before consuming a reply, including inputs in the other chunks.
        const proofLimit=20;
        const tradePayment=submit.payment;
        for(let i=0;i<coins.length;i+=proofLimit){
          const intent=tradePayment
            ?{message:{type:"get-pending-tx" as const,expire_at:0},proof:tradePayment.pendingProof}
            :await wallet.makeGetPendingTxIntentSignature(coins.slice(i,i+proofLimit));
          fence();
          const response=(await this.getPendingTxs(intent)).find(tx=>tx.arkTxid===id);
          fence();
          if(response){
            verifySubmissionResponse(parsed,response,recordedSigners(submit,walletNetwork.signer.slice(2)));
            return response;
          }
          if(tradePayment)break;
        }
        return undefined;
      },
      observeArkFinalization,
      recover?transport:undefined,
      fence,
    );
  }
  override submitTx(tx: string, checkpoints: string[]) {
    return this.submitWithRecovery(tx,checkpoints);
  }
  async submitWithRecovery(tx:string,checkpoints:string[],beforeDisclosure?:(owner:"wallet"|"provider")=>void|Promise<void>) {
    // One Taproot script signature adds up to 132 binary bytes per input.
    if(this.preparation?.kind==="funding" && (checkpoints.length>MAX_ARK_INPUTS ||
      tx.length+176*checkpoints.length>MAX_ARK_PSBT_CHARS ||
      checkpoints.some(cp=>cp.length+176>MAX_ARK_PSBT_CHARS)))
      throw new TradeFundsUnavailable("This contribution needs too many wallet inputs. Renew your Ark funds in Wallet and try again.");
    if(this.sdkSince!==undefined){timings.sdkPreparationMs+=performance.now()-this.sdkSince;this.sdkSince=undefined;}
    this.checkSession();
    // Keep the exact bytes across SDK persistence while rechecking live reservations.
    const request={signedArkTx:tx,checkpointTxs:[...checkpoints]};
    const parsed=parseSubmit(request);
    if(!this.preparation||this.preparation.kind==="payment"){
      // SDK swap attempts invoke submitTx directly with their saved transaction.
      const scope=this.preparation||beforeDisclosure?"payment":"swap";
      const checkInputs=async()=>{
        this.checkSession();
        await this.exclusions.checkSubmission(parsed,this.wallet!.intentRepository,scope);
        this.checkSession();
        if(this.spending?.reservationsKnown?.()===false)throw new FinancialPending("Saved trade reservations are not restored.");
      };
      await checkInputs();
      const payment=this.preparation;
      if(payment?.sale){
        if(!beforeDisclosure||payment.dispatched)throw new TradeValidationError("The sale needs its original wallet transfer.");
        await payment.sale.authorize(request,parsed);
        await checkInputs();
        payment.sale.check();
      }
      if(beforeDisclosure){
        // Do not create a pending marker for an existing conflict. A new
        // claim can arrive while the SDK is persisting that marker.
        await beforeDisclosure("wallet");
        await checkInputs();
        if(payment?.validUntil!==undefined&&Date.now()>=payment.validUntil*1000){
          // SDK expiry cleanup ends before our final input read. This
          // exclusive send started with no pending flag and never left
          // the wallet. Undo only its own marker while we still own it.
          const atomic=this.wallet!.walletRepository.atomicWalletState;
          try{
            if(!atomic)throw new Error("No atomic wallet storage.");
            await atomic.update(state=>{
              this.checkSession();
              if(this.preparation!==payment||payment.dispatched)throw new Error("Payment changed.");
              return {...state,settings:{...state.settings,hasPendingTx:false}};
            });
          }catch{
            throw new FinancialPending("The Ark request expired before sending. Check pending wallet payments before trying again.");
          }
          throw new SendDeadlineExceededError(payment.validUntil);
        }
      }
      if(payment)payment.dispatched=true;
      const started=performance.now();
      try{return await super.submitTx(tx,request.checkpointTxs);}
      finally{timings.sdkMs+=performance.now()-started;this.sdkSince=performance.now();}
    }
    const journal=this.journal();
    if(!journal||!this.wallet||this.preparation.kind!=="funding")
      throw new TradeValidationError("Trade submission needs the current funding approval.");
    const f=this.preparation;
    await this.exclusions.checkSubmission(parsed,this.wallet.intentRepository,"funding");
    this.checkSession();
    const transaction=parsed.tx;
    if(transaction.inputsLength>50){
      const info=await this.wallet.getOperatorInfo({requireLive:true});
      this.checkSession();
      // Wallet funding uses two signatures on the checkpoint's cooperative leaf.
      // Budget lengths conservatively, including compact lengths and sighash bytes.
      let weight=4*transaction.unsignedTx.length+2;
      for(let i=0;i<transaction.inputsLength;i++){
        const leaf=transaction.getInput(i).tapLeafScript?.[0];
        if(!leaf)throw new WalletRefusal("Financial funding input is missing its cooperative leaf.");
        weight+=1+2*66+3+leaf[1].length+3+33+32*leaf[0].merklePath.length;
      }
      if(info.maxTxWeight!==undefined&&BigInt(weight)>info.maxTxWeight)
        throw new TradeFundsUnavailable("This contribution exceeds the Ark provider’s input size limit. Renew your Ark funds in Wallet and try again.");
    }
    const [destination,ownership]=await Promise.all([
      onchainAddress(this.wallet.identity),f.contracts?{contracts:f.contracts}:fundingOwnership(this.wallet,parsed),
    ]);
    const funding:EscrowFunding={destination,...ownership,...f.trade};
    await journal.prepareFunding(request,funding);
    if(this.preparation!==f||this.journal()!==journal) throw new TradeValidationError("Recovery authority changed during preparation.");
    // The writer cannot dispatch until the journal has saved the exact request and inputs.
    await beforeDisclosure?.("provider");
    const result=await this.tradeProvider(transaction.id).submitTx(tx,request.checkpointTxs);
    if(journal.operations.get(transaction.id)?.status==="observed"){
      this.checkSession();
      if(this.preparation===f&&this.journal()===journal)f.observed?.(transaction.id);
    }
    this.sdkSince=performance.now();return result;
  }
  override async finalizeTx(id: string, checkpoints: string[]) {
    if(this.sdkSince!==undefined){timings.sdkPreparationMs+=performance.now()-this.sdkSince;this.sdkSince=undefined;}
    if((!this.preparation||this.preparation.kind==="payment"||this.preparation.kind==="sdk-recovery")) {
      this.checkSession();
      const started=performance.now();
      try{return await super.finalizeTx(id,checkpoints);}
      finally{timings.sdkMs+=performance.now()-started;}
    }
    if(this.preparation.kind!=="funding")throw new TradeValidationError("Trade finalization needs the current funding approval.");
    const preparation=this.preparation;
    await this.tradeProvider(id).finalizeTx(id,checkpoints);
    // The journal has independently observed the exact outputs. The SDK
    // still has local bookkeeping to do before it releases the wallet.
    this.checkSession();
    if(this.preparation===preparation)preparation.observed?.(id);
  }
  // Only the current SDK maintenance operation may open a batch or send effects.
  private batchProvider(){
    if(!this.maintenance?.active())throw new Error("Financial batch settlement is disabled outside an active SDK operation.");
    return this.maintenance.provider;
  }
  override registerIntent: OperatorProvider["registerIntent"] = async intent=>{
    const provider=this.batchProvider(),stream=this.batchStream;
    if(!stream)throw new BatchConnectionUnavailable("Financial batch connection is not ready. Nothing was submitted.");
    await stream.ready;
    stream.signal.throwIfAborted();
    if(this.batchStream!==stream||this.batchProvider()!==provider)throw new Error("Financial batch connection changed before submission. No new intent was registered.");
    return provider.registerIntent(intent);
  };
  override deleteIntent: OperatorProvider["deleteIntent"] = async intent=>this.batchProvider().deleteIntent(intent);
  override confirmRegistration: OperatorProvider["confirmRegistration"] = async id=>this.batchProvider().confirmRegistration(id);
  override submitTreeNonces: OperatorProvider["submitTreeNonces"] = async (...args)=>this.batchProvider().submitTreeNonces(...args);
  override submitTreeSignatures: OperatorProvider["submitTreeSignatures"] = async (...args)=>this.batchProvider().submitTreeSignatures(...args);
  override submitSignedForfeitTxs: OperatorProvider["submitSignedForfeitTxs"] = async (...args)=>this.batchProvider().submitSignedForfeitTxs(...args);
  override getEventStream(signal:AbortSignal,topics:string[]) {
    // The SDK starts next() and registers before awaiting it. Wait for the
    // stream_started event on that same connection before registration.
    const stream=this.batchProvider().getEventStream(signal,topics);
    const openingError=()=>new BatchConnectionUnavailable("Financial batch connection could not open. Nothing was submitted; retry when the provider is available.");
    let timer!:ReturnType<typeof setTimeout>;
    let opened!:()=>void,failed!:()=>void;
    const ready=new Promise<void>((resolve,reject)=>{
      opened=resolve;failed=()=>reject(openingError());
      timer=setTimeout(()=>reject(openingError()),10000);
    });
    void ready.catch(()=>{}); // The SDK can close before it calls registerIntent.
    const owner=this,context=this.batchStream={ready,signal};
    const first=stream.next();
    void first.then(result=>{
      if(result.done||result.value.type!=="stream_started")failed();else opened();
    },failed).finally(()=>clearTimeout(timer));
    return (async function*():AsyncGenerator<SettlementEvent,void>{
      try{
        const initial=await first;
        if(!initial.done)yield initial.value;
        yield* stream;
        throw new Error("Batch stream ended without the SDK completing settlement.");
      }catch{
        throw new FinancialPending("Financial batch connection was interrupted. Saved work is retained; check its exact outcome before another payment.");
      }finally{
        clearTimeout(timer);
        // Closing an old stream must not abort another session/round. Never
        // reconnect a MuSig stream without replay/terminal-evidence support.
        if(owner.batchStream===context){
          owner.batchStream=undefined;
        }
        await stream.return?.();
      }
    })();
  }
  private checkSession() {
    if(!this.wallet||this.spending?.current?.()===false)throw new TradeValidationError("Wallet session changed.");
  }
  async ordinaryPending(){
    this.checkSession();
    // The pinned SDK exposes storage but no public pending-state getter.
    // Read its own durable flag; never maintain or clear a second journal.
    const pending=await sdkPending(this.wallet!.walletRepository);
    this.checkSession();
    return pending;
  }
  async ordinaryObserved(id:string,address:string,amount:string){
    this.checkSession();
    const script=hex(paymentAddress(address,walletNetwork.signer.slice(2),this.wallet!.network.hrp).pkScript);
    const {vtxos,page}=await this.wallet!.indexerProvider.getVtxos({outpoints:[{txid:id,vout:0}]});
    this.checkSession();
    if(page&&page.current<page.total||vtxos.length>1)throw new Error("Payment observation returned an unexpected output set.");
    if(!vtxos.length)return false;
    const output=vtxos[0];
    if(output.txid!==id||output.vout!==0||output.script!==script||!Number.isSafeInteger(output.value)||BigInt(output.value)!==BigInt(amount))
      throw new Error("Payment observation differs from the approved recipient and amount.");
    return true;
  }
  async recoverOrdinary(){
    if(this.preparation||this.maintenance?.active()||this.wallet?.isTransactionBusy())throw new Error("Wallet signing is active.");
    this.preparation={kind:"sdk-recovery"};
    try{
      this.checkSession();
      const manager=await this.wallet!.getContractManager();
      // A lost submit reply can leave settled inputs outside the SDK's default
      // pending scan. Only this explicit check supplies annotated ordinary inputs.
      const snapshots=await manager.getContractsWithVtxos({type:ownedContractTypes},100,{requireSynced:true,unspentOnly:false,maxSyncAgeMs:0});
      const coins=await this.exclusions.ordinaryCoins(snapshots.filter(row=>isOwnedContract(row.contract)).flatMap(row=>row.vtxos),this.wallet!.intentRepository);
      this.checkSession();
      const annotated=coins.length?await manager.annotateVtxos(coins):[];
      this.checkSession();
      // The SDK treats [] as a request for an unrestricted scan. Preserve
      // the pending flag when no authorized ordinary input can be queried.
      if(!annotated.length)return {pending:[],finalized:[]};
      return await this.wallet!.finalizePendingTxs(annotated);
    }finally{this.finishPreparation();}
  }
  override async getPendingTxs(intent:Parameters<OperatorProvider["getPendingTxs"]>[0]){
    const response=await super.getPendingTxs(intent);
    if(this.preparation?.kind!=="sdk-recovery")return response;
    this.checkSession();
    const pending=await this.exclusions.ordinaryPending(response,this.wallet!.intentRepository);
    this.checkSession();
    // finalizePendingTxs clears its flag for an empty response in the pinned SDK.
    // Absence cannot prove an interrupted submit was rejected. Throw before
    // that SDK write, retaining its own durable pending marker across reload.
    // A funding bundle that was rejected before transport recovers by resuming
    // its exact saved operation, which does not pass through this gate.
    if(!pending.length)throw new ProviderConfirmationRequired("The provider has not reported a pending payment or an authoritative rejection. No replacement was sent.");
    return pending;
  }
  private finishPreparation() {
    this.preparation=undefined;
    this.sdkSince=undefined;
  }
  async send(address:string,amount:string,validUntil?:number) {
    return this.withPayment(async(wallet,_journal,preparation)=>{
      paymentAddress(address,walletNetwork.signer.slice(2),wallet.network.hrp);
      const sats=paymentAmount(amount);
      if(validUntil!==undefined)preparation.validUntil=validUntil;
      this.sdkSince=performance.now();
      // The LNURL callback and SDK both use an exclusive UNIX-seconds deadline.
      try{return await wallet.send({recipients:[{address,amount:sats}],maxChangeFee:0,...validUntil!==undefined&&{validUntil}});}
      catch(error){
        if(error instanceof SendDeadlineExceededError)
          throw new WalletRefusal("This Ark payment request expired. Review the address again.");
        throw error;
      }
    });
  }
  async prepareSale(record:SubmitRecord,authorize:(signedArkTx:string,shared?:SharedSale)=>Promise<void>,sold?:ReadonlyMap<string,unknown>){
    return this.withPayment(async(wallet,journal,preparation)=>{
      const funding=record.funding;
      if(!funding?.offlinePairing||!funding.deferSale&&!sold?.size||funding.snapshot.maker_role!=="seller")
        throw new TradeValidationError("This deposit does not authorize a later sale transfer.");
      const {snapshot,member}=funding,{tx}=validateFunding(record.request,funding);
      const original=journal.operations.get(tx.id);
      if(original?.status!=="observed"||original.submitDigest!==recoveryDigest(record))
        throw new TradeValidationError("The original sale deposit has not been verified.");
      const amount=Number(spendableSaleSats(funding.offlinePairing.limitSats));
      const selection=await saleInputs(wallet,snapshot,amount,journal,sold);
      if(!selection)return;
      const check=()=>{
        this.checkSession();
        if(this.preparation!==preparation||this.journal()!==journal||Date.now()>=selection.until||
           !this.spending?.tradeWriter?.(snapshot).dispatchFence())
          throw new FinancialPending("Refresh the offer before preparing the sale.");
      };
      check();
      if(selection.shared){
        const id=financialPSBT(selection.shared.signedArkTx).id;
        if(sold?.has(id+":"+selection.shared.vout))return;
        await authorize(selection.shared.signedArkTx,selection.shared);
        return id;
      }
      const coin=await installSaleCoin(wallet,snapshot,member);
      check();
      preparation.sale={check,authorize:async(request,parsed)=>{
        await requireFreshInputs(wallet,request,selection);
        await checkSaleTransfer(wallet,parsed,coin.pkScript,amount);
        check();
        // Register this one exact transfer before the SDK marks it pending.
        // A lost registration reply must never authorize a substitute.
        await authorize(request.signedArkTx);
      }};
      this.sdkSince=performance.now();
      return wallet.send({recipients:[{address:coin.address,amount,tapTree:coin.tapTree}],
        selectedVtxos:selection.coins,maxChangeFee:0,validUntil:Math.floor(selection.until/1000)});
    });
  }
  private async withPayment<T>(send:(wallet:Wallet,journal:FinancialJournal,preparation:PaymentPreparation)=>Promise<T>){
    if(this.spending?.reservationsKnown?.()===false)
      throw new FinancialPending("Saved trade reservations have not been restored. Your funds are visible; restore those records before sending.");
    const journal=this.journal();
    if(!this.wallet || !journal)
      throw new Error("Connect your wallet before sending.");
    if(this.preparation) throw new Error("A wallet payment is already being prepared.");
    // The SDK can continue after a failed selection read. Fail before signing
    // or setting its pending flag, then recheck the chosen inputs at dispatch.
    const preparation:PaymentPreparation=this.preparation={kind:"payment",dispatched:false};
    try {
      const intents=this.wallet.intentRepository;
      if(!intents)throw new Error("The SDK intent repository is unavailable. No payment was started.");
      await intents.getLockedVtxoOutpoints();
      this.checkSession();
      if(this.wallet.isTransactionBusy())throw new FinancialPending("A wallet operation is finishing. No new payment has started; retry once it completes.");
      if(await this.ordinaryPending())throw new FinancialPending("A wallet payment still needs provider confirmation. Check pending payments before starting a replacement.");
      return await send(this.wallet,journal,preparation);
    }catch(error){
      if(preparation.dispatched)throw new FinancialPending("Submission outcome is not confirmed. Check pending wallet payments before starting a replacement.");
      if(error instanceof Error&&error.message==="Insufficient funds")
        throw new PaymentAmountError("The amount exceeds your available, unreserved Ark funds.");
      if(error instanceof Error&&/^Cannot form minimum change amount of \d+ sats$/.test(error.message))
        throw new PaymentAmountError("This amount cannot be sent with zero fees using the available funds. Try a different amount.");
      throw error;
    }finally { this.finishPreparation(); }
  }
  private async selectTradeCoins<T>(wallet:Wallet,member:TradeMember,snapshot:Trade,action:"publish"|"take"|"lock",amount:number,execution:ContributionExecution<T>,reserve?:ReturnType<typeof salePublication>){
      if(await this.ordinaryPending())throw new WalletPaymentPending("Open your wallet to check the earlier payment before locking more funds.");
      const walletUnavailable=()=>new PublishRefusal({kind:"wallet"},"Couldn’t check your deposit. Try again.");
      const readFunding=()=>measured(this.account,member.id,"SDK funding input eligibility",()=>wallet.getSpendableVtxos({genericallySpendableOnly:true,requireSynced:true,maxSyncAgeMs:0,withRecoverable:false}).then(coins=>coins.filter(coin=>!coin.assets?.length))).catch(()=>{
        this.checkSession();
        if(action==="publish")throw walletUnavailable();
        throw new WalletRefusal("Arket couldn’t refresh available Bitcoin from the wallet provider. Check the wallet connection and try again.");
      });
      // Only the read-only wallet refresh can overlap admission. Keep this
      // preparation exclusive until all work settles, even on a refusal.
      const read=async(batch?:SaleObservation)=>{
        // A manual top-up can check the reserved output and ordinary coins
        // together. Neither read may extend the other one's freshness window.
        let observed:number|undefined;
        const [reserved,available]=await Promise.allSettled([
          reserve&&readReservedSale(wallet,reserve,batch).then(held=>{if(held)observed??=Date.now();return held;}),
          execution.automaticSale?[]:readFunding().then(inputs=>{observed??=Date.now();return inputs;}),
        ]);
        if(reserved.status==="rejected")throw reserved.reason;
        const held=reserved.value;
        if(execution.automaticSale&&(!held||held.value<amount))
          throw new TradeFundsUnavailable("The sale reserve can’t cover this match. Review funding.");
        if(available.status==="rejected")throw available.reason;
        const inputs=available.value;
        const coins=held?[held,...inputs.filter(c=>c.txid!==held.txid||c.vout!==held.vout)]:inputs;
        return {held,coins,until:(observed??Date.now())+30_000};
      };
      const batch=reserve&&observeSale(wallet,snapshot,reserve);
      const [admission,operator,balance]=await Promise.allSettled([
        execution.authorize(batch),wallet.getOperatorInfo(),read(batch),
      ]);
      this.checkSession();
      if(admission.status==="rejected")throw admission.reason;
      if(operator.status==="rejected")throw walletUnavailable();
      if(balance.status==="rejected")throw balance.reason;
      const info=operator.value;
      // A slow grant cannot give an old snapshot a new eligibility window.
      let selection=Date.now()>balance.value.until?await read():balance.value;
      const dust=Number(info.dust??330n);
      const minimumChange=Math.max(action==="lock"?330:0,Number(info.vtxoMinAmount));
      const max=Number(info.vtxoMaxAmount),deposit=Number(snapshot.maker_bond_sats);
      const terms=details(snapshot);
      const sale=action==="publish"&&snapshot.maker_role==="seller"&&terms.offlinePairing;
      const required=sale?deposit:amount;
      if(max>=0&&(action==="lock"?amount+deposit:required)>max)
        throw new TradeFundsUnavailable("The escrow amount exceeds the provider’s maximum output.");
      const assess=contributionCoverage(terms,snapshot.trade_window??0,action,required,walletNetwork.offerPolicy);
      // Only the deposit is mandatory. The second output has its own provider
      // limit and must never force a renewal or expand a deposit-only review.
      const withSale=sale&&amount>deposit&&(max<0||amount-deposit<=max)
        ?contributionCoverage(terms,snapshot.trade_window??0,action,amount,undefined):undefined;
      const fresh=(coins:typeof selection.coins,check:typeof assess)=>{
        try{
          const choice=check(coins,Date.now(),false,minimumChange,dust);
          if("coins" in choice)return choice.coins;
        }catch(error){if(!(error instanceof TradeFundsUnavailable))throw error;}
      };
      const selected=(coins:typeof selection.coins,sharedSale?:SharedSale,deferSale=false)=>
        ({...selection,coins,admission:admission.value,sharedSale,deferSale});
      // A held coin must never be sent to maintenance for automatic renewal.
      let allowRenewal=!!this.maintenance&&!selection.held&&!execution.automaticSale;
      const checkSelection=()=>{
        this.checkSession();
        if(action!=="take"&&!this.spending?.tradeWriter?.(snapshot).dispatchFence())
          throw new FinancialPending("The active trade device has changed.");
        if(Date.now()>selection.until)throw new WalletRefusal("The funding check expired. Review the trade again.");
      };
      for(;;){
        checkSelection();
        let funds=selection.coins,sharedSale:SharedSale|undefined;
        if((action==="lock"&&!execution.automaticSale||action==="take"&&terms.offlinePairing?.joint)&&funds.some(c=>c.operatorKeyTweaks?.length)){
          // Preserve other listings when ordinary inputs suffice. Manual
          // funding may still use the sale coins if it actually needs them.
          const ordinary=fresh(funds.filter(c=>!c.operatorKeyTweaks?.length),assess);
          if(ordinary)return selected(ordinary);
        }else if(sale){
          const sources=funds.some(c=>c.operatorKeyTweaks?.length)?await saleSources(wallet,funds):undefined;
          if(sources){
            checkSelection();
            funds=sources.ordinary;
          }
          const independent=withSale&&fresh(funds,withSale);
          if(independent)return selected(independent);
          if(sources&&funds.length!==selection.coins.length){
            const size=Number(spendableSaleSats(sale.limitSats));
            const journal=this.journal();
            if(journal)sharedSale=await sources.share(snapshot,journal,size,contributionCoverage(terms,snapshot.trade_window??0,"publish",size,undefined));
            checkSelection();
          }
        }
        const decision=assess(funds,Date.now(),allowRenewal,minimumChange,dust);
        if("coins" in decision)return selected(decision.coins,sharedSale,!!sale&&!sharedSale);
        allowRenewal=false;
        const scope=[member.id,terms.generation,action,snapshot.revision].join(":");
        try{
          await this.maintenance!.prepareTradeFunds(decision.points,decision.threshold,scope,execution.renewing);
        }catch(error){
          if(error instanceof RenewalPaused&&error.reason==="provider"){
            if(action==="publish")throw walletUnavailable();
            throw new WalletRefusal("Arket couldn’t check whether these funds can be renewed. Try again.");
          }
          if(action==="publish"&&error instanceof BatchConnectionUnavailable)throw walletUnavailable();
          if(!(error instanceof RenewalPaused) || error.reason!=="fee"){
            // The maintenance owner reports uncertain submissions as FinancialPending.
            // Keep those records actionable and give other provider failures a safe message.
            if(!(error instanceof TradeValidationError)&&walletErrorMessage(error))throw error;
            const message=error instanceof TradeValidationError?error.message:
              "Your wallet couldn’t renew the funds for this deposit. Check your wallet connection and try again.";
            if(action==="publish")throw new PublishRefusal({kind:"wallet"},message);
            throw new WalletRefusal(message);
          }
          if(action!=="publish")
            throw new TradeFundsUnavailable("Your wallet couldn’t confirm a free renewal for this trade. No fee was approved.");
          // A shorter listing can still use the original inputs. Recheck its
          // exact limit below before asking the maker to review new terms.
        }
        this.checkSession();
        selection=await read();
      }
  }

  async pairSale(member:TradeMember,plan:ReturnType<typeof settlementPlan>,maker:Identity,execution:ContributionExecution<VirtualCoin[]>) {
    const wallet=this.wallet,journal=this.journal(),trade=plan.trade;
    if(!wallet||!journal||!this.spending?.tradeWriter||this.preparation||wallet.isTransactionBusy()||
      this.spending.reservationsKnown?.()===false||trade.maker!==member.actor)
      throw new FinancialPending("Wait for the wallet to finish checking your trade funds.");
    this.preparation={kind:"loading"};
    try{
      const bond=plan.locks[0];
      if(plan.outcome!=="pairing"||bond?.role!=="maker_bond")throw new TradeValidationError("The sale needs the original maker deposit.");
      const reserve=()=>salePublication(plan,member,journal.operations.get(bond.txid));
      const {coins,held,admission}=await this.selectTradeCoins(wallet,member,trade,"lock",Number(trade.principal_sats),execution,reserve());
      const deposit=admission.find(c=>c.txid===bond.txid&&c.vout===bond.vout);
      if(!deposit)throw new TradeValidationError("The seller’s deposit is missing from the escrow observation.");
      if(held&&!reserve())throw new TradeFundsUnavailable("The sale reserve is no longer active. Review funding.");
      if(execution.automaticSale&&(coins.length!==1||coins[0]!==held))
        throw new TradeValidationError("The selected inputs differ from the approved sale reserve.");
      const now={timestamp:new Date()},approved=[deposit,...coins];
      if(deposit.script!==bond.script||deposit.value!==bond.value||approved.some(coin=>coin.assets?.length||!canSpendOffchain(coin,now)))
        throw new TradeValidationError("The seller’s deposit or sale inputs are no longer eligible.");
      this.checkSession();
      if(!this.spending.tradeWriter(trade).dispatchFence())throw new FinancialPending("The active trade device has changed.");
      const payout=await signSellerPairing(wallet,plan,maker,coins);
      const parsed=verifyMixedPayment(plan,payout,member,false);
      if(parsed.inputs.length!==approved.length||parsed.inputs.some((input,index)=>{
        const coin=approved[index];
        return input.txid!==coin.txid||input.vout!==coin.vout||input.script!==coin.script||input.value!==BigInt(coin.value);
      }))throw new TradeValidationError("The signed inputs differ from the approved sale.");
      await this.exclusions.checkSubmission(parsed,wallet.intentRepository,{publication:held?.txid});
      if(!plan.details.fundingDeadline||Date.now()>=plan.details.fundingDeadline*1000)throw new WalletRefusal("The funding window has ended.");
      this.checkSession();
      if(!this.spending.tradeWriter(trade).dispatchFence())throw new FinancialPending("The active trade device has changed.");
      return {payout,operation:parsed.tx.id};
    }finally{this.finishPreparation();}
  }
  async fundTrade(member:TradeMember,snapshot:Trade,admit:()=>Promise<FundingApproval["standing"]>,execution:ContributionExecution<void|VirtualCoin[]>&{autoPairLimitSats?:string;deferSale?:boolean}) {
    const wallet=this.wallet,action=snapshot.state==="draft"?"publish":"take";
    if(!wallet||!this.spending?.tradeWriter||this.preparation||
      this.spending.reservationsKnown?.()===false||
      (action==="take"&&(snapshot.state!=="listed"||!details(snapshot).directFunding||snapshot.taker!==member.actor)))
      throw new Error("Writer coordination: this trade needs current device authority.");
    if(wallet.isTransactionBusy())throw new FinancialPending("A wallet operation is finishing. No new payment has started; retry once it completes.");
    this.preparation={kind:"loading"};
    try{
      if(action==="publish"&&details(snapshot).offlinePairing)throw new TradeValidationError("Resume the original deposit for this offer.");
      if(execution.deferSale&&(!execution.autoPairLimitSats||snapshot.maker_role!=="seller"))
        throw new TradeValidationError("Only an automatic sale can prepare its funding later.");
      const offlinePairing=execution.autoPairLimitSats?
        {limitSats:execution.autoPairLimitSats,...((snapshot.maker_role==="buyer"||details(snapshot).directFunding.readyOnJoint)&&{joint:true})}:undefined;
      if(offlinePairing){
        const terms=details(snapshot);
        if(action!=="publish")throw new TradeValidationError("Only a new offer can enable automatic funding.");
        snapshot={...snapshot,details:JSON.stringify({...terms,offlinePairing})};
      }
      const terms=details(snapshot),target=fundingTarget(snapshot,member.actor,terms);
      const publication=action==="publish"?publicationAmounts(snapshot,terms,execution.deferSale?undefined:terms.offlinePairing?.limitSats):undefined;
      // The fresh wallet read can run through standing admission as well as
      // the grant. Keep the grant behind a valid proof and a live session.
      const selection=await this.selectTradeCoins(wallet,member,snapshot,action,publication?Number(publication.required):target.value,{
        ...execution,authorize:async()=>{
          const proof=await admit();
          this.checkSession();
          if(!validStandingEnvelope(proof))throw new TradeValidationError("The marketplace reputation proof is invalid.");
          const observed=await execution.authorize();
          return {proof,observed};
        },
      });
      if(action==="publish"&&!this.spending.tradeWriter(snapshot).dispatchFence())
        throw new FinancialPending("The active trade device has changed.");
      // Renewal and wallet sync can outlast the review. Only a new take gets a
      // deadline; saved funding and its exact return must still reconcile.
      const rate=terms.acceptedRate;
      if(action==="take"&&!takeRateUsable(rate))throw new WalletRefusal("The price needs updating. Review the current rate before locking funds.");
      const validUntil=action==="take"&&rate?takeRateDeadline(rate):undefined;
      const needsRetryTag=[...this.journal()?.operations.values()??[]].some(operation=>{
        const stage=operation.stages.get("submit");
        return operation.status==="refused"&&stage?.stage==="submit"&&stage.funding?.snapshot.state===snapshot.state&&stage.funding.member.id===member.id&&stage.funding.member.generation===member.generation;
      });
      const retryTag=needsRetryTag?crypto.randomUUID():undefined;
      // Wallet.send enters the provider once for submit and again for finalize.
      // Only this invocation can reuse the authorization for its exact submit.
      const reserve=execution.funding;
      let authorized:string|undefined,reservationRequested=false;
      const funding:TradeExecution["funding"]=reserve&& (async(id,saved)=>{
        if(authorized===id)return;
        reservationRequested=true;
        // The future escrow inherits the earliest expiry of all inputs.
        // Reuse this exact selection when signing the joint renewal queue.
        const reservation=await reserve(id,saved,trade.joint?preparation.selection.coins:undefined);
        authorized=id;
        return reservation;
      });
      const trade:FundingApproval={member,snapshot:checkpointTrade(snapshot),standing:selection.admission.proof,...(retryTag?{retryTag}:{}),
        ...(selection.sharedSale?{sharedSale:selection.sharedSale}:selection.deferSale?{deferSale:true as const}:{}),
        ...(offlinePairing&&{offlinePairing})};
      const preparation:FundingPreparation={kind:"funding",trade,selection,execution:{funding,finalizing:execution.finalizing},
        observed:id=>{if(id===authorized)execution.observed?.(id);}};
      this.preparation=preparation;
      this.sdkSince=performance.now();
      const retry=fundingRetryPacket(trade);
      const recipients:[Recipient,...Recipient[]]=[{...fundingRecipient(target),...(retry?{extensions:[retry]}:{})}];
      if(publication?.spendable&&!selection.sharedSale&&!selection.deferSale){
        const coin=await installSaleCoin(wallet,snapshot,member);
        this.checkSession();
        recipients.push({address:coin.address,amount:Number(publication.spendable),tapTree:coin.tapTree});
      }else if(publication?.reserved)recipients.push({address:member.address,amount:Number(publication.reserved),tapTree:DefaultContractHandler.createScript(member.params).encode()});
      // The SDK exposes this only as a wallet-wide setting. Scope it to
      // journaled deposit funding without changing any concurrent wallet use.
      const fundingWallet=new Proxy(wallet,{get:(target,key,receiver)=>
        key==="oneShotSubmit"?true:Reflect.get(target,key,receiver)});
      return await measured(this.account,member.id,"SDK funding send (includes journal)",async()=>{
        const {observed}=selection.admission;
        if(action==="take"&&terms.offlinePairing?.joint&&!retry&&observed?.length===(snapshot.maker_role==="seller"?2:1)){
          const result=await wallet.withTransactionLock(async()=>{
            const coins=selection.coins;
            const scripts=new Set(coins.map(coin=>coin.script));
            if(coins.reduce((sum,c)=>sum+c.value,0)>target.value)scripts.add(hex(ArkAddress.decode(member.address).pkScript));
            const contracts=await fundingContracts(wallet,scripts);
            this.checkSession();
            // The joint path bypasses Wallet.send's in-flight exclusion.
            // Hold just our own coins until the durable journal takes over.
            const hold=wallet.reserveVtxos(coins);
            try{
              const signed=await signJointFunding(wallet,trade,target,terms,coins,contracts);
              if(!signed)return;
              this.checkSession();
              const current=()=>{
                if(validUntil&&Date.now()>=validUntil*1000)throw new SendDeadlineExceededError(validUntil);
              };
              current();
              // One writer, one journal record, one set of signed bytes. After
              // this point even a lost response can only resume that operation.
              preparation.contracts=contracts;
              preparation.selection={until:selection.until,coins:[...observed,...coins]};
              trade.joint=signed.joint;
              const reply=await this.submitWithRecovery(signed.request.signedArkTx,signed.request.checkpointTxs,current);
              return reply.arkTxid;
            }finally{await hold.release();}
          });
          if(result)return result;
        }
        return fundingWallet.send({recipients,selectedVtxos:selection.coins,maxChangeFee:0,validUntil});
      }).catch(error=>{
        // A local check can fail after the reservation request left this wallet.
        // Explain the check without treating an uncertain effect as a refusal.
        if(error instanceof TradeValidationError){
          if(reservationRequested)
            throw new FinancialPending(`${error.message} Check the saved contribution before continuing.`,{cause:error});
          throw new WalletRefusal(error.message,{cause:error});
        }
        if(walletErrorMessage(error)||error instanceof FundingAdmissionRefused)throw error;
        if(reservationRequested)throw new FinancialPending("Arket saved your contribution but couldn’t confirm its status. Check progress before continuing.");
        if(error instanceof Error&&error.name==="VtxoReservedError")throw new TradeFundsUnavailable("The selected funds are already reserved.");
        if(validUntil&&Date.now()>=validUntil*1000)throw new WalletRefusal("The price needs updating. Review the current rate before locking funds.");
        if(error instanceof Error&&error.message.startsWith("Cannot sign input for "))
          throw new WalletRefusal("Arket couldn’t sign with the selected wallet inputs. Their signing details are missing. Your trade approval is saved.");
        throw new WalletRefusal("Arket couldn’t prepare the signed contribution in this wallet. The trade service hasn’t reserved it.");
      });
    }finally{this.finishPreparation();}
  }
  private async savePayment(member:TradeMember,plan:ReturnType<typeof settlementPlan>,payout:Payout,takeFunding?:string) {
    const journal=this.journal(),wallet=this.wallet;
    if(!journal||!wallet)throw new TradeValidationError("Reconnect the wallet before recording the trade.");
    const current=()=>{
      this.checkSession();
      if(this.wallet!==wallet||this.journal()!==journal)throw new TradeValidationError("Wallet session changed.");
    };
    current();
    const destination=await onchainAddress(wallet.identity);
    const request=withholdCheckpoints(payout);
    await journal.preparePayment(request,{destination,member,snapshot:checkpointTrade(plan),pendingProof:payout.pendingProof,checkpointTxs:payout.checkpointTxs,...(takeFunding?{takeFunding}:{})},
      current,plan.outcome==="pairing"?"observation":undefined);
  }
  // A co-signed pairing may already be in flight. Preserve the exact recovery
  // evidence without claiming it was unsent or acquiring dispatch authority.
  async recordPairing(member:TradeMember,plan:ReturnType<typeof settlementPlan>,payout:Payout) {
    if(plan.outcome!=="pairing"||plan.trade.maker!==member.actor)
      throw new TradeValidationError("The pairing does not belong to this maker.");
    await this.savePayment(member,plan,payout);
  }
  async tradePayout(member:TradeMember,snapshot:TradeInput,payout:Payout,takeFunding?:string,execution?:TradeExecution) {
    const plan=settlementPlan(snapshot);
    const id=financialPSBT(payout.signedArkTx).id;
    if(plan.outcome==="pairing"||!this.spending?.tradeWriter?.(plan.trade).dispatchFence(id))throw new TradeValidationError("This trade needs current device authority.");
    await this.savePayment(member,plan,payout,takeFunding);
    return this.resume(id,execution);
  }
  async resume(id:string,execution?:TradeExecution) {
    if(this.preparation)throw new Error("Financial preparation is still running. Continue the exact saved operation after it finishes.");
    const wallet=this.wallet;
    const journal=this.journal();
    if(!wallet||!journal)throw new TradeValidationError("Reconnect the wallet before resuming the trade.");
    if(journal.operations.get(id)?.status==="superseded")throw new Error("Financial approval was superseded by an observed settlement.");
    const phase=await journal.phase(id,"submit"),saved=phase.value;
    if(saved?.stage!=="submit")throw new TradeValidationError("Recover the exact submission before resuming.");
    if(saved.payment)checkPaymentFields(saved.payment);
    if(saved.payment&&details(saved.payment.snapshot).outcome==="pairing")
      throw new FinancialPending("The coordinator is securing this trade. Waiting for the confirmed escrow.");
    if(saved.funding){
      journal.fundingBinding(id,saved.request,saved.funding);
      await installFundingContracts(wallet,saved.funding);
    }
    if(saved.payment&&!saved.payment.takeFunding&&details(saved.payment.snapshot).outcome!=="withdrawal"&&roleOf(saved.payment.snapshot,saved.payment.member.actor)===payoutPeer(saved.payment.snapshot)){
      // Buyer authorization is the same exact incoming operation, never a
      // second dispatcher. Its normal observer finishes after seller release.
      await journal.observe(id,observeArkFinalization);return;
    }
    this.checkSession();
    if(this.wallet!==wallet||this.journal()!==journal)throw new TradeValidationError("Wallet session changed.");
    await resumeFinancial(phase,this.tradeProvider(id,saved,execution),walletNetwork.signer.slice(2),async (tx,descriptor)=>{
      const signer=await wallet.signerForDescriptor(descriptor);
      return signer.sign(tx,[0]);
    });
  }

}
const bitcoinUnavailable = async (): Promise<never> => {
  throw new Error("Bitcoin reads are outside this Ark-only wallet session.");
};
export const arkOnly: OnchainProvider = {
  getCoins: bitcoinUnavailable,
  getFeeRate: bitcoinUnavailable,
  broadcastTransaction: bitcoinUnavailable,
  getTxOutspends: bitcoinUnavailable,
  getTransactions: bitcoinUnavailable,
  getRawTransaction: bitcoinUnavailable,
  getTxStatus: bitcoinUnavailable,
  getChainTip: bitcoinUnavailable,
  watchAddresses: bitcoinUnavailable,
};
const onchainAddresses = new WeakMap<Identity, Promise<string>>();
export function onchainAddress(identity: Identity): Promise<string> {
  let pending = onchainAddresses.get(identity);
  if (!pending) {
    pending = OnchainWallet.create(identity, CHAIN.sdk, arkOnly).then(
      (wallet) => wallet.address,
    );
    onchainAddresses.set(identity, pending);
  }
  return pending;
}
export const sdkContracts=(actor:string)=>new IndexedDBContractRepository(`arket.v1.sdk.${DEPLOYMENT}:${actor}.contracts`);
export const sdkWalletRepository=(actor:string)=>new IndexedDBWalletRepository(`arket.v1.sdk.${DEPLOYMENT}:${actor}.wallet`);
export const sdkIntents=(actor:string)=>new IndexedDBBatchRegistrationRepository(`arket.v1.sdk.${DEPLOYMENT}:${actor}.batches`);
// The SDK's ordinary pending flag does not retain exact unknown input locators.
// Until its recovery resolves that flag, another protocol cannot safely assume
// those inputs are free. This local read also works during independent exits.
export async function sdkPending(repository:Pick<Wallet["walletRepository"],"getWalletState">){
  return (await repository.getWalletState())?.settings?.hasPendingTx===true;
}
// Offline deposits land in the renewal contract with these same parameters.
// Seed recovery derives both contracts without registering either watch.
const executorPolicy = {renewalWindow: 30 * 60, maxFee: executorMaxFeeSats} as const;

// Only an explicit request for an offline QR may revive a forgotten watch.
// Bind the reply to this registration even if the displayed HD key has rotated.
async function confirmBoarding(provider: RestExecutorProvider, watch: ExecutorWatchRegistration, signal: AbortSignal) {
  const {address, templateId, variables} = watch;
  let live = watch.delegation;
  if (!live) {
    const options = {signal: AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)])};
    try {
      live = (await provider.getDelegation(address, options)).delegation;
    } catch (error) {
      if (!(error instanceof ExecutorRequestError && error.status === 404)) throw error;
    }
    // Repeat only the original terms. The provider rechecks both permissions.
    if (!live || live.status === "expired" && matches(live))
      live = await provider.registerDelegation(templateId, variables, options);
  }
  return live.status === "active" && (!live.expiresAt || live.expiresAt > Date.now()/1000) && matches(live);

  function matches(reply: ExecutorDelegation) {
    const [input] = reply.inputs;
    return reply.templateId === templateId &&
      reply.inputs.length === 1 && input.onchain && input.address.toLowerCase() === address &&
      input.script.toLowerCase() === withdrawalScript(address) &&
      Object.keys(reply.variables).length === Object.keys(variables).length &&
      Object.entries(variables).every(([key, value]) => reply.variables[key]?.toLowerCase() === value);
  }
}

// Seed restore needs the same contract parameters as the issuing wallet.
// These local watches let the SDK scan rotated keys without registering any delegation.
export async function restoreExecutorFunds(wallet: Wallet, executor: Pick<RestExecutorProvider, "getInfo">, current: () => boolean, lifetime?: AbortSignal) {
  const guard = () => { if (lifetime?.aborted || !current()) throw new Error("Wallet session changed during discovery."); };
  guard();
  // Bound the executor queue and response together. A timeout still allows ordinary HD restore.
  const deadline = AbortSignal.timeout(READ_TIMEOUT_MS);
  const signal = lifetime ? AbortSignal.any([lifetime, deadline]) : deadline;
  try {
    const [operator, service] = await Promise.all([wallet.getOperatorInfo(), executor.getInfo({signal})]);
    if (service.network !== operator.network || service.operatorPubkey !== operator.signerPubkey ||
        (service.emulatorPubkey !== undefined && service.emulatorPubkey !== defaultEmulatorPubkey(wallet.network)))
      throw new Error("Financial executor information differs from the wallet network.");
    // The base watch lets SDK restore scan both the current operator template
    // and its pinned historical emulator templates. An emulator-only watch misses current funds.
    const keys = {operatorPubkey: operator.signerPubkey, batchCosignerPubkey: service.batchCosignerPubkey};
    const sequence = (value: bigint) => timelockToSequence({type: value < 512n ? "blocks" : "seconds", value});
    guard();
    await watchExecutorContracts(wallet, keys, {...executorPolicy, exitDelay: sequence(operator.unilateralExitDelay),
      boardingExitDelay: sequence(operator.boardingExitDelay)});
  } finally {
    // A failed executor lookup still leaves ordinary funds discoverable.
    guard();
    await wallet.restore();
  }
  guard();
}

export async function connectArk(
  identity: Identity,
  actor: string,
  journal: () => FinancialJournal | undefined,
  spending?: SpendingSession,
) {
  const started=performance.now();
  await configureWalletNetwork();
  const swaps=new IndexedDbAssetSwapRepository(`arket-swaps:${DEPLOYMENT}:${actor}`);
  const transport=new PinnedArkProvider(walletNetwork,journal,actor,spending,swaps);
  const provider = Object.assign(new CachingOperatorProvider(transport,30_000),{
    submitWithRecovery:transport.submitWithRecovery.bind(transport),
  });
  const walletRepository = sdkWalletRepository(actor);
  const contractRepository=sdkContracts(actor);
  const storedIntents=sdkIntents(actor);
  const intentRepository=transport.exclusions.share(durableSdkIntents(storedIntents,spending?.intentChanged));
  const lifetime = new AbortController();
  async function close() {
    lifetime.abort();
    try {
      await transport.maintenance?.close();
    } finally {
      try {
        await transport.wallet?.dispose();
      } finally {
        provider.dispose();
        await Promise.all([
          swaps[Symbol.asyncDispose](),
          walletRepository[Symbol.asyncDispose](),
          contractRepository[Symbol.asyncDispose](),
          intentRepository[Symbol.asyncDispose](),
        ]);
      }
    }
  }
  try {
    // Reads are exposed only for explicit discovery/receiving. Routine
    // balance and send use Ark-only public methods; mutations remain guarded.
    const explorer = new EsploraProvider(walletNetwork.bitcoinURL);
    const indexerProvider = new TradeIndexer(walletNetwork.url);
    const executorURL = walletNetwork.executorURL;
    const executorProvider = executorURL ? new RestExecutorProvider(executorURL) : undefined;
    if (executorProvider) {
      const register = executorProvider.registerDelegation.bind(executorProvider);
      executorProvider.registerDelegation = (...args) => {
        // The SDK also extends watches when an HD key rotates.
        if (spending?.delegating?.() !== true || ("boarding_exit_delay" in args[1] && !spending.receiving?.()))
          throw new Error("Address registration is paused.");
        return register(...args);
      };
    }
    const wallet = await Wallet.create({
      identity,
      executorProvider,
      walletMode: "hd",
      settlementConfig: false,
      oneShotSubmit: false,
      manualOnchainSync: true,
      operatorProvider: provider,
      indexerProvider,
      onchainProvider: { ...arkOnly,
        getCoins: explorer.getCoins.bind(explorer),
        getTransactions: explorer.getTransactions.bind(explorer),
        forDiscovery(this: OnchainProvider) { return indexerProvider.scriptReadGate?.explorer(this) ?? this; },
        getRawTransaction: explorer.getRawTransaction.bind(explorer),
        getTxStatus: explorer.getTxStatus.bind(explorer),
        getMedianTimePast: explorer.getMedianTimePast.bind(explorer),
      },
      storage: { walletRepository, contractRepository, intentRepository },
    });
    diagnosticStage("sdk.wallet",started);
    transport.wallet=wallet;
    const maintenanceProvider=new RestOperatorProvider(walletNetwork.url,{validateInfo:transport.validateInfo,eventSource:url=>{
      // Interrupt this round even when the SDK iterator is paused for backup.
      const source=resolveEventSource()(url),round=transport.maintenance?.signal;
      source.addEventListener("error",()=>transport.maintenance?.interrupt(round));
      return source;
    }});
    transport.maintenance=sdkMaintenance(wallet,maintenanceProvider,intentRepository,{
      current:()=>spending?.current?.()??true,
      allowed:reviewedWithdrawal=>spending?.reservationsKnown?.()!==false&&(spending?.maintenanceAllowed?.(reviewedWithdrawal)??true),
      receiving:()=>spending?.receiving?.()??false,
      watchingDeposit:spending?.watchingDeposit,
      boardingChanged:next=>spending?.boardingChanged?.(next),
      conversionChanged:next=>spending?.conversionChanged?.(next),
      changed:next=>spending?.maintenanceChanged?.(next),
      refresh:()=>spending?.refresh?.()??Promise.resolve(),
      settled:()=>spending?.settled?.(),
      chainTip:()=>explorer.getChainTip(),
      exclusive:action=>journal()?.run(action)??action(),
    });
    let registration: Promise<void> | undefined;
    const registerOfflineRenewal = () => {
      if (!executorProvider || spending?.delegating?.() !== true) return Promise.resolve();
      registration ??= (async () => {
        const executor = await wallet.getExecutorManager();
        await executor?.registerRenewal(executorPolicy);
      })().finally(() => { registration = undefined; });
      return registration;
    };
    let discovering: Promise<void> | undefined;
    diagnosticStage("sdk.connect",started);
    return {
      wallet,swaps,refundMaturity:{getChainTip:explorer.getChainTip.bind(explorer)},
      escrowOutspends:explorer.getTxOutspends.bind(explorer),
      async renewalFeePolicy(){return (await transport.getInfo()).fees.intentFee;},
      // Disputes may recognize the recipient's non-executable approval or
      // replay exact seller pairing ancestors. Native and swap locks still apply.
      getLockedVtxoOutpoints:intentRepository.financialLocks,
      async discover(force=false){
        if(transport.maintenance?.active())throw new Error("A signing session is active. Finish it before discovery.");
        const provider = `${walletNetwork.url}|${walletNetwork.signer}|${executorURL ?? ""}`;
        if (!force && await walletDiscoveryComplete(actor, provider)) return;
        return discovering ??= (async () => {
          const current = () => !lifetime.signal.aborted && (spending?.current?.() ?? true);
          // Live refreshes can share an in-flight script lookup with restore.
          // Only closing the wallet should cancel those readers.
          indexerProvider.scriptReadGate = new DiscoveryReads(lifetime.signal);
          try {
            if (executorProvider) await restoreExecutorFunds(wallet, executorProvider, current, lifetime.signal);
            else await wallet.restore();
          } finally {
            indexerProvider.scriptReadGate = undefined;
          }
          if (!current()) throw new Error("Wallet session changed during discovery.");
          await walletDiscoveryComplete(actor, provider, true);
        })().finally(() => { discovering = undefined; });
      },
      get maintenanceStarted(){return transport.maintenance!.started;},
      executorURL,
      registerOfflineRenewal,
      async offlineDepositAddress() {
        const available = () => spending?.delegating?.() && spending.receiving?.() && !lifetime.signal.aborted;
        if (!executorProvider || !available()) throw new WalletRefusal("Offline Bitcoin receiving is unavailable right now.");
        try {
          // On a new HD wallet, renewal queues a rotation to separate the Ark
          // and Bitcoin keys. A watch registered before it would be copied to
          // the next key. Don't block later deposits on unrelated rotations.
          const sharedKey = () => hex(wallet.boardingTapscript.options.pubKey) === hex(wallet.offchainTapscript.options.pubKey);
          if (sharedKey()) {
            await registerOfflineRenewal();
            if (available() && sharedKey()) await wallet.refreshExecutorWatches();
            if (!available() || sharedKey()) throw new Error("Bitcoin deposit key unavailable");
          }
          const executor = await wallet.getExecutorManager();
          if (!executor) throw new Error("Missing executor");
          const watch = await executor.registerBoarding(executorPolicy);
          if (await confirmBoarding(executorProvider, watch, lifetime.signal) && available()) return watch.address;
        } catch { /* Never return the ordinary address as an offline one. */ }
        throw new WalletRefusal("Couldn’t prepare an offline Bitcoin address. Try again or use the regular address.");
      },
      startMaintenance:()=>transport.maintenance!.start(),
      async retryDelegation(){
        if (!executorProvider) throw new FinancialPending("Address registration is unavailable.");
        try { await registerOfflineRenewal(); }
        catch { throw new FinancialPending("Couldn’t register this address. Try again later."); }
      },
      maintenancePending:()=>transport.maintenance!.pending(),
      renew:()=>transport.maintenance!.renew(),
      conversion:(action:"review"|"send"|"cancel"|"inspect",id?:string)=>transport.maintenance!.conversion(action,id),
      // Explicit consent must see current fees rather than the routine
      // provider's 30-second info cache. The pinned public provider is reused.
      prepareWithdrawal:(address:string,amount?:string)=>prepareWithdrawal(wallet,address,amount,transport),
      withdraw:(plan:import("./withdrawal").WithdrawalPlan)=>transport.maintenance!.withdraw(plan),
      pendingWithdrawal:()=>sdkWithdrawal(wallet,intentRepository,explorer,undefined,()=>spending?.current?.()??true),
      async checkWithdrawal(id:string){
        const native=await sdkWithdrawal(wallet,intentRepository,explorer,id,()=>spending?.current?.()??true);
        if(!native)return false;
        spending?.sdkWithdrawalChanged?.(native);return true;
      },
      batchActive:()=>!!transport.maintenance?.active(),
      get preparing(){return transport.preparing;},
      resume:(...args:Parameters<typeof transport.resume>)=>transport.resume(...args),
      send:(...args:Parameters<typeof transport.send>)=>transport.send(...args),
      recoverOrdinary:()=>transport.recoverOrdinary(),
      ordinaryPending:()=>transport.ordinaryPending(),
      ordinaryObserved:(id:string,address:string,amount:string)=>transport.ordinaryObserved(id,address,amount),
      pairSale:(...args:Parameters<typeof transport.pairSale>)=>transport.pairSale(...args),
      prepareSale:(...args:Parameters<typeof transport.prepareSale>)=>transport.prepareSale(...args),
      fundTrade:(...args:Parameters<typeof transport.fundTrade>)=>transport.fundTrade(...args),
      recordPairing:(...args:Parameters<typeof transport.recordPairing>)=>transport.recordPairing(...args),
      tradePayout:(...args:Parameters<typeof transport.tradePayout>)=>wallet.withTransactionLock(()=>transport.tradePayout(...args)),
      close,
    };
  } catch (error) {
    await close().catch(()=>{});
    throw error;
  }
}
type ArkReads = Pick<Wallet, "getAddress" | "getSpendableVtxos"|"getBalance"|"getContractManager"|"dustAmount"|"intentRepository">;
const DISPLAY_SYNC_MAX_AGE_MS=30_000;
const snapshots = new WeakMap<ArkReads, Promise<Awaited<ReturnType<typeof readArkSnapshot>>>>();
export function arkSnapshot(wallet: ArkReads) {
  const current = snapshots.get(wallet);
  if (current) return current;
  const result = readArkSnapshot(wallet).finally(() => snapshots.delete(wallet));
  snapshots.set(wallet, result);
  return result;
}
export function arkBalanceView(wallet: ArkReads,observedContracts?:import("@arkade-os/sdk").ContractWithVtxos[]) {
  // getBalance has no public rail filter. Keep its SDK bucketing, but restrict
  // the public manager read to ordinary Ark contracts: a discovered boarding
  // contract would otherwise sync Bitcoin even with getBoardingUtxos disabled.
  // Receiving observes those inputs separately. Selection stays on the real wallet.
  return new Proxy(wallet,{get(target,name,receiver){
    if(name==="getBoardingUtxos")return async()=>[];
    if(name==="getContractManager")return async()=>{
      const manager=await (target as Wallet).getContractManager();
      return new Proxy(manager,{get(owner,method,view){
        if(method==="getContractsWithVtxos")return (...[filter,pageSize,options]:Parameters<typeof manager.getContractsWithVtxos>)=>
          observedContracts?Promise.resolve(observedContracts):owner.getContractsWithVtxos({...filter,type:ownedContractTypes},pageSize,{...options,maxSyncAgeMs:DISPLAY_SYNC_MAX_AGE_MS}).then(rows=>rows.filter(row=>isOwnedContract(row.contract)));
        return Reflect.get(owner,method,view);
      }});
    };
    return Reflect.get(target,name,receiver);
  }});
}
export const localArkSnapshot=(wallet:ArkReads)=>readArkSnapshot(wallet,true);
async function readArkSnapshot(wallet: ArkReads,local=false) {
  // One read-scoped SDK snapshot, never a persisted/display authorization cache.
  // Both public SDK projections use the same ordinary, unspent contract scope.
  // History retains its separate full scope; dispatch still reads fresh exclusions.
  const manager=await wallet.getContractManager(),filter={type:ownedContractTypes};
  const contracts=local?await manager.getStoredContractsWithVtxos(filter,{unspentOnly:true}):
    await manager.getContractsWithVtxos(filter,undefined,{unspentOnly:true,maxSyncAgeMs:DISPLAY_SYNC_MAX_AGE_MS,requireSynced:true});
  const reporting=arkBalanceView(wallet,contracts.filter(row=>isOwnedContract(row.contract)).map(row=>row.vtxos.some(coin=>coin.assets?.length)
    ? {...row,vtxos:row.vtxos.filter(coin=>!coin.assets?.length)} : row));
  const [address, eligible] = await Promise.all([
    wallet.getAddress(),
    reporting.getSpendableVtxos({ withRecoverable: true, maxSyncAgeMs: DISPLAY_SYNC_MAX_AGE_MS, requireSynced: !local }),
  ]);
  const balance=await reporting.getBalance();
  const now = { timestamp: new Date() };
  const coins: Awaited<ReturnType<ArkReads["getSpendableVtxos"]>> = [];
  let available = 0n, recoverable = 0n, renewal = 0n;
  for (const coin of eligible) {
    if (!Number.isSafeInteger(coin.value) || coin.value < 0)
      throw new Error("Invalid Ark amount.");
    if (canSpendOffchain(coin, now)) {
      coins.push(coin);
      available += BigInt(coin.value);
    }
    else if (canRecoverOnchain(coin, now)) {
      const value=BigInt(coin.value);
      recoverable+=value;
      if(value>=wallet.dustAmount)renewal+=value;
    }
  }
  const total=balance.total-balance.boarding.total-balance.unrolled;
  if(!Number.isSafeInteger(total)||total<0)throw new Error("Invalid Ark balance.");
  return {address,totalSats:String(total),reservedSats:String(balance.pendingSettlement+balance.reserved+balance.contractLocked),
    availableSats:available.toString(),recoverableSats:recoverable.toString(),pendingRecoverySats:String(balance.deprecatedSignerLocked),
    renewalSats:String(renewal),coins};
}

// SDK 0.5 has no Ark-only history option. After a contract event it has already
// synchronized; reuse its public freshness check instead of fetching/writing the
// same outputs again. Initial/explicit reads still sync. Never narrow
// history's contract filter: gated contracts classify escrow deposits/returns.
export function arkOnlyHistory(wallet:Wallet,observed:boolean|"local"=false){
  const view=new Proxy(wallet,{get(target,name,receiver){
    if(name==="getBoardingTxs")return async()=>({boardingTxs:[],commitmentsToIgnore:new Set<string>()});
    // The SDK may look up an unknown transaction timestamp. The local pass
    // leaves it unknown; only live history may query the indexer.
    if(name==="indexerProvider"&&observed==="local")return {getVtxos:async()=>({vtxos:[]})};
    if(name==="getContractManager")return async()=>{
      const manager=await target.getContractManager();
      return new Proxy(manager,{get(owner,method,view){
        if(method==="getContractsWithVtxos")return (...[filter,pageSize,options]:Parameters<typeof manager.getContractsWithVtxos>)=>
          observed==="local"?owner.getStoredContractsWithVtxos(filter):owner.getContractsWithVtxos(filter,pageSize,{...options,maxSyncAgeMs:
            observed&&owner.getSyncState().mode==="online"?DISPLAY_SYNC_MAX_AGE_MS:0});
        return Reflect.get(owner,method,view);
      }});
    };
    return Reflect.get(target,name,receiver);
  }});
  return wallet.getTransactionHistory.call(view);
}
