import {AmberDashboard} from "./AmberDashboard";
import { NetworkLabel } from "../ui/NetworkLabel";
import {lazy,Suspense,useEffect,useLayoutEffect,useRef,useState} from "react";
import {POLICY,type Trade,type Receipt} from "../protocol";
import {allocateContributions,returnContributions,type Allocation} from "./terms";
import {details,roleOf,rulingConsent,requiredRulingExecutor,verifyDispute,verifyRuling,type RulingApprovers} from "./model";
import type {SelectedEvidence} from "../wallet/dispute";
import {AdminRequestError,post,query} from "./admin-api";
import { Button, Disclosure, Field, Notice } from "../ui/controls";
import { Scale } from "lucide-react";
import { Persona } from "../ui/Persona";
import {Brand} from "../ui/Brand";
import { AdminBoard } from "./AdminBoard";
import {DisputeAllocation,allocationDraft,allocationFromDraft,type AllocationDraft} from "./DisputeAllocation";
import {RulingReview} from "./RulingReview";
import {CaseThread} from "./CaseChat";
import {useNow} from "../ui/time";
import {StatementDeadline} from "./StatementDeadline";


const BitcoinDisputeInspection = lazy(() => import("../wallet/BitcoinDispute").then(module => ({default: module.BitcoinDisputeInspection})));

export function Arbiter() {
  return (
    <div className="arbiter-page admin-page" data-application>
      <header className="shell-topbar">
        <a className="brand" href="/">
          <Brand/>
        </a>
        <NetworkLabel administration />
      </header>
      <main>
        <header className="page-title">
          <div>
            <h1>Administration</h1>
            <p>Platform activity and dispute resolution.</p>
          </div>
          <Scale aria-hidden="true" />
        </header>
        <AmberDashboard><OperatorWorkspace/></AmberDashboard>
      </main>
    </div>
  );
}

function verifyCase(trade:Trade){
  const d=details(trade);
  if(d.ruling)verifyRuling(trade,undefined,d);
  else verifyDispute(trade,d);
  return d;
}

type Heads=Record<string,string>;
const roles=["buyer","seller"] as const;
function CaseInbox({trade,dispute,closed,heads,seen,onHead,onRead,onSending,sending}:{
  trade:Trade;dispute:string;closed:boolean;heads:Heads;seen:Heads;
  onHead:(participant:string,id:string)=>void;onRead:(participant:string,id:string)=>void;onSending:(sending:boolean)=>void;sending:boolean;
}){
  const actor=(role:"buyer"|"seller")=>trade.maker_role===role?trade.maker:trade.taker!;
  const [selected,select]=useState<"buyer"|"seller">(()=>heads[actor("seller")]&&!heads[actor("buyer")]?"seller":"buyer");
  return <section className="case-chat case-inbox" aria-label="Case messages">
    <h3>Case messages</h3>
    <div className="case-parties" role="group" aria-label="Private conversations">
      {roles.map(role=>{
        const id=actor(role),label=role==="buyer"?"Buyer":"Seller";
        return <button key={role} type="button" aria-label={label} aria-pressed={selected===role}
          disabled={sending} onClick={()=>select(role)}>
          {label}{heads[id]&&heads[id]!==seen[id]&&<span>Unread</span>}
        </button>;
      })}
    </div>
    <p className="case-privacy">Only the {selected} can see your replies in this thread.</p>
    {roles.map(role=>{
      const participant=actor(role);
      return <CaseThread key={participant} recipient={role} active={selected===role}
        head={heads[participant]} closed={closed} onHead={id=>onHead(participant,id)}
        onRead={id=>onRead(participant,id)} onSending={onSending}
        exchange={async(after,message)=>(await post("case-chat",{trade:trade.id,dispute,participant,after,message})).json()}/>;
    })}
  </section>;
}

