import {readdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {brotliCompressSync, gzipSync, constants} from 'node:zlib';

const root = 'web/dist';
async function files(directory, extensions) {
  return (await readdir(join(root, directory), {withFileTypes: true}))
    .filter(file => file.isFile() && extensions.test(file.name))
    .map(file => `${directory}/${file.name}`);
}
for (const name of ['exit-verify.wasm', 'wasm_exec.js',
  ...await files('assets', /\.(js|css)$/),
  ...await files('assets/currencies', /\.svg$/),
  ...await files('assets/payment-methods', /\.svg$/)]) {
  const path = join(root, name), bytes = await readFile(path);
  const quality = name === 'exit-verify.wasm' ? 11 : 7;
  for (const [suffix, compressed] of [
    ['br', brotliCompressSync(bytes, {params: {[constants.BROTLI_PARAM_QUALITY]: quality}})],
    ['gz', gzipSync(bytes, {level: 9})],
  ]) {
    if (compressed.length < bytes.length) await writeFile(`${path}.${suffix}`, compressed);
  }
}
