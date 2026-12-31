// Check metadata only. Candidate code never runs or replaces a pinned dependency.
import {appendFileSync, readFileSync} from 'node:fs';
import semver from 'semver';
import {inspectNostr} from './nostr-upstream.mjs';
import {checkSolver} from './solver-watch.mjs';

const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url)));

async function getJSON(url, options) {
  const response = await fetch(url, {...options, signal: AbortSignal.timeout(45000)});
  if (!response.ok) throw Error(`${url} returned HTTP ${response.status}`);
  return response.json();
}

// Only validated identifiers can enter the Markdown report.
function version(value) {
  if (!semver.valid(value) || !/^[v0-9][0-9A-Za-z.+-]*$/.test(value))
    throw Error('Invalid dependency version');
  return value;
}

async function advisories(get, queries) {
  const {results} = await get('https://api.osv.dev/v1/querybatch', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({queries}),
  });
  if (!Array.isArray(results) || results.length !== queries.length) throw Error('Incomplete OSV results');
  return results.flatMap(({vulns = [], next_page_token}, index) => {
    const ids = vulns.map(({id}) => {
      if (typeof id !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(id)) throw Error('Invalid OSV ID');
      return `[${id}](https://osv.dev/vulnerability/${id})`;
    }).sort();
    if (!ids.length && !next_page_token) return [];
    const query = queries[index];
    const more = ids.length > 10 || next_page_token ? ' (additional advisories available)' : '';
    return [`Review OSV advisories for ${query.package.name} ${query.version} — ${ids.slice(0, 10).join(', ')}${more}.`];
  });
}

function compatibleUpgrades(current, pinned, latest, registry) {
  // The newest stable release may already be a major ahead of the generator.
  const stable = Object.keys(registry.versions).filter(v =>
    semver.valid(v) && !semver.prerelease(v) && !registry.versions[v].deprecated);
  if (!stable.length) throw Error('Missing stable TypeScript releases');
  const findings = [];
  const generators = semver.gt(version(latest.version), pinned.version) ? [pinned, latest] : [pinned];
  const seen = new Set();
  for (const generator of generators) {
    const peer = generator.peerDependencies?.typescript;
    const name = 'openapi-typescript ' + generator.version;
    if (!peer || !semver.validRange(peer)) {
      findings.push(`Check ${name} manually. Its TypeScript peer range is missing or invalid.`);
      continue;
    }
    if (generator === pinned && !semver.satisfies(current, peer))
      findings.push(`The pinned ${name} does not support TypeScript ${current}.`);
    const candidate = semver.maxSatisfying(stable, peer);
    if (candidate && semver.major(candidate) > semver.major(current) && !seen.has(candidate)) {
      findings.push(`Test TypeScript ${version(candidate)} with ${name} before updating the pinned versions.`);
      seen.add(candidate);
    }
  }
  return findings;
}

export async function watch({
  pin = read('../patches/nostr-subscription.json').version,
  packages = read('../package-lock.json').packages,
  get = getJSON, inspect = inspectNostr, solver = checkSolver,
} = {}) {
  const generator = packages['node_modules/openapi-typescript'];
  const ts = version(packages['node_modules/typescript'].version);
  const [upstream, latest, registry, findings, mainnet, mutinynet] = await Promise.all([
    get('https://proxy.golang.org/fiatjaf.com/nostr/@latest'),
    get('https://registry.npmjs.org/openapi-typescript/latest'),
    get('https://registry.npmjs.org/typescript', {headers: {Accept: 'application/vnd.npm.install-v1+json'}}),
    advisories(get, [
      {package: {ecosystem: 'Go', name: 'fiatjaf.com/nostr'}, version: version(pin).slice(1)},
      {package: {ecosystem: 'npm', name: 'typescript'}, version: ts},
      {package: {ecosystem: 'npm', name: 'openapi-typescript'}, version: version(generator.version)},
    ]),
    solver('bitcoin'), solver('mutinynet'),
  ]);
  if (semver.gt(version(upstream.Version), pin)) {
    const {status} = inspect(upstream.Version);
    if (!['applies', 'already-applied', 'needs-rebase'].includes(status)) throw Error('Unexpected patch status');
    findings.push(`Review fiatjaf.com/nostr ${pin} → ${upstream.Version}. Subscription patch status — ${status}.`);
  }
  findings.push(...compatibleUpgrades(ts, generator, latest, registry), ...mainnet, ...mutinynet);
  return findings;
}

if (import.meta.main) {
  const findings = await watch();
  const report = findings.map(line => '- ' + line).join('\n');
  const summary = report || 'No actionable updates or OSV advisories for the watched pins.';
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, '## Dependency watch\n\n' + summary + '\n');
  // An explicit JSON empty string is a successful scan with no findings.
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, 'report=' + JSON.stringify(report) + '\n');
}
