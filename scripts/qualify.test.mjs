// Exercise promotion and failure handling with a disposable Git history and a
// tiny deterministic package. The full suite provides the financial evidence.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

test('release qualification uses committed input, publishes hashes, and revokes a failed rerun', t => {
  const tmp=mkdtempSync(join(tmpdir(),'arket-qualify-'));
  t.after(()=>rmSync(tmp,{recursive:true,force:true}));
  const cwd=join(tmp,'repo'), artifacts=join(tmp,'artifacts');
  mkdirSync(join(cwd,'scripts'),{recursive:true});
  mkdirSync(artifacts);
  const env={...process.env, ARKET_ARTIFACTS:artifacts, ARKET_ARTIFACT_MOUNT:'',
    ARKET_CI_PREVIEW:'/external/preview',ARKET_TEST_WEB_ROOT:'/external',ARKET_UI_REVIEW:'1',
    ARKET_TEST_CLOCK_OFFSET:'99',ARKET_RELEASE_PROFILES:'fixture'};
  const run=(command,args)=>execFileSync(command,args,{cwd,env,encoding:'utf8',stdio:'pipe'});
  const git=(...args)=>run('git',args).trim();
  for (const name of ['artifact-root.mjs','qualify.sh']) {
    copyFileSync(new URL(name,import.meta.url),join(cwd,'scripts',name));
  }
  writeFileSync(join(cwd,'scripts/prepare-regtest.sh'),'echo /unused\n');
  writeFileSync(join(cwd,'package.json'),'{"name":"fixture","version":"1.0.0"}');
  run('npm',['install','--package-lock-only','--ignore-scripts','--no-audit','--no-fund']);
  writeFileSync(join(cwd,'scripts/check.sh'),`#!/usr/bin/env bash
set -eu
test ! -e "$ARKET_ARTIFACTS/inject-failure"
test -z "\${ARKET_CI_PREVIEW+x}\${ARKET_TEST_WEB_ROOT-}\${ARKET_UI_REVIEW-}\${ARKET_TEST_CLOCK_OFFSET-}"
test "$ARKET_RELEASE_PROFILES" = fixture
mkdir -p .local
cp payload .local/arket-fixture.tar.gz
(cd .local && sha256sum arket-fixture.tar.gz > arket-fixture.tar.gz.sha256)
`,{mode:0o755});
  writeFileSync(join(cwd,'payload'),'committed');
  git('init','-q');
  git('add','.');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture');
  const commit=git('rev-parse','HEAD');
  writeFileSync(join(cwd,'payload'),'working copy');
  // A local helper must not affect qualification of the committed code.
  writeFileSync(join(cwd,'scripts/prepare-regtest.sh'),'exit 1\n');
  run('bash',['scripts/qualify.sh',commit]);
  const published=join(artifacts,'qualification',commit);
  assert.equal(readFileSync(join(published,'COMMIT'),'utf8').trim(),commit);
  assert.equal(readFileSync(join(published,'arket-fixture.tar.gz'),'utf8'),'committed');
  execFileSync('sha256sum',['--check','SHA256SUMS'],{cwd:published});
  writeFileSync(join(artifacts,'inject-failure'),'1');
  assert.throws(()=>run('bash',['scripts/qualify.sh',commit]));
  assert.equal(existsSync(published),false);
  assert.equal(readFileSync(join(cwd,'payload'),'utf8'),'working copy');
  assert.equal(git('worktree','list','--porcelain').split('\n').filter(line=>line.startsWith('worktree ')).length,1);
});

function verifierFixture(t) {
  const cwd=mkdtempSync(join(tmpdir(),'arket-verifier-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const env={...process.env, ARKET_ARTIFACTS:cwd, ARKET_ARTIFACT_MOUNT:''};
  const build=(source=cwd)=>execFileSync('bash',['scripts/build-exit.sh'],{cwd:source,env,stdio:'pipe'});
  const write=(name,body)=>writeFileSync(join(cwd,name),body,{mode:0o755});
  const read=name=>readFileSync(join(cwd,name),'utf8');
  mkdirSync(join(cwd,'scripts'));
  for(const name of ['artifact-root.mjs','build-exit.sh'])
    copyFileSync(new URL(name,import.meta.url),join(cwd,'scripts',name));

  // Use a local compiler fixture. The full suite builds the real verifier.
  const version=read('scripts/build-exit.sh').match(/^version=(.*)$/m)[1];
  const arch=execFileSync('go',['env','GOHOSTARCH'],{cwd,env,encoding:'utf8'}).trim();
  const tools='toolchains/tinygo'+version+'.linux-'+arch;
  for(const dir of [tools+'/bin',tools+'/targets','server/internal/bitcoin','server/internal/deployment','server/internal/store'])
    mkdirSync(join(cwd,dir),{recursive:true});
  write('server/go.mod','module arket/server\n');
  write('server/go.sum','');
  write('server/internal/bitcoin/exit.go','first');
  write(tools+'/targets/wasm_exec.js','runtime');
  write(tools+'/bin/tinygo',`#!/bin/bash
set -eu
if [[ $1 == version ]]; then echo fixture; exit 0; fi
if [[ $1 == list ]]; then
  printf '%s\\n' runtime arket/server/internal/deployment arket/server/internal/bitcoin
  exit 0
fi
while [[ $1 != -o ]]; do shift; done
printf x >> builds
cp internal/bitcoin/exit.go "$2"
`);
  return {cwd,env,build,write,read,tools};
}

test('a fresh checkout verifies the cached TinyGo archive before extraction', t => {
  const {cwd,env,build,write,read,tools}=verifierFixture(t);
  const installed=join(cwd,tools);
  renameSync(installed,join(cwd,'tinygo'));
  execFileSync('tar',['-czf','release.tar.gz','tinygo'],{cwd});
  const digest=createHash('sha256').update(readFileSync(join(cwd,'release.tar.gz'))).digest('hex');
  const script='scripts/build-exit.sh';
  write(script,read(script).replace(/digest=[0-9a-f]{64}/g,'digest='+digest));
  // Supply exactly one local download. A second curl invocation will fail.
  env.PATH=cwd+':'+env.PATH;
  write('curl','#!/bin/bash\nmv release.tar.gz "${!#}"\n');
  const fresh=join(cwd,'fresh');
  for(const dir of ['scripts','server']) cpSync(join(cwd,dir),join(fresh,dir),{recursive:true});
  build();
  rmSync(installed,{recursive:true});
  build(fresh);
  assert.equal(read('fresh/web/public/exit-verify.wasm'),'first');

  rmSync(installed,{recursive:true});
  write(tools+'.tar.gz','corrupt');
  assert.throws(()=>build(fresh),/TinyGo archive checksum mismatch/);
  assert.equal(existsSync(installed),false);
});

test('qualification reuses the verifier only with matching sources and intact outputs', t => {
  const {build,write,read}=verifierFixture(t);
  const wasm='web/public/exit-verify.wasm';
  build();
  write('server/internal/store/store.go','coordinator only');
  write('server/internal/bitcoin/exit_test.go','test only');
  build();
  assert.equal(read('server/builds'),'x');
  write('server/internal/deployment/network.go','dependency');
  build();
  assert.equal(read('server/builds'),'xx');
  write(wasm,'incomplete');
  build();
  assert.equal(read(wasm),'first');
  write('server/internal/bitcoin/exit.go','other');
  build();
  assert.equal(read(wasm),'other');
  write('web/public/wasm_exec.js','incomplete');
  build();
  assert.equal(read('web/public/wasm_exec.js'),'runtime');
  assert.equal(read('server/builds'),'xxxxx');
});
