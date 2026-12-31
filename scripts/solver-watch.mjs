import {isDeepStrictEqual} from 'node:util';
import {
  cardErrors, fetchIndex, indexMarketFromCard, isIndexStale, marketLegAssetId,
  nostrCardTransport, registryIndexUrl, verifyCardSig,
} from '@arkade-os/solver-discovery';
import mainnet from '../web/src/wallet/mainnet-solver.json' with {type: 'json'};

// Mutinynet follows the SDK registry at runtime. Keep the review baseline here
// so neither a second card nor a second discovery request ships in the wallet.
const mutinynet = {
  name: 'ln-solver-mutinynet',
  discovery_pubkey: '3f831510a6d7678d0c90d7d6fbc4057720517e2e30681ef4c87cc57aaf57e8d5',
  transports: {nostr: {relays: ['wss://nostr.arkade.sh']}},
  markets: [{
    base_asset: {id: 'arkade:mutinynet/slip44:1', name: 'Bitcoin', ticker: 'BTC', decimals: 8},
    quote_asset: {id: 'bolt11:mutinynet/slip44:1', name: 'Bitcoin', ticker: 'BTC', decimals: 8},
    fee_bps: 30, fee_flat: '50',
    min_base_amount: '330', max_base_amount: '5000000',
    min_quote_amount: '330', max_quote_amount: '5000000',
  }],
};

function lightning(markets, network) {
  const btc = network === 'bitcoin' ? 'bitcoin/slip44:0' : 'mutinynet/slip44:1';
  return markets.filter(m => marketLegAssetId(m, 'base', network) === 'arkade:' + btc &&
    marketLegAssetId(m, 'quote', network) === 'bolt11:' + btc);
}

export async function checkSolver(network, {readIndex = fetchIndex, transport = nostrCardTransport} = {}) {
  const pin = network === 'bitcoin' ? mainnet : mutinynet;
  const label = network === 'bitcoin' ? 'Mainnet' : 'Mutinynet';
  const [market] = lightning(pin.markets, network);
  if (!market || (pin === mainnet && (cardErrors(pin, network).length || !verifyCardSig(pin))))
    throw Error('Invalid reviewed Lightning solver configuration');

  // Only contact reviewed relays. The SDK checks event signatures, freshness
  // and network tags. The enclosed card must also verify under the same key.
  const reader = transport({relays: pin.transports.nostr.relays, timeoutMs: 15000});
  const [registry, result] = await Promise.all([
    readIndex(registryIndexUrl(network), {network}),
    reader.discover({network, now: Math.floor(Date.now() / 1000)}).catch(() => undefined),
  ]);
  const findings = [];
  const card = result?.cards.find(entry => entry.pubkey === pin.discovery_pubkey)?.card;
  if (!result) findings.push(`${label} Lightning solver relay unavailable. Recheck the signed card.`);
  else if (!card?.markets || card.discovery_pubkey !== pin.discovery_pubkey ||
    cardErrors(card, network).length || !verifyCardSig(card))
    findings.push(`${label} Lightning solver has no fresh valid card from the reviewed signer.`);
  else if (card.name !== pin.name || !isDeepStrictEqual(card.transports, pin.transports) ||
    !isDeepStrictEqual(lightning(card.markets, network), [market]))
    findings.push(`Review ${label} Lightning solver identity, relays, fees and limits against its signed card.`);

  if (!registry.ok || isIndexStale(registry.index))
    findings.push(`${label} solver registry is unavailable, invalid or stale.`);
  else {
    // The mainnet registry has no Lightning route. The bundle supplies it.
    const expected = pin === mainnet ? [] : [indexMarketFromCard(pin, market).market];
    const listed = registry.index.solvers?.some(s => s.name === pin.name &&
      s.discovery_pubkey === pin.discovery_pubkey && isDeepStrictEqual(s.transports, pin.transports));
    if ((pin === mutinynet && !listed) || !isDeepStrictEqual(lightning(registry.index.markets, network), expected))
      findings.push(`Review ${label} Lightning routes in the SDK solver registry.`);
  }
  return findings;
}
