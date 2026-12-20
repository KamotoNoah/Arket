// Explicit maintainer check. Never build or run a candidate module.
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {treeHash, verifyNostr} from './prepare-nostr.mjs';

const modulePath = 'fiatjaf.com/nostr';

function patchStatus(options) {
  function applies(...flags) {
    const result = spawnSync('git', ['apply', '--check', '--whitespace=error-all', ...flags], options);
    if (result.error) throw result.error;
    if (result.status === 1) return false;
    if (result.status !== 0) throw Error('git apply failed: ' + result.stderr);
    return true;
  }
  if (applies()) return 'applies';
  // Upstream may include the production fix without our regression test.
  if (applies('--reverse', '--include=subscription.go')) return 'already-applied';
  return 'needs-rebase';
}

export function inspectNostr(version) {
  const {pin, patch, files} = verifyNostr();
  version ??= pin.version;
  if (!/^v\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+incompatible)?$/.test(version))
    throw Error('Expected an exact Go module version.');
  const temp = mkdtempSync(join(tmpdir(), 'arket-nostr-'));
  try {
    // A disposable module cache forces Go to recompute h1 from the downloaded zip.
    const env = {...process.env, GOWORK: 'off', GOTOOLCHAIN: 'local', GOMODCACHE: temp};
    const raw = execFileSync('go', ['mod', 'download', '-modcacherw', '-json', modulePath + '@' + version],
      {cwd: temp, env, encoding: 'utf8'});
    const mod = JSON.parse(raw);
    if (mod.Path !== modulePath || mod.Version !== version || !mod.Sum || !mod.Dir)
      throw Error('Unexpected Go module download result.');
    const options = {cwd: mod.Dir, input: patch, env: {...env, GIT_CEILING_DIRECTORIES: temp}};
    if (version !== pin.version)
      return {version, source: mod.Sum, status: patchStatus(options)};

    if (mod.Sum !== pin.source) throw Error('Nostr client upstream checksum mismatch.');
    execFileSync('git', ['apply', '--whitespace=error-all'], options);
    if (treeHash(mod.Dir) !== pin.tree) throw Error('Patched Nostr upstream tree checksum mismatch.');
    if (treeHash(mod.Dir, files) !== pin.subset) throw Error('Local Nostr files differ from patched upstream.');
    return {version, source: mod.Sum, status: 'verified'};
  } finally {
    rmSync(temp, {recursive: true, force: true});
  }
}

if (import.meta.main) {
  if (process.argv.length > 3) throw Error('Usage: node scripts/nostr-upstream.mjs [version]');
  console.log(JSON.stringify(inspectNostr(process.argv[2])));
}
