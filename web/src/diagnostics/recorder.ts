import type {RecoveryCheck} from "../wallet/timings";
import type {Stage,StageDetail} from "./tap";

// Opt-in, in-memory measurements. Never inspect request/response bodies, DOM
// text, stored fields, error messages or wallet command payloads. Inspect only
// bounded WebSocket protocol headers for frame timing.
// Hosts are never recorded: an endpoint is the app's own origin, a path family
// or a session-local alias.
export const buckets = [16, 50, 100, 200, 500, 1000, 5000, 20000] as const;
export const rowLimit = 2048, stageLimit = 240, requestLimit = 300, slowLimit = 200;
type Metric = { count:number; total:number; max:number; histogram:number[] };
export class Counters {
  private rows = new Map<string,Metric>();
  overflow = 0;
  add(key:string, value=0) {
    if (!Number.isFinite(value) || value < 0) return;
    let row=this.rows.get(key);
    if (!row) {
      if (this.rows.size >= rowLimit) { this.overflow++; return; }
      this.rows.set(key,row={count:0,total:0,max:0,histogram:Array(buckets.length+1).fill(0)});
    }
    row.count++; row.total+=value; row.max=Math.max(row.max,value);
    const bin=buckets.findIndex(limit=>value<=limit); row.histogram[bin<0?buckets.length:bin]++;
  }
  snapshot() { return {overflow:this.overflow, rows:Object.fromEntries([...this.rows].map(([key,row])=>[key,{...row,total:Math.round(row.total),max:Math.round(row.max),histogram:[...row.histogram]}]))}; }
}

