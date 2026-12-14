import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { loadEnvFile } from 'node:process';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
try { loadEnvFile(resolve(repo, '.env')); } catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

export function artifactRoot() {
  const location = resolve(repo, process.env.ARKET_ARTIFACTS || '.local/artifacts');
  const mount = process.env.ARKET_ARTIFACT_MOUNT;
  if (mount) execFileSync('mountpoint', ['-q', resolve(repo, mount)]);
  if (!process.env.ARKET_ARTIFACTS) mkdirSync(location, { recursive: true });
  try {
    const root = realpathSync(location);
    if (statSync(root).isDirectory()) {
      mkdirSync(resolve(root, 'tmp'), { recursive: true });
      return root;
    }
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
  }
  throw new Error(`Artifact directory unavailable: ${location}. Mount it or set ARKET_ARTIFACTS.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--descriptor') {
    const path = process.env.ARKET_DEPLOYMENT_DESCRIPTOR;
    if (!path) throw new Error('Pass a deployment descriptor or set ARKET_DEPLOYMENT_DESCRIPTOR.');
    process.stdout.write(realpathSync(resolve(repo, path)));
  } else {
    process.stdout.write(artifactRoot());
  }
}
