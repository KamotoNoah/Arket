import {diagnosticTap} from "./tap";
import {createRoot} from 'react-dom/client';
import {useEffect,useState} from 'react';
import {observeWalletWorker} from '../wallet/client';
import {networkInfo,record,type Recording} from './recorder';
import {Button} from '../ui/controls';
import './diagnostics.css';

const limitations=[
  'No host name, address, URL or domain is recorded. Endpoints are the app origin, a path family (provider, chain, delegate, swap) or a session-local alias (relay-N, origin-N).',
  'Stage records carry a stage name, a start time, a duration and counts or closed outcome words. They never carry payloads, identifiers or error text.',
  'Network quality (type, round-trip estimate, downlink) is the browser\'s own estimate and is absent where unsupported.',
  'Slow samples keep a bounded set of the slowest operations. Stage and request lists keep the most recent entries; aggregate counters still include earlier entries.',
  'Opt-in instrumentation adds overhead. Compare equivalent recordings, then confirm improvements without it.',
  'No request/response bodies, socket contents, storage values, DOM text, account IDs, amounts, keys or error messages are recorded.',
  'Aliases are local to each recorder. Request phase times are offsets from request start; absent means not reached. Reply chunk counts can include duplicates. Time to first chunk includes relay, coordinator and client work; it is not a server timing.',
  'WebSocket text sizes are UTF-16 code units; binary sizes are bytes. They exclude framing and TLS.',
  'Fetch duration ends at headers. Resource durations cover browser transfer timing. Cross-origin byte sizes may be unavailable.',
  'Interaction samples are browser Event Timing entries of at least 16ms, not an INP score. Timer delay includes background throttling and sleep, not just CPU stalls.',
  'Storage reports request times and result row counts where available, not decode costs or durable commits. CPU, allocation, process memory and business settlement latency are not measured.',
  'SDK/platform timing counters can overlap. Do not sum them into wall-clock latency. Missing worker reports are missing coverage, not zero activity.',
  'Already-open sockets are observed after their next send. Work started before recording may be absent. Reload clears this memory-only report.',
];
const operations=new Set(['configuration','challenge','authenticate','snapshot','changes','trade','chat','rates','command','writer','execute','admin','arbiter','saveRecovery']);
const methods=new Set(['create','unlock','restore','configure','connect','inspect','discover','restoreReservations','activity','destination','send','resumePayment','receiveLightning','quoteLightning','payLightning','tradeAction','tradeObserved','tradeEvidence','tradeChat','service','serviceWatch','prepareExits','conversion','withdraw','recovery','networkChanged']);
const actions=new Set(['publish','match','fund','pair','approve','paid','release','complete','cancel','cancel_early','return_cancelled','pause','resume','withdraw','refund','dispute','statement','resolve']);
type WorkerReport={spans?:{step:string;startedAt:number;elapsedMs?:number;outcome:string}[];generation:number;lastAtMs:number;ended:boolean;report?:ReturnType<Recording['snapshot']>;timings?:Record<string,number>};
export function installDiagnostics() {
  let recording:Recording|undefined, started=0,startedUTC='',deadline=0,token='',running=false,stopping=false;
  let timer:ReturnType<typeof setTimeout>|undefined, detach:(()=>void)|undefined;
  let active:Worker|undefined,sendControl:((action:'start'|'stop')=>void)|undefined;
  let workers:WorkerReport[]=[], events:{atMs:number;event:string}[]=[], droppedEvents=0, droppedWorkers=0;
  let notify=()=>{};
  const event=(name:string)=>{if(!running)return;if(events.length<128)events.push({atMs:Math.round(performance.now()-started),event:name});else droppedEvents++;};
  const snapshot=()=>({schema:'arket.diagnostics.v2',startedUTC,durationMs:Math.round((running?performance.now():Math.min(performance.now(),deadline))-started),running,
    build:Array.from(document.scripts).map(script=>script.src).map(src=>src.match(/\/(app-[\w-]+\.js)$/)?.[1]).filter(Boolean),
    environment:{browser:/Firefox\/(\d+)/.test(navigator.userAgent)?'Firefox':/Edg\//.test(navigator.userAgent)?'Edge':/Chrome\//.test(navigator.userAgent)?'Chromium':/Safari\//.test(navigator.userAgent)?'Safari':'other',viewport:{width:innerWidth,height:innerHeight},secureContext:isSecureContext,
      hardwareConcurrency:navigator.hardwareConcurrency,deviceMemory:(navigator as {deviceMemory?:number}).deviceMemory,network:networkInfo((navigator as {connection?:Parameters<typeof networkInfo>[0]}).connection)},
    page:recording?.snapshot(),workers:workers.map(worker=>({...worker,report:worker.report?structuredClone(worker.report):undefined,timings:worker.timings?{...worker.timings}:undefined})),events:[...events],droppedEvents,droppedWorkers,
    units:{histogramUpperBounds:[16,50,100,200,500,1000,5000,20000,'above'],duration:'milliseconds',counts:'count',textFrames:'UTF-16 code units'},limitations});
  const json=()=>JSON.stringify(snapshot(),null,2);
  function download() {
    const url=URL.createObjectURL(new Blob([json()],{type:'application/json'}));
    const link=document.createElement('a');link.href=url;link.download=`arket-diagnostics-${startedUTC.replace(/[:.]/g,'-')}.json`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  let detachWorker:(()=>void)|undefined;
  function attachWorker(worker:Worker|undefined) {
    detachWorker?.();detachWorker=undefined;active=worker;sendControl=undefined;
    if(!worker||!running)return;
    if(workers.length>=8){droppedWorkers++;return;}
    const sample:WorkerReport={generation:workers.length+1,lastAtMs:0,ended:false};workers.push(sample);
    const pending=new Map<string,{key:string;at:number}>(),post=worker.postMessage;
    sendControl=action=>post.call(worker,{arketDiagnostics:{action,token,seconds:Math.max(1,(deadline-performance.now())/1000)}});
    const receive=({data}:MessageEvent)=>{
      if(data?.arketDiagnostics?.token===token){const value=data.arketDiagnostics;sample.report=value.report;sample.timings=value.timings;sample.spans=value.spans;sample.lastAtMs=Math.round(performance.now()-started);notify();return;}
      recording?.add('worker.messages');
      const call=pending.get(data?.id);if(call){pending.delete(data.id);recording?.add(`rpc.${data.error?'failed':data.result?.service?.status>=400?'refused':'reply'}:${call.key}`,performance.now()-call.at);}
    };
    const wrapped:Worker['postMessage']=function(this:Worker,message,options?:any) {
      if(running&&!message?.arketDiagnostics){
        const method=methods.has(message?.command?.method)?message.command.method:'other';
        const operation=method==='service'&&operations.has(message.command.operation)?`/${message.command.operation}`:
          method==='tradeAction'&&actions.has(message.command.action)?`/${message.command.action}`:'';
        const key=method+operation;recording?.add(`rpc.sent:${key}`);
        if(['send','payLightning','receiveLightning','tradeAction','conversion','withdraw','create','unlock','restore'].includes(method))event(`action:${key}`);
        if(typeof message.id==='string'&&pending.size<128)pending.set(message.id,{key,at:performance.now()});
      }
      return post.call(this,message,options);
    };
    worker.postMessage=wrapped;worker.addEventListener('message',receive);sendControl('start');
    detachWorker=()=>{sample.ended=true;pending.clear();if(worker.postMessage===wrapped)worker.postMessage=post;worker.removeEventListener('message',receive);};
  }
  function start({seconds=600}:{seconds?:number}={}) {
    if(running||stopping)throw new Error('Stop this recording before starting another.');
    if(!Number.isFinite(seconds)||seconds<1||seconds>1800)throw new Error('Choose between 1 and 1800 seconds.');
    started=performance.now();startedUTC=new Date().toISOString();deadline=started+seconds*1000;token=crypto.randomUUID();
    workers=[];events=[];droppedEvents=0;droppedWorkers=0;running=true;
    recording=record(seconds);diagnosticTap.stage=recording.stage;event(document.hidden?'background':'foreground');event(navigator.onLine?'online':'offline');
    detach=observeWalletWorker(attachWorker);
    timer=setTimeout(()=>void stop().then(download),seconds*1000);notify();
  }
  async function stop() {
    if(!running)return snapshot();
    running=false;stopping=true;clearTimeout(timer);deadline=performance.now();diagnosticTap.stage=undefined;recording?.stop();
    sendControl?.('stop');
    // Diagnostics never enter or await the wallet's financial queue. A lost
    // worker response is visible as stale coverage, not a hanging export.
    if(active)await new Promise(resolve=>setTimeout(resolve,250));
    detach?.();detach=undefined;detachWorker?.();detachWorker=undefined;active=undefined;sendControl=undefined;
    stopping=false;notify();return snapshot();
  }
  const visibility=()=>event(document.hidden?'background':'foreground');
  const online=()=>event(navigator.onLine?'online':'offline');
  document.addEventListener('visibilitychange',visibility);window.addEventListener('online',online);window.addEventListener('offline',online);
  let lastPage='',application:Element|null=null;
  const route=new MutationObserver(()=>{
    const next=document.querySelector('[data-diagnostic-page]');
    if(next&&application!==next){application=next;route.disconnect();route.observe(next,{attributes:true,attributeFilter:['data-diagnostic-page']});}
    const page=next?.getAttribute('data-diagnostic-page');
    if(page&&page!==lastPage&&['Home','Market','Trades','Activity','Settings'].includes(page)){lastPage=page;event(`screen:${page}`);}
  });
  route.observe(document.getElementById('root')!,{childList:true});
  const api={start,stop,report:snapshot,json,download,mark:()=>event('user:slow-or-failed'),copy:async()=>navigator.clipboard.writeText(json())};
  Object.assign(window,{arketDiagnostics:api});
  function Panel() {
    const [,render]=useState(0),[expanded,setExpanded]=useState(false),[message,setMessage]=useState('');
    useEffect(()=>{notify=()=>render(value=>value+1);const refresh=running?setInterval(notify,1000):undefined;return()=>{clearInterval(refresh);notify=()=>{};};},[running]);
    return <aside className="diagnostics" aria-label="Performance recording" data-diagnostics>
      <div className="diagnostics-bar"><button className="button button-quiet" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>{running?`Recording · ${Math.ceil(Math.max(0,deadline-performance.now())/1000)}s left`:stopping?'Finishing report...':'Performance report ready'}</button>
        {running?<Button onClick={()=>void stop()}>Finish</Button>:<Button disabled={stopping} onClick={download}>Download report</Button>}</div>
      {expanded&&<div className="diagnostics-detail"><p>Use Arket normally. When the timer ends, recording stops and a JSON report downloads. If your browser blocks it, use Download report.</p>
        <p>Counts, timings and stage names only. No addresses or domain names, wallet secrets, payment details or message contents. Nothing is uploaded. Save the report before reloading.</p>
        <div className="diagnostics-actions">{running&&<Button onClick={()=>{api.mark();setMessage('Marked this moment in the report.');}}>Mark a slow moment</Button>}
          <Button disabled={running||stopping} onClick={()=>void api.copy().then(()=>setMessage('Report copied.'),()=>setMessage('Clipboard unavailable. Use Download report.'))}>Copy report</Button>
          {!running&&<Button disabled={stopping} onClick={()=>{setMessage('');start();}}>Record again</Button>}</div><p role="status">{message}</p></div>}
    </aside>;
  }
  const host=document.createElement('div');document.body.prepend(host);createRoot(host).render(<Panel/>);start();return api;
}