// Path families name what an endpoint does; they never include a host, a
// dynamic segment or a query.
const families:[RegExp,string][] = [
  [/^\/service\.json$/,'configuration'],[/^\/assets\//,'asset'],
  [/^\/v1\/info(?:\/|$)/,'info'],
  [/^\/v1\/(?:indexer\/)?vtxos(?:\/|$)/,'vtxos'],[/^\/v1\/indexer\/virtualTx(?:\/|$)/,'virtual-transactions'],
  [/^\/v1\/indexer\/script\/(?:un)?subscribe$/,'subscription'],[/^\/v1\/indexer\//,'indexer'],
  [/^\/v1\/tx\/submit(?:\/|$)/,'tx-submit'],[/^\/v1\/tx\/finalize(?:\/|$)/,'tx-finalize'],
  [/^\/v1\/batch\/events(?:\/|$)/,'batch-events'],[/^\/v1\/batch\//,'batch'],
  [/^\/v1\/intent(?:\/|$)/,'intent'],[/^\/v1\/pending(?:\/|$)/,'pending'],
  [/^\/vtxos?(?:\/|$)/,'vtxos'],
  [/^\/(?:v1\/)?delegate(?:\/|$)/,'delegate'],
  [/^\/swap(?:-pairs)?(?:\/|$)/,'swap'],[/^\/quote(?:\/|$)/,'quote'],
  [/\/address\/[^/]+\/utxo(?:\/|$)/,'address-utxos'],[/\/address\/[^/]+\/txs(?:\/|$)/,'address-transactions'],
  [/\/tx\/[a-f0-9]{64}\/status$/,'tx-status'],[/\/tx\/[a-f0-9]{64}\/(?:hex|raw)$/,'tx-raw'],
  [/^\/api\/fee-estimates$/,'fees'],[/^\/api\/(?:blocks\/tip|block-height|block\/)/,'chain-head'],[/^\/api\//,'chain-request'],
];
const familyRole:Record<string,string> = {
  info:'provider',vtxos:'provider','virtual-transactions':'provider',subscription:'provider',indexer:'provider','tx-submit':'provider','tx-finalize':'provider',
  'batch-events':'provider',batch:'provider',intent:'provider',pending:'provider',
  'address-utxos':'chain','address-transactions':'chain','tx-status':'chain','tx-raw':'chain',fees:'chain','chain-head':'chain','chain-request':'chain',
  delegate:'delegate',swap:'swap',quote:'swap',
};
export function endpointClassifier(base:string) {
  const aliases=new Map<string,string>(),appHost=new URL(base).host;
  const alias=(origin:string,kind:string)=>{
    const existing=aliases.get(origin);if(existing)return existing;
    if(aliases.size>=16)return 'other';
    const label=`${kind}-${aliases.size+1}`;aliases.set(origin,label);return label;
  };
  return (input:string|URL|Request) => {
    try {
      const url=new URL(typeof input==='string'?input:input instanceof URL?input.href:input.url,base);
      const socket=/^wss?:$/.test(url.protocol)&&!/^\/v1\/batch\/events/.test(url.pathname)?'socket':undefined;
      const kind=socket??families.find(([pattern])=>pattern.test(url.pathname))?.[1]??'request';
      const role=url.host===appHost?'app':socket?alias(url.origin,'relay'):familyRole[kind]??alias(url.origin,'origin');
      return `${role}/${kind}`;
    } catch { return 'unknown/request'; }
  };
}
const bytes=(value:unknown):number|undefined => typeof value==='string'?value.length:
  value instanceof ArrayBuffer||ArrayBuffer.isView(value)?value.byteLength:
  typeof Blob!=='undefined'&&value instanceof Blob?value.size:undefined;
const words=(list:string)=>new Set(list.split(' '));
const detailWords=new Map([
  ['op',words('configuration rates challenge authenticate authorize snapshot listing trade command take receipt writer execute chat changes telegram admin arbiter')],
  ['outcome',words('ok refused deadline aborted ended closed failed retry recovery amount paymentPending busy pending standing')],
  ['kind',words('accepted other')],['family',words('ordinary metadata delegate')],
  ['step',words('writer create send recovery withdrawal restore delegation inspect renew conversion recoverOrdinary unlock protect reveal configure connect discover restoreReservations retryBackups retryDelegation receiveBitcoin resumePayment prepareExits prepareTradeExit exportExits bitcoinRecovery bitcoinDispute bitcoinDisputeDelivery bitcoinDisputeState payLightning receiveLightning tradeStart reviewTrade tradeEvidence tradeChat tradeAction.pause tradeAction.resume tradeAction.discard tradeAction.publish tradeAction.match tradeAction.lock tradeAction.paid tradeAction.release tradeAction.withdraw tradeAction.cancel_early tradeAction.return_cancelled tradeAction.cancel tradeAction.decline tradeAction.retract tradeAction.refund tradeAction.dispute tradeAction.accept_ruling tradeAction.sync')],
]);
const stageNames=words('trade.acceptToMatch trade.matchToChat trade.releaseToReceipt trade.takeConfirm trade.takerChatRendered command relay.ready relay.lost service.wrap service.prepare service.verify service.request service.replyRead service.cursor session.adopt.lock session.adopt.identity session.adopt.records session.adopt session.sdk session.firstSnapshot session.connect session.discovery session.accountRecovery sdk.wallet sdk.connect sdk.discovery');
const numericDetails=words('ms ok bytes route status publishMs firstChunkMs lastChunkMs verifyMs reqBytes replyBytes frames chunks routes deferred retry events more forced queueMs runMs writeFailures');
export function safeDetail(detail?:StageDetail):StageDetail|undefined {
  if(!detail)return undefined;
  const out:StageDetail={};
  for(const [key,value] of Object.entries(detail)){
    if(typeof value==='number'&&numericDetails.has(key)&&Number.isFinite(value))out[key]=Math.round(value*100)/100;
    else if(typeof value==='boolean'&&numericDetails.has(key))out[key]=value;
    else if(typeof value==='string'&&detailWords.get(key)?.has(value))out[key]=value;
  }
  return Object.keys(out).length?out:undefined;
}
export type Slow={at:number;ms:number;key:string;detail?:StageDetail};
export type NetworkInfo={type?:string;effectiveType?:string;rttMs?:number;downlinkMbps?:number;saveData?:boolean};
type ConnectionLike={type?:string;effectiveType?:string;rtt?:number;downlink?:number;saveData?:boolean;
  addEventListener?:(type:'change',listener:()=>void)=>void;removeEventListener?:(type:'change',listener:()=>void)=>void};
export function networkInfo(info:ConnectionLike|undefined):NetworkInfo|undefined {
  if(!info)return undefined;
  return {...(info.type&&/^(bluetooth|cellular|ethernet|none|wifi|wimax|other|unknown)$/.test(info.type)?{type:info.type}:{}),
    ...(info.effectiveType&&/^(slow-2g|2g|3g|4g)$/.test(info.effectiveType)?{effectiveType:info.effectiveType}:{}),
    ...(Number.isFinite(info.rtt)&&info.rtt!==-1?{rttMs:info.rtt}:{}),...(Number.isFinite(info.downlink)&&info.downlink!==-1?{downlinkMbps:info.downlink}:{}),
    ...(typeof info.saveData==='boolean'?{saveData:info.saveData}:{})};
}

export type Recording = ReturnType<typeof record>;
export function record(seconds:number) {
  const started=performance.now(), counters=new Counters(), cleanups:(()=>void)[]=[];
  const classify=endpointClassifier(globalThis.location.href);
  const until=started+Math.min(1800,Math.max(1,seconds))*1000;
  let stopped=false, ended=0, fetchPending=0, sockets=0, droppedStages=0, droppedRequests=0;
  let frozen:ReturnType<typeof readSnapshot>|undefined;
  const capabilities={resources:false,longTasks:false,eventTiming:false,storage:false,networkInfo:false};
  const active=()=>!stopped&&performance.now()<until;
  const now=()=>performance.now();
  const windows=new Map<number,Record<string,number>>();
  const stages:Stage[]=[], requests:Stage[]=[], slow:Slow[]=[];
  const relative=(at:number)=>Math.round(Math.max(0,at-started));
  const windowOf=(at:number)=>{
    const index=Math.floor((at-started)/10000);if(index<0||index>=180)return;
    let window=windows.get(index);
    if(!window){if(windows.size>=180)return;window={};windows.set(index,window);}
    return window;
  };
  const add=(key:string,value=0,at=now())=>{if(!active())return;counters.add(key,value);
    const window=windowOf(at);if(!window)return;
    const group=key.startsWith('fetch.started:')?'fetchStarts':key.startsWith('ws.sent:')?'socketFramesSent':key.startsWith('ws.received:')?'socketFramesReceived':
      key.startsWith('ws.open:')?'socketOpens':key.startsWith('ws.error:')?'socketErrors':key.startsWith('idb.')&&key.includes('.started:')?'storageRequests':
      key==='worker.messages'?'workerMessages':key.startsWith('rpc.sent:')?'walletCommands':key==='main.longTaskMs'?'longTaskMs':
      key==='timer.lateMs'?'timerLateMs':undefined;
    if(group)window[group]=(window[group]??0)+(group==='longTaskMs'||group==='timerLateMs'?value:1);
    if(key==='timer.lateMs'){window.loopMaxLateMs=Math.max(window.loopMaxLateMs??0,value);if(value>=500)window.loopBlocked=(window.loopBlocked??0)+1;}
  };
  // A slow sample keeps the slowest operations of each kind, with its start
  // time, so a report can say what was slow and when without any content.
  const thresholds:[RegExp,number][]=[[/^fetch\./,500],[/^resource\.duration:/,1000],[/^idb\./,100],[/^ws\.(ackMs|eoseMs|connectMs|receiveGapMs):/,1000],[/^rpc\./,1000]];
  const sample=(key:string,ms:number,at:number)=>{
    if(!active())return;
    const floor=thresholds.find(([pattern])=>pattern.test(key))?.[1];if(floor===undefined||ms<floor)return;
    const entry={at:relative(at),ms:Math.round(ms),key};
    if(slow.length<slowLimit){slow.push(entry);return;}
    let smallest=0;for(let i=1;i<slow.length;i++)if(slow[i].ms<slow[smallest].ms)smallest=i;
    if(slow[smallest].ms<entry.ms)slow[smallest]=entry;
  };
  function stage({stage,at,ms,detail}:Stage){
    if(!active()||at>now()||!stageNames.has(stage))return;
    const safe=safeDetail(detail),entry:Stage={stage,at:relative(at),ms:Math.round(ms),...(safe?{detail:safe}:{})};
    const list=stage==='service.request'?requests:stages;
    if(list.length>=(list===requests?requestLimit:stageLimit)){list.shift();if(list===requests)droppedRequests++;else droppedStages++;}
    list.push(entry);
    const op=typeof safe?.op==='string'?`:${safe.op}`:'';
    add(`stage.${stage}${op}`,ms,at);
    // Numbers aggregate as sums (bytes, phase durations); words and flags as counts.
    for(const [key,value] of Object.entries(safe??{})){
      if(key==='op')continue;
      if(typeof value==='number')add(`stage.${stage}.${key}${op}`,value,at);
      else add(`stage.${stage}.${key}.${value}${op}`,1,at);
    }
    const window=windowOf(at);
    if(window){window.stages=(window.stages??0)+1;if(stage==='service.request'){window.serviceRequests=(window.serviceRequests??0)+1;if(safe?.outcome!=='ok')window.serviceNotOk=(window.serviceNotOk??0)+1;}}
  }
  function recoveryCheck(relay:string,check:RecoveryCheck){
    if(!active())return;
    const target=classify(relay),key=`recovery.${check.outcome}`;
    add(`${key}:${target}`,"elapsedMs" in check?check.elapsedMs:0);
    if("expected" in check)add(`${key}.expected:${target}`,check.expected);
    if("returned" in check)add(`${key}.returned:${target}`,check.returned);
  }
  const nativeFetch=globalThis.fetch;
  const wrappedFetch:typeof fetch=function(...args) {
    if(!active())return nativeFetch.apply(globalThis,args);
    const target=classify(args[0]),at=now();fetchPending++;add(`fetch.started:${target}`,0,at);
    // Resolve at headers, as fetch does. Never consume/clone a stream for diagnostics.
    return nativeFetch.apply(globalThis,args).then(response=>{const ms=now()-at;add(`fetch.headers.${response.status}:${target}`,ms);sample(`fetch.headers.${target}`,ms,at);return response;},error=>{
      const ms=now()-at,key=`fetch.${error?.name==='AbortError'?'aborted':'failed'}:${target}`;add(key,ms);sample(key,ms,at);throw error;
    }).finally(()=>{fetchPending--;});
  };
  globalThis.fetch=wrappedFetch;
  cleanups.push(()=>{if(globalThis.fetch===wrappedFetch)globalThis.fetch=nativeFetch;});

  const NativeSocket=globalThis.WebSocket;
  const attached=new WeakSet<WebSocket>(),listeners=new Set<()=>void>();
  type SocketState={key:string;attachedAt:number;lastAt?:number;acks:Map<string,number>;subs:Map<string,number>};
  const states=new WeakMap<WebSocket,SocketState>();
  const remember=(map:Map<string,number>,id:string,at:number,limit:number)=>{if(map.size>=limit)map.delete(map.keys().next().value!);map.set(id,at);};
  const frame=(direction:string,state:SocketState,value:unknown,at:number)=>{
    if(typeof value!=='string')return;
    const header=value.slice(0,128),target=state.key;
    const kind=/^\s*\[\s*"(EVENT|REQ|CLOSE|CLOSED|OK|NOTICE|EOSE|AUTH)"/.exec(header)?.[1];
    if(kind)add(`nostr.${direction}.${kind}:${target}`,0,at);
    if(direction==='sent'){
      const id=kind==='EVENT'&&(/"id"\s*:\s*"([a-f0-9]{64})"/.exec(header)?.[1]??/"id"\s*:\s*"([a-f0-9]{64})"/.exec(value.slice(-512))?.[1]);
      if(id)remember(state.acks,id,at,512);
      const request=/^\s*\[\s*"REQ"\s*,\s*"([^"]{1,64})"/.exec(header);if(request)remember(state.subs,request[1]!,at,256);
      return;
    }
    const ok=/^\s*\[\s*"OK"\s*,\s*"([a-f0-9]{64})"\s*,\s*(true|false)/.exec(header);
    if(ok){
      if(ok[2]==='false')add(`nostr.rejected:${target}`,0,at);
      const sent=state.acks.get(ok[1]!);if(sent!==undefined){state.acks.delete(ok[1]!);const ms=at-sent;add(`ws.ackMs:${target}`,ms,at);sample(`ws.ackMs:${target}`,ms,sent);}
    }
    const reply=/^\s*\[\s*"(EOSE|CLOSED)"\s*,\s*"([^"]{1,64})"/.exec(header);
    if(reply){
      const sent=state.subs.get(reply[2]!);state.subs.delete(reply[2]!);
      if(reply[1]==='CLOSED')add(`ws.closedByRelay:${target}`,0,at);
      if(sent!==undefined){const ms=at-sent;add(`ws.${reply[1]==='EOSE'?'eoseMs':'closedMs'}:${target}`,ms,at);sample(`ws.${reply[1]==='EOSE'?'eoseMs':'closedMs'}:${target}`,ms,sent);}
    }
  };
  const attach=(socket:WebSocket)=>{
    if(!active()||attached.has(socket))return;
    if(listeners.size>=128){add('ws.listenerLimit');return;}
    attached.add(socket);const target=classify(socket.url),at=now();sockets++;
    const state:SocketState={key:target,attachedAt:at,acks:new Map(),subs:new Map()};states.set(socket,state);
    add(`ws.attached:${target}`,0,at);
    const opened=()=>{const ms=now()-at;add(`ws.open:${target}`,ms);sample(`ws.connectMs:${target}`,ms,at);};
    const failed=()=>add(`ws.error:${target}`,0);
    const received=(event:MessageEvent)=>{
      const at=now();add(`ws.received:${target}`,0,at);
      if(state.lastAt!==undefined){const gap=at-state.lastAt;add(`ws.receiveGapMs:${target}`,gap,at);sample(`ws.receiveGapMs:${target}`,gap,state.lastAt);}
      state.lastAt=at;
      const size=bytes(event.data);if(size!==undefined)add(`ws.received.${typeof event.data==='string'?'textChars':'binaryBytes'}:${target}`,size,at);
      frame('received',state,event.data,at);
    };
    const closed=(event:CloseEvent)=>{sockets--;add(`ws.close.${event.code}:${target}`,0);add(`ws.lifetimeMs:${target}`,now()-at);};
    socket.addEventListener('open',opened);socket.addEventListener('error',failed);
    socket.addEventListener('message',received);socket.addEventListener('close',closed);
    const remove=()=>{socket.removeEventListener('open',opened);socket.removeEventListener('error',failed);socket.removeEventListener('message',received);socket.removeEventListener('close',closed);socket.removeEventListener('close',release);};
    const release=()=>{remove();listeners.delete(remove);};
    // Bound retained listener removers even with flapping connections.
    listeners.add(remove);socket.addEventListener('close',release,{once:true});
  };
  const WrappedSocket=new Proxy(NativeSocket,{construct(target,args){const socket=Reflect.construct(target,args) as WebSocket;attach(socket);return socket;}});
  const nativeSend=NativeSocket.prototype.send;
  const send:typeof nativeSend=function(this:WebSocket,data){attach(this);const result=nativeSend.call(this,data);if(active()){const at=now(),target=classify(this.url);add(`ws.sent:${target}`,0,at);const size=bytes(data);if(size!==undefined)add(`ws.sent.${typeof data==='string'?'textChars':'binaryBytes'}:${target}`,size,at);const state=states.get(this);if(state)frame('sent',state,data,at);}return result;};
  globalThis.WebSocket=WrappedSocket;NativeSocket.prototype.send=send;
  cleanups.push(()=>{if(globalThis.WebSocket===WrappedSocket)globalThis.WebSocket=NativeSocket;if(NativeSocket.prototype.send===send)NativeSocket.prototype.send=nativeSend;for(const remove of listeners)remove();listeners.clear();});

  const observers:PerformanceObserver[]=[];
  for(const type of ['resource','longtask','event']) {
    if(!globalThis.PerformanceObserver?.supportedEntryTypes.includes(type))continue;
    try {
      const observer=new PerformanceObserver(list=>{for(const entry of list.getEntries()) {
        if(!active()||entry.startTime<started)continue;
        if(type==='resource') {
          const resource=entry as PerformanceResourceTiming,key=classify(resource.name);
          add(`resource.duration:${key}`,resource.duration,resource.startTime);sample(`resource.duration:${key}`,resource.duration,resource.startTime);
          if(resource.domainLookupEnd>resource.domainLookupStart)add(`resource.dnsMs:${key}`,resource.domainLookupEnd-resource.domainLookupStart);
          if(resource.connectEnd>resource.connectStart)add(`resource.connectMs:${key}`,resource.connectEnd-resource.connectStart);
          if(resource.secureConnectionStart>0&&resource.connectEnd>=resource.secureConnectionStart)add(`resource.tlsMs:${key}`,resource.connectEnd-resource.secureConnectionStart);
          // Separate the wait for first bytes from the transfer itself: a slow
          // link shows a long body phase and a low body rate.
          if(resource.responseStart>0){add(`resource.ttfb:${key}`,resource.responseStart-resource.startTime);const body=resource.responseEnd-resource.responseStart;if(resource.responseEnd>0&&body>=0){add(`resource.bodyMs:${key}`,body);if(resource.encodedBodySize>0&&body>0)add(`resource.bodyRateBytesPerSec:${key}`,resource.encodedBodySize/body*1000);}}
          // Negotiated protocol (http1, http2, http3) explains multiplexing behaviour.
          const protocol=/^h([23])$/.exec(resource.nextHopProtocol)?.[1]??(/^http\/1/.test(resource.nextHopProtocol)?'1':undefined);
          if(protocol)add(`resource.protocol:http${protocol}:${key}`,0);
          // Zero cross-origin sizes may mean unavailable, never proof of zero traffic.
          if(resource.transferSize>0)add(`resource.transferBytes:${key}`,resource.transferSize);
        } else add(type==='event'?'interaction.durationMs':'main.longTaskMs',entry.duration);
      }});
      observer.observe(type==='event'?{type,durationThreshold:16} as PerformanceObserverInit:{type});observers.push(observer);
      if(type==='resource')capabilities.resources=true;if(type==='longtask')capabilities.longTasks=true;if(type==='event')capabilities.eventTiming=true;
    } catch { /* Capability absence is reported, not an application error. */ }
  }
  cleanups.push(()=>observers.forEach(observer=>observer.disconnect()));
  const error=()=>add('runtime.error'),rejection=()=>add('runtime.unhandledRejection');
  globalThis.addEventListener('error',error);globalThis.addEventListener('unhandledrejection',rejection);
  cleanups.push(()=>{globalThis.removeEventListener('error',error);globalThis.removeEventListener('unhandledrejection',rejection);});
  // Link quality as the browser reports it: type, round-trip estimate and
  // downlink. Sampled per window and on change; absent where unsupported.
  const connection=(globalThis as {navigator?:{connection?:ConnectionLike}}).navigator?.connection;
  if(connection){
    capabilities.networkInfo=true;
    const sampleNetwork=()=>{const info=networkInfo(connection);if(!info)return;const at=now();if(info.rttMs!==undefined)add('net.rttMs',info.rttMs,at);if(info.downlinkMbps!==undefined)add('net.downlinkMbps',info.downlinkMbps,at);if(info.effectiveType)add(`net.type.${info.effectiveType}`,0,at);};
    sampleNetwork();const changed=()=>{add('net.changed');sampleNetwork();};
    connection.addEventListener?.('change',changed);cleanups.push(()=>connection.removeEventListener?.('change',changed));
  }
  if(typeof IDBObjectStore!=='undefined') {
    capabilities.storage=true;
    const proto=IDBObjectStore.prototype;
    for(const method of ['get','getAll','getAllKeys','openCursor','openKeyCursor','count','put','add','delete','clear'] as const) {
      const original=proto[method];
      const wrapped=function(this:IDBObjectStore,...args:unknown[]) {
        const request=Reflect.apply(original,this,args) as IDBRequest;
        if(active()) {
          const store=['vtxos','contracts','intents'].includes(this.name)?this.name:'other',at=now();
          add(`idb.${method}.started:${store}`,0,at);
          // Rows materialized, not only requests: a cheap read can still
          // decode thousands of records.
          request.addEventListener('success',()=>{
            const ms=now()-at,key=`idb.${method}.success:${store}`;add(key,ms);sample(key,ms,at);
            const result=request.result;let rows=0;
            if(method==='get')rows=result===undefined?0:1;
            else if(method==='getAll'||method==='getAllKeys')rows=Array.isArray(result)?result.length:0;
            else if(method==='count')rows=Number(result)||0;
            else if(method==='openCursor'||method==='openKeyCursor')rows=result?1:0;
            else rows=1;
            if(rows)add(`idb.rows:${method}:${store}`,rows);
          },{once:false});
          request.addEventListener('error',()=>{const ms=now()-at;add(`idb.${method}.error:${store}`,ms);sample(`idb.${method}.error:${store}`,ms,at);},{once:true});
        }
        return request;
      };
      Object.defineProperty(proto,method,{...Object.getOwnPropertyDescriptor(proto,method),value:wrapped});
      cleanups.push(()=>{if(proto[method]===wrapped)Object.defineProperty(proto,method,{...Object.getOwnPropertyDescriptor(proto,method),value:original});});
    }
  }
  let last=now();
  const timer=setInterval(()=>{const at=now();add('timer.lateMs',Math.max(0,at-last-1000));last=at;if(at>=until)stop();},1000);
  cleanups.push(()=>clearInterval(timer));
  function readSnapshot() {return {startedAtUnixMs:Math.round(performance.timeOrigin+started),durationMs:Math.round((ended||now())-started),stopped,capabilities:{...capabilities},
    hardwareConcurrency:globalThis.navigator?.hardwareConcurrency,network:networkInfo(connection),fetchPending,attachedSockets:sockets,
    ...counters.snapshot(),stages:[...stages],requests:[...requests],droppedStages,droppedRequests,slow:[...slow].sort((a,b)=>b.ms-a.ms),
    windows:[...windows].sort((a,b)=>a[0]-b[0]).map(([index,values])=>({fromMs:index*10000,...values}))};}
  function snapshot() {return frozen?structuredClone(frozen):readSnapshot();}
  function stop() {if(!stopped){ended=now();stopped=true;for(const cleanup of cleanups)cleanup();frozen=readSnapshot();}return snapshot();}
  return {add,recoveryCheck,stage,snapshot,stop};
}
