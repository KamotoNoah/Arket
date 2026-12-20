import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {zipSync} from 'fflate';
import {verifyNostr} from './prepare-nostr.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));

test('postinstall verifies the patched Nostr source without Go or Git', () => {
  const output = execFileSync(process.execPath, ['scripts/prepare-nostr.mjs'],
    {cwd: repo, env: {...process.env, PATH: ''}, encoding: 'utf8'});
  assert.match(output, /subscription fix verified/);
});

test('audit distinguishes a clean patch, the upstream fix and a conflict without trusting a changed pin', t => {
  const temp = mkdtempSync(join(tmpdir(), 'arket-nostr-test-'));
  t.after(() => rmSync(temp, {recursive: true, force: true}));
  const {pin, patch} = verifyNostr();
  const patched = readFileSync(join(repo, 'server/third_party/nostr/subscription.go'));
  writeFileSync(join(temp, 'subscription.go'), patched);
  execFileSync('git', ['apply', '--reverse', '--include=subscription.go'], {cwd: temp, input: patch});
  const unpatched = readFileSync(join(temp, 'subscription.go'));

  // Use Go's actual download and checksum implementation with a tiny local proxy.
  const module = 'fiatjaf.com/nostr';
  const proxy = join(temp, module, '@v');
  mkdirSync(proxy, {recursive: true});
  function inspect(version, subscription) {
    const mod = Buffer.from('module ' + module + '\n\ngo 1.22\n');
    const prefix = module + '@' + version + '/';
    writeFileSync(join(proxy, version + '.mod'), mod);
    writeFileSync(join(proxy, version + '.info'), JSON.stringify({Version: version}));
    writeFileSync(join(proxy, version + '.zip'), zipSync({
      [prefix + 'go.mod']: mod,
      [prefix + 'subscription.go']: subscription,
    }));
    const env = {...process.env, GOPROXY: pathToFileURL(temp).href, GOSUMDB: 'off', GONOPROXY: 'none'};
    const raw = execFileSync(process.execPath, ['scripts/nostr-upstream.mjs', version],
      {cwd: repo, env, stdio: 'pipe'});
    const result = JSON.parse(raw);
    assert.equal(result.version, version);
    assert.match(result.source, /^h1:/);
    return result.status;
  }
  assert.equal(inspect('v0.1.0', unpatched), 'applies');
  assert.equal(inspect('v0.2.0', patched), 'already-applied');
  assert.equal(inspect('v0.3.0', Buffer.from('package nostr\n')), 'needs-rebase');
  assert.throws(() => inspect(pin.version, unpatched), /upstream checksum mismatch/);
});
