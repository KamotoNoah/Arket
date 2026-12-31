import assert from 'node:assert/strict';
import test from 'node:test';
import {watch} from './dependency-watch.mjs';
import {checkSolver} from './solver-watch.mjs';
import mainnet from '../web/src/wallet/mainnet-solver.json' with {type: 'json'};

const pin = 'v0.0.0-20261215190139-4872f4e99036';
const newer = 'v0.0.0-20261218234439-c102cd5491ff';

function scan({
  upstream = pin, inspect = () => assert.fail('Unexpected module download'), solver = async () => [],
  peer = '^5.x', latestPeer = '^5.x', results = [{}, {}, {}],
} = {}) {
  const generator = (version, typescript) => ({version, peerDependencies: {typescript}});
  return watch({
    pin, inspect, solver,
    packages: {
      'node_modules/openapi-typescript': generator('7.13.0', peer),
      'node_modules/typescript': {version: '5.9.3'},
    },
    get: async (url, options) => {
      switch (url) {
        case 'https://proxy.golang.org/fiatjaf.com/nostr/@latest':
          return {Version: upstream};
        case 'https://registry.npmjs.org/openapi-typescript/latest':
          return generator('7.14.0', latestPeer);
        case 'https://registry.npmjs.org/typescript':
          return {versions: {
            '5.9.3': {}, '6.0.0': {}, '6.0.1': {}, '6.0.2': {deprecated: 'withdrawn'},
            '7.0.2': {}, '8.0.0-beta.1': {},
          }};
        case 'https://api.osv.dev/v1/querybatch':
          assert.equal(options.method, 'POST');
          assert.deepEqual(JSON.parse(options.body).queries, [
            {package: {ecosystem: 'Go', name: 'fiatjaf.com/nostr'}, version: pin.slice(1)},
            {package: {ecosystem: 'npm', name: 'typescript'}, version: '5.9.3'},
            {package: {ecosystem: 'npm', name: 'openapi-typescript'}, version: '7.13.0'},
          ]);
          return {results};
        default:
          assert.fail(url);
      }
    },
  });
}

test('no issue for incompatible TypeScript releases or an equal or older Nostr revision', async () => {
  assert.deepEqual(await scan(), []);
  assert.deepEqual(await scan({upstream: 'v0.0.0-20260101000000-c102cd5491ff'}), []);
});

test('detect the newest compatible stable TypeScript major for each generator', async () => {
  const [upgrade] = await scan({latestPeer: '^5 || ^6'});
  assert.match(upgrade, /TypeScript 6\.0\.1 with openapi-typescript 7\.14\.0/);
  const current = await scan({peer: '>=5 <8', latestPeer: '>=5'});
  assert.equal(current.length, 1);
  assert.match(current[0], /TypeScript 7\.0\.2 with openapi-typescript 7\.13\.0/);
});

test('a newer revision requires review regardless of how the patch applies', async () => {
  for (const status of ['applies', 'already-applied', 'needs-rebase']) {
    const [finding] = await scan({upstream: newer, inspect(version) {
      assert.equal(version, newer);
      return {status};
    }});
    assert.ok(finding.includes(newer) && finding.includes(status));
  }
});

test('advisories are associated with the installed versions even while upgrades are blocked', async () => {
  const advisory = id => ({vulns: [{id}]});
  const findings = await scan({results: [advisory('GO-2026-1234'), {}, advisory('GHSA-1234')]});
  assert.match(findings[0], /fiatjaf.com\/nostr 0\.0\.0-.*GO-2026-1234/);
  assert.match(findings[1], /openapi-typescript 7\.13\.0.*GHSA-1234/);
});

test('reject missing results and untrusted Markdown', async () => {
  await assert.rejects(scan({results: []}), /Incomplete OSV/);
  await assert.rejects(scan({results: [{}, {vulns: [{id: 'x](bad)\n@someone'}]}, {}]}), /Invalid OSV/);
  await assert.rejects(scan({upstream: newer + '\n@someone'}), /Invalid dependency version/);
});

function solverCheck({network = 'bitcoin', card = mainnet, author = mainnet.discovery_pubkey,
  markets = [], unavailable = false} = {}) {
  return checkSolver(network, {
    readIndex: async () => ({ok: true, index: {markets, generated_at: Math.floor(Date.now() / 1000)}}),
    transport: ({relays}) => ({async discover(context) {
      assert.deepEqual(relays, ['wss://nostr.arkade.sh']);
      assert.equal(context.network, network);
      if (unavailable) throw Error('upstream @untrusted');
      return {cards: [{pubkey: author, card}]};
    }}),
  });
}

test('weekly scan reports only reviewed Lightning routes and signed cards for each network', async () => {
  assert.deepEqual(await solverCheck(), []);
  const tampered = structuredClone(mainnet);
  tampered.markets[0].fee_bps++;
  for (const options of [{card: tampered}, {author: '00'.repeat(32)}, {card: null}])
    assert.match((await solverCheck(options))[0], /no fresh valid card/);
  const findings = await scan({solver: network => solverCheck({network, unavailable: true, markets: mainnet.markets})});
  assert.match(findings.join(' '), /Mainnet Lightning solver relay unavailable/);
  assert.match(findings.join(' '), /Mutinynet Lightning solver relay unavailable/);
  assert.match(findings.join(' '), /Review Mainnet Lightning routes/);
  assert.match(findings.join(' '), /Review Mutinynet Lightning routes/);
  assert.doesNotMatch(findings.join(' '), /@untrusted/);
});