function OperatorWorkspace() {
  const live=useRef(true);
  const [id,setID]=useState(""),[trade,setTrade]=useState<Trade>();
  const [evidence, setEvidence] = useState<
      { actor: string; value: SelectedEvidence }[]
    >([]);
  const [draft,setDraft]=useState<AllocationDraft>(()=>allocationDraft(returnContributions("buyer")));
  const [reviewed, setReviewed] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [caseOpen, setCaseOpen] = useState(false),
    [dashboardRevision, setDashboardRevision] = useState(0);
  const [renewalStatus,setRenewalStatus]=useState("");
  const [renewalPending,setRenewalPending]=useState(false);
  const [chatHeads,setChatHeads]=useState<Heads>({});
  const [readHeads,setReadHeads]=useState<Heads>({});
  const [sending,setSending]=useState(false);
  const unread=Object.keys(chatHeads).some(actor=>chatHeads[actor]!==readHeads[actor]);
  function updateHeads(next:Heads){
    if(Object.keys(next).some(actor=>chatHeads[actor]!==next[actor])){
      setChatHeads(next);
      setReviewed(false);
      setConfirmation(undefined);
    }
  }
  const [approvers,setApprovers]=useState<RulingApprovers>("either");
  const [confirmation,setConfirmation]=useState<{token:string;allocation:Allocation;approvers:RulingApprovers}>();
  const submitting=useRef(false);
  const resultHeading = useRef<HTMLHeadingElement>(null),
    focusResult = useRef(false);
  const rulingID = trade
    ? details(trade).ruling?.command.command_id
    : undefined;
  const tradeDetails = trade ? details(trade) : undefined;
  const cutoff=tradeDetails?.statementDeadline;
  const now=useNow(cutoff&&!rulingID?30_000:0,cutoff?cutoff*1000:undefined);
  const expired=!!cutoff&&now>=cutoff*1000;
  const waiting=cutoff?!expired&&evidence.length<2:!evidence.length;
  const requiredExecutor=trade&&requiredRulingExecutor(trade,tradeDetails);
  const executorActor=tradeDetails&&["buyer","seller"].includes(tradeDetails.executor??"")
    ?trade!.maker_role===tradeDetails.executor?tradeDetails.maker.actor:tradeDetails.taker?.actor:undefined;
  const disputeOpener = tradeDetails?.dispute?.command.actor;
  const openerRole =
    trade && disputeOpener ? roleOf(trade, disputeOpener) : undefined;
  const pool=tradeDetails?.locks.reduce((sum,lock)=>sum+BigInt(lock.value),0n)??0n;
  let allocation:Allocation|undefined, awards:ReturnType<typeof allocateContributions>|undefined;
  try {
    allocation=tradeDetails?.ruling?tradeDetails.allocation:allocationFromDraft(draft);
    if(trade&&allocation)awards=allocateContributions(trade,allocation);
  } catch { /* An incomplete allocation keeps review disabled. */ }
  const reviewToken=JSON.stringify([trade?.id,trade?.revision,tradeDetails?.generation,Object.values(tradeDetails?.evidence??{}).map(item=>item.command.command_id).sort(),allocation,approvers,chatHeads]);
  const currentReview=useRef(reviewToken);currentReview.current=reviewToken;
  function reviewRuling(){
    if(renewalStatus||!trade||!allocation||!awards||!reviewed||busy||sending||unread||waiting)return;
    setConfirmation({token:reviewToken,allocation,approvers});
  }
  useLayoutEffect(() => {
    if (busy || !focusResult.current) return;
    focusResult.current = false;
    resultHeading.current?.focus({ preventScroll: true });
    resultHeading.current?.scrollIntoView({
      block: "start",
      behavior: "instant",
    });
  }, [busy, rulingID]);
  useEffect(()=>{live.current=true;return ()=>{live.current=false}},[]);
  async function review(selected=id){
    if(busy)return;
    setID(selected);setBusy(true);setCaseOpen(true);setTrade(undefined);setEvidence([]);setError("");
    setConfirmation(undefined);setReviewed(false);setChatHeads({});setReadHeads({});setSending(false);focusResult.current=true;
    try{
      const result:{trade:Trade;evidence:typeof evidence;renewalStatus:string;renewalPending?:boolean;chatHeads?:Heads}=await (await post("review",{trade:selected})).json();
      if(!live.current)return;
      const d=verifyCase(result.trade);
      setChatHeads(result.chatHeads??{});
      setEvidence(result.evidence);setTrade(result.trade);setRenewalStatus(result.renewalStatus);setRenewalPending(!!result.renewalPending);
      setApprovers(d.priorRuling&&d.approvers?d.approvers:"either");
      setDraft(allocationDraft(d.priorRuling&&d.allocation?d.allocation:returnContributions(result.trade.maker_role)));
    }catch(e){if(live.current)setError(e instanceof Error?e.message:"Could not open the case.")}
    finally{if(live.current)setBusy(false)}
  }
  useEffect(()=>{
    if(!caseOpen||!trade||busy||sending||(!renewalPending&&rulingID))return;
    let stopped=false;
    let timer:ReturnType<typeof setTimeout>;
    async function check(opened:Trade){
      try{
        if(document.visibilityState!=="visible")return;
        const status=await (await post("case-status",{trade:opened.id})).json();
        if(stopped)return;
        updateHeads(status.chatHeads??{});
        if(status.revision===opened.revision)return;
        const result=await (await post("review",{trade:opened.id})).json();
        if(stopped)return;
        const next=verifyCase(result.trade),previous=details(opened);
        updateHeads(result.chatHeads??{});
        if(next.generation!==previous.generation||JSON.stringify(next.evidence)!==JSON.stringify(previous.evidence)){
          setReviewed(false);
          setDraft(allocationDraft(returnContributions(result.trade.maker_role)));
        }
        setConfirmation(undefined);
        setEvidence(result.evidence);setTrade(result.trade);setRenewalStatus(result.renewalStatus??"");setRenewalPending(!!result.renewalPending);
      }catch{/* A transient status read can retry while this case is visible. */}
      finally{if(!stopped)timer=setTimeout(()=>void check(opened),5000);}
    }
    timer=setTimeout(()=>void check(trade),5000);
    return ()=>{stopped=true;clearTimeout(timer);};
  },[caseOpen,trade,busy,renewalPending,rulingID,sending,chatHeads]);
  async function rule(){
    if(!trade||!confirmation||confirmation.token!==currentReview.current||!reviewed||busy||submitting.current||sending||unread||waiting)return;
    submitting.current=true;setBusy(true);setError("");
    try{
      const d=details(trade);
      const receipt:Receipt=await (await post("ruling",{trade:trade.id,revision:trade.revision,generation:d.generation,
        evidenceIDs:Object.values(d.evidence??{}).map(s=>s.command.command_id).sort(),chatHeads,allocation:confirmation.allocation,approvers:confirmation.approvers})).json();
      if(!live.current)return;
      verifyRuling(receipt.trade);focusResult.current=true;
      setTrade(receipt.trade);setConfirmation(undefined);
    }catch(e){
      if(!live.current)return;
      if(e instanceof AdminRequestError && e.status===409){
        setConfirmation(undefined);setReviewed(false);setError(e.message.trim());
      }else setError(e instanceof Error?e.message:"Could not confirm the ruling.");
    }
    finally{submitting.current=false;if(live.current)setBusy(false)}
  }
  function closeCase(){
    setDashboardRevision(n=>n+1);
    setCaseOpen(false);setTrade(undefined);setEvidence([]);setConfirmation(undefined);setError("");
  }
  return (<>
          <div hidden={caseOpen}>
            <AdminBoard query={query} revision={dashboardRevision} disabled={busy||caseOpen} onSelect={selected => void review(selected)} />
          </div>
          <div hidden={!caseOpen} className="admin-case">
            <Button disabled={busy} onClick={() => void closeCase()}>Back to dashboard</Button>
            <p className="caption">The designated trader must approve the ruling before funds can move. A deadline alone does not prove nonpayment.</p>
          </div>
          <div className={caseOpen ? "admin-case-layout" : "admin-case-lookup"}>
          <section className="form-stack" aria-label="Find a dispute">
            <h2>Find a dispute</h2>
            <Field label="Trade ID">
              <input
                value={id}
                disabled={busy}
                onChange={(event) => setID(event.target.value)}
              />
            </Field>
            <Button
              disabled={busy}
              onClick={() => void review()}
            >
              Review submissions
            </Button>
            {busy && (
              <p role="status" className="loading-status">
                Opening the dispute…
              </p>
            )}
            {!trade && error && <Notice tone="danger">{error}</Notice>}
          </section>
          <section
            className="form-stack"
            aria-label="Dispute submissions"
            hidden={!caseOpen}
          >
            {!trade ? (
              <div className="empty-state">
                <h2>Evidence will appear here</h2>
                <p>
                  Select a dispute or enter its trade reference to review both statements and private conversations.
                </p>
              </div>
            ) : (
              <>
                <header>
                  <p className="context-label">
                    Trade {trade.id.slice(-6)} · {trade.state}
                  </p>
                  <h2 ref={resultHeading} tabIndex={-1}>
                    {rulingID
                      ? "Exact ruling saved."
                      : "Review the submissions"}
                  </h2>
                  {rulingID && (
                    <Notice tone="positive">
                      {executorActor&&rulingConsent(trade,executorActor)?`The ${tradeDetails!.executor}'s approval is saved. Payment is not yet confirmed.`:
                       requiredExecutor?`The ${requiredExecutor} must review and approve this payment.`:
                       tradeDetails!.approvers==="either"?"Either trader may approve. The first accepted approval starts settlement.":`The ${tradeDetails!.approvers} may approve this payment.`}
                    </Notice>
                  )}
                </header>
                {renewalStatus && <Notice tone="caution">{renewalStatus}</Notice>}
                {disputeOpener && (
                  <section className="arbiter-opener" aria-label="Dispute opener">
                    <Persona
                      publicKey={disputeOpener}
                      appearance={
                        disputeOpener === tradeDetails!.maker.actor
                          ? tradeDetails!.maker.appearance
                          : tradeDetails!.taker?.appearance
                      }
                    />
                    <div>
                      <p className="context-label">Dispute opened by</p>
                      <strong>
                        {openerRole
                          ? `The ${openerRole}`
                          : disputeOpener.slice(0, 12)}
                      </strong>
                    </div>
                  </section>
                )}
                <dl className="value-list" aria-label="Case summary">
                  <div><dt>Trade amount</dt><dd>{Number(trade.principal_sats).toLocaleString()} sats</dd></div>
                  <div><dt>Locked pool, including deposits</dt><dd>{pool.toLocaleString()} sats</dd></div>
                  <div><dt>Buyer statement</dt><dd>{evidence.some(item => roleOf(trade, item.actor) === "buyer") ? "Submitted" : expired?"Deadline missed":"Not submitted"}</dd></div>
                  <div><dt>Seller statement</dt><dd>{evidence.some(item => roleOf(trade, item.actor) === "seller") ? "Submitted" : expired?"Deadline missed":"Not submitted"}</dd></div>
                </dl>
                {cutoff&&!rulingID&&evidence.length<2&&<StatementDeadline end={cutoff} now={now}>
                  <p>{expired?"Review the available records. Missing the deadline alone does not establish who paid.":
                    "Each trader has 24 hours from the opening of the dispute. You can rule once both statements arrive or the deadline passes."}</p>
                </StatementDeadline>}
                {tradeDetails?.dispute&&trade.taker&&
                  <CaseInbox key={tradeDetails.dispute.command.command_id} trade={trade} dispute={tradeDetails.dispute.command.command_id}
                    closed={!!rulingID||!!tradeDetails.priorRuling||trade.state!=="disputed"}
                    heads={chatHeads} seen={readHeads} onHead={(participant,id)=>updateHeads({...chatHeads,[participant]:id})}
                    onRead={(participant,id)=>{
                      setReadHeads(old=>old[participant]===id?old:{...old,[participant]:id});
                    }} sending={sending} onSending={setSending}/>}
                {evidence.map(({ actor, value }) => (
                  <section className="evidence-submission" key={actor}>
                    <header className="evidence-author">
                      <Persona
                        publicKey={actor}
                        name={false}
                        appearance={
                          actor === tradeDetails!.maker.actor
                            ? tradeDetails!.maker.appearance
                            : tradeDetails!.taker?.appearance
                        }
                      />
                      <div>
                        <h3>
                          {roleOf(trade, actor)
                            ? `${roleOf(trade, actor) === "buyer" ? "Buyer" : "Seller"} statement`
                            : "Participant statement"}
                        </h3>
                        <p className="caption">
                          {value.chatDisclosure === "all"
                            ? `Complete frozen chat · ${value.messages.length} ${value.messages.length === 1 ? "message" : "messages"}`
                            : "No chat shared"}
                        </p>
                      </div>
                    </header>
                    <p className="evidence-statement">{value.statement}</p>
                    {value.chatDisclosure === "all" && (
                      <Disclosure title="Complete frozen chat">
                        <div className="evidence-transcript">
                          {value.messages.map((message) => (
                            <blockquote key={message.id}>
                              <strong>
                                {roleOf(trade, message.actor) ?? "Participant"}
                              </strong>
                              <p>{message.text}</p>
                            </blockquote>
                          ))}
                        </div>
                      </Disclosure>
                    )}
                  </section>
                ))}
                <Disclosure title="Evidence and authorization limits">
                  <p>
                    Shared chat includes the full conversation saved when the dispute opened.
                    Traders cannot select individual messages. Chat alone does not prove
                    that the currency payment happened. A deadline does not prove nonpayment.
                  </p>
                  <p>Trade reference: {trade.id}</p>
                  <p>Funding generation: {details(trade).generation}</p>
                </Disclosure>
                {!details(trade).ruling ? (
                  <form
                    className="form-stack"
                    onSubmit={(event) => {
                      event.preventDefault();
                      reviewRuling();
                    }}
                  >
                    <h3>Review the dispute payment</h3>
                    <Button disabled={busy||!!tradeDetails?.priorRuling} onClick={()=>{setDraft(allocationDraft(returnContributions(trade.maker_role)));setReviewed(false);}}>Return contributions</Button>
                    <DisputeAllocation trade={trade} draft={draft} disabled={busy||!!tradeDetails?.priorRuling} onChange={value=>{setDraft(value);setReviewed(false);}}/>
                    <Field label="Who may approve" help={requiredExecutor?"The previously selected trader must approve the payment on the renewed escrow.":"The first accepted approval starts settlement. Only one trader's signature is required."}><select value={requiredExecutor??approvers} disabled={busy||!!tradeDetails?.priorRuling} onChange={event=>{setApprovers(event.target.value as RulingApprovers);setReviewed(false);}}><option value="buyer">Buyer</option><option value="seller">Seller</option><option value="either">Either trader</option></select></Field>
                    <p className="caption">
                      Funding checks must confirm the trade amount and both deposits
                      before this payment can proceed.
                    </p>
                    {(!details(trade).makerBondPaired || details(trade).locks.length !== 2) && <Notice>This trade is only partly funded. The current dispute policy does not allow a payment yet.</Notice>}
                    {unread&&<Notice tone="caution">Read the new case messages before reviewing a ruling.</Notice>}
                    <label className="checkbox-field">
                      <input
                        type="checkbox"
                        checked={reviewed}
                        disabled={busy||sending||unread||waiting}
                        onChange={(event) => setReviewed(event.target.checked)}
                      />
                      {expired&&!evidence.length?"Neither trader submitted a statement. I reviewed the trade records and the private case messages.":"I reviewed every submitted statement, shared trade chat and case message."}
                      This decision is not based on a deadline alone.
                    </label>
                    {error && <Notice tone="danger">{error}</Notice>}
                    <Button
                      type="submit"
                      variant="primary"
                      disabled={
                        busy || sending || unread ||
                        !!renewalStatus || !reviewed ||
                        waiting ||
                        (!awards||trade.policy_id!==POLICY) ||
                        (!details(trade).makerBondPaired || details(trade).locks.length !== 2)
                      }
                    >
                      Review ruling
                    </Button>
                  </form>
                ) : awards ? <><DisputeAllocation trade={trade} allocation={tradeDetails!.allocation}/>{tradeDetails!.bitcoinRecoveryRuling===tradeDetails!.ruling?.command.command_id ? <Suspense fallback={null}><BitcoinDisputeInspection key={rulingID} trade={trade}/></Suspense> : trade.state==="disputed" && !tradeDetails!.rulingSelection && <Button disabled={busy||!!renewalStatus} onClick={async()=>{
                  setBusy(true);setError("");
                  try{const receipt:Receipt=await (await post("open-bitcoin",{trade:trade.id,revision:trade.revision,generation:tradeDetails!.generation,ruling:rulingID})).json();if(live.current)setTrade(receipt.trade);}
                  catch(error){if(live.current)setError(error instanceof Error?error.message:"Could not open the unilateral exit.");}
                  finally{if(live.current)setBusy(false);}
                }}>Open unilateral exit</Button>}</> : null}
              </>
            )}
          </section>
        </div>
      <RulingReview open={!!confirmation} trade={trade} allocation={confirmation?.allocation} approvers={confirmation?.approvers} saved={false}
        busy={busy} stale={confirmation?.token!==reviewToken} error={error} onBack={()=>setConfirmation(undefined)} onConfirm={()=>void rule()}/>
    </>
  );
}
