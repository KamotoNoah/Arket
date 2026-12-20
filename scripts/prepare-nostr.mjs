// Installation is offline. Only nostr-upstream.mjs fetches the original module.
import {createHash} from 'node:crypto';
import {lstatSync, readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const source = join(repo, 'server/third_party/nostr');

function* sourceFiles(root, prefix = '') {
  for (const name of readdirSync(join(root, prefix)).sort()) {
    const relative = prefix + name;
    const stat = lstatSync(join(root, relative));
    if (stat.isDirectory()) yield* sourceFiles(root, relative + '/');
    else if (stat.isFile()) yield relative;
    else throw Error('Unexpected Nostr source entry: ' + relative);
  }
}

export function treeHash(root, files = sourceFiles(root)) {
  const hash = createHash('sha256');
  for (const file of files)
    hash.update(file + '\0').update(readFileSync(join(root, file))).update('\0');
  return hash.digest('hex');
}

export function verifyNostr() {
  const pin = JSON.parse(readFileSync(join(repo, 'patches/nostr-subscription.json')));
  const patch = readFileSync(join(repo, 'patches/nostr-subscription.patch'));
  if (createHash('sha256').update(patch).digest('hex') !== pin.patch)
    throw Error('Nostr client patch checksum mismatch.');
  const manifest = readFileSync(join(repo, 'server/go.mod'), 'utf8').split('\n').map(line => line.trim());
  if (!manifest.includes('fiatjaf.com/nostr ' + pin.version) ||
      !manifest.includes('replace fiatjaf.com/nostr => ./third_party/nostr'))
    throw Error('Nostr client module pin mismatch.');
  const files = [...sourceFiles(source)];
  if (treeHash(source, files) !== pin.subset) throw Error('Patched Nostr client source checksum mismatch.');
  return {pin, patch, files};
}

if (import.meta.main) {
  verifyNostr();
  console.log('Pinned Nostr client and subscription fix verified.');
}
