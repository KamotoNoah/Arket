import {test,type TestContext} from "node:test";
import assert from "node:assert/strict";
import {configureEventSource,RestOperatorProvider,type OperatorProvider} from "@arkade-os/sdk";
import {PinnedArkProvider,walletNetwork} from "./ark";
import {FinancialPending} from "./types";

function fixture(t:TestContext){
  const sources:{target:EventTarget;closed:boolean}[]=[];
  let controller=new AbortController(),registrations=0;
  configureEventSource(()=>{
    const source={target:new EventTarget(),closed:false},round=controller;sources.push(source);
    source.target.addEventListener("error",()=>round.abort());
    return {addEventListener:(type,listener)=>source.target.addEventListener(type,listener as EventListener),
      removeEventListener:(type,listener)=>source.target.removeEventListener(type,listener as EventListener),close:()=>{source.closed=true;}};
  });
  const provider=new PinnedArkProvider({url:"https://fixture.invalid",signer:walletNetwork.signer},()=>undefined,"fixture");
  const raw=new RestOperatorProvider("https://fixture.invalid");
  const board={active:()=>true,provider:{
    getEventStream:(signal:AbortSignal,topics:string[])=>raw.getEventStream(AbortSignal.any([signal,controller.signal]),topics),
    async registerIntent(){registrations++;return "exact-intent";}}};
  provider.maintenance=board as unknown as NonNullable<typeof provider.maintenance>;
  const signal=new AbortController();
  t.after(()=>{signal.abort();controller.abort();configureEventSource(undefined);});
  return {provider,board,sources,signal,
    intent:{} as Parameters<OperatorProvider["registerIntent"]>[0],
    open:()=>provider.getEventStream(signal.signal,[]),
    event:(index:number,value:unknown)=>sources[index].target.dispatchEvent(new MessageEvent("message",{data:JSON.stringify(value)})),
    disconnect:(index:number)=>sources[index].target.dispatchEvent(new Event("error")),
    replace:()=>{controller=new AbortController();},get aborted(){return controller.signal.aborted;},get registrations(){return registrations;}};
}

test("inactive maintenance cannot open a batch stream or register an intent",async t=>{
  const f=fixture(t);
  f.board.active=()=>false;
  assert.throws(f.open,/batch settlement is disabled/);
  await assert.rejects(f.provider.registerIntent(f.intent),/batch settlement is disabled/);
  assert.equal(f.sources.length,0);
  assert.equal(f.registrations,0);
});

test("batch registration waits for the public SDK stream_started event on the same connection",async t=>{
  const f=fixture(t),stream=f.open(),first=stream.next();
  const registration=f.provider.registerIntent(f.intent);await Promise.resolve();
  assert.equal(f.registrations,0);
  f.event(0,{streamStarted:{id:"ready"}});
  assert.equal(await registration,"exact-intent");assert.equal((await first).value?.type,"stream_started");
  assert.equal(f.sources.length,1);assert.equal(f.registrations,1);
  await stream.return(undefined);assert.equal(f.sources[0].closed,true);
});

test("unavailable initial batch stream creates no registration or retry",async t=>{
  const f=fixture(t),stream=f.open(),first=stream.next().catch(()=>{});
  const registration=assert.rejects(f.provider.registerIntent(f.intent),/Nothing was submitted/);
  f.disconnect(0);await registration;await first;
  assert.equal(f.registrations,0);assert.equal(f.sources.length,1);assert.equal(f.aborted,true);
});

test("initial batch readiness is bounded without lengthening the settlement deadline",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const f=fixture(t),stream=f.open(),first=stream.next().catch(()=>{});
  const registration=assert.rejects(f.provider.registerIntent(f.intent),/could not open/);
  t.mock.timers.tick(10000);await registration;f.signal.abort();await first;
  assert.equal(f.registrations,0);
});

test("disconnect during backup invalidates the batch even while SDK iteration is paused",async t=>{
  const f=fixture(t),stream=f.open(),first=stream.next();
  f.event(0,{streamStarted:{id:"ready"}});await first;
  let release!:()=>void,entered!:()=>void,effects=0;
  const held=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
  f.board.provider.registerIntent=async()=>{entered();await held;if(f.aborted)throw new Error("authority changed");effects++;return "intent";};
  const registration=assert.rejects(f.provider.registerIntent(f.intent),/authority changed/);await started;
  f.disconnect(0);assert.equal(f.aborted,true);release();await registration;
  assert.equal(effects,0);assert.equal(f.sources.length,1);await stream.return(undefined);
});

test("mid-round disconnect reports uncertainty without replaying the SDK stream",async t=>{
  const f=fixture(t),stream=f.open(),first=stream.next();
  f.event(0,{streamStarted:{id:"ready"}});await first;await f.provider.registerIntent(f.intent);
  const next=assert.rejects(stream.next(),error=>error instanceof FinancialPending&&/exact outcome/.test(error.message));
  f.disconnect(0);await next;assert.equal(f.sources.length,1);assert.equal(f.registrations,1);
});

test("old stream callbacks cannot abort a replacement round",async t=>{
  const f=fixture(t),old=f.open(),oldFirst=old.next();f.event(0,{streamStarted:{id:"old"}});await oldFirst;
  f.replace();const next=f.open(),nextFirst=next.next();f.event(1,{streamStarted:{id:"new"}});await nextFirst;
  f.disconnect(0);await old.return(undefined);assert.equal(f.aborted,false);
  assert.equal(await f.provider.registerIntent(f.intent),"exact-intent");await next.return(undefined);
});
