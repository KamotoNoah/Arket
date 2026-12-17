import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Counters,endpointClassifier,rowLimit,safeDetail} from './recorder';

test('endpoint attribution reports roles and path families, never hosts, dynamic paths, credentials or queries',()=>{
  const classify=endpointClassifier('http://127.0.0.1:8195/');
  const secret='secret-canary-wallet-value';
  const cases=[
    new Request(`https://mutinynet.arkade.sh/v1/vtxos?script=${secret}`),
    `wss://name:${secret}@relay.ditto.pub/${secret}?token=${secret}`,
    `https://${secret}.example/${secret}`,
    `http://127.0.0.1:8195/private/${secret}`,
    `https://mempool.mutinynet.arkade.sh/api/tx/${'a'.repeat(64)}/status`,
    `ws://127.0.0.1:8195/relay?${secret}`,
    'https://mutinynet.arkade.sh/v1/tx/submit',
    'https://example.org/api/address/bc1qxyz/utxo',
    'https://example.org/swap/arkade/lightning',
    'wss://relay.primal.net',
    `https://executor.invalid/v1/delegation?address=${secret}`,
  ];
  const results=cases.map(classify);
  assert.deepEqual(results,['provider/vtxos','relay-1/socket','origin-2/request','app/request','chain/tx-status','app/socket','provider/tx-submit','chain/address-utxos','swap/swap','relay-3/socket','executor/delegation']);
  const serialized=JSON.stringify(results);
  assert.ok(!serialized.includes(secret));
  assert.ok(!/arkade|ditto|primal|mempool|127\.0\.0\.1|example/.test(serialized),'no host name reaches a row key');
  for(let i=0;i<1000;i++)classify(`https://host${i}.example`);
  assert.equal(classify('https://overflow.example'),'other/request');
});

test('stage details keep numbers, flags and closed words, and drop anything that could be an address or identifier',()=>{
  assert.deepEqual(safeDetail({op:'trade',ms:12.345,ok:true,bytes:4096}),{op:'trade',ms:12.35,ok:true,bytes:4096});
  assert.deepEqual(safeDetail({url:'https://example.org/x',path:'/relay',actor:'a'.repeat(64),command:'3f2504e0-4f89-11d3-9a0c-0305e82c3301',text:'Trade service could not be reached',long:'a'.repeat(60),ip:'192.168.100.25',op:'private.example',step:'tenant.example',outcome:'secretword','private.example':123}),undefined);
  assert.equal(safeDetail({}),undefined);
  assert.deepEqual(safeDetail({outcome:'deadline',step:'tradeAction.publish',name:'word-dash_1.x'}),{outcome:'deadline',step:'tradeAction.publish'});
});

test('bounded aggregate counters retain totals and detached snapshots',()=>{
  const counters=new Counters();
  for(const time of [1,30,120,22000])counters.add('fetch',time);
  const first=counters.snapshot();
  assert.equal(first.rows.fetch.count,4);assert.equal(first.rows.fetch.total,22151);
  assert.deepEqual(first.rows.fetch.histogram,[1,1,0,1,0,0,0,0,1]);
  first.rows.fetch.histogram[0]=99;
  assert.equal(counters.snapshot().rows.fetch.histogram[0],1);
  for(let i=0;i<10000;i++)counters.add(`key${i}`);
  const full=counters.snapshot();assert.equal(Object.keys(full.rows).length,rowLimit);assert.equal(full.overflow,10001-rowLimit);
  counters.add('fetch',NaN);counters.add('fetch',-1);assert.equal(counters.snapshot().rows.fetch.count,4);
});
