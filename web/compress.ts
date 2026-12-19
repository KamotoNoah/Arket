import {readdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {brotliCompress, gzip, constants} from 'node:zlib';

const brotli = promisify(brotliCompress);
const gzipAsset = promisify(gzip);

export async function compressWeb(root: string) {
  async function files(directory: string, extensions: RegExp) {
    return (await readdir(join(root, directory), {withFileTypes: true}))
      .filter(file => file.isFile() && extensions.test(file.name))
      .map(file => `${directory}/${file.name}`);
  }
  const pending = ['exit-verify.wasm', 'wasm_exec.js',
    ...await files('assets', /\.(js|css)$/),
    ...await files('assets/brand', /\.svg$/),
    ...await files('assets/currencies', /\.svg$/),
    ...await files('assets/help/diagrams', /\.svg$/),
    ...await files('assets/payment-methods', /\.svg$/)].values();

  // Share the queue across four async jobs to bound peak Brotli memory.
  await Promise.all(Array.from({length: 4}, async () => {
    for (const name of pending) {
      const path = join(root, name), bytes = await readFile(path);
      const quality = name.endsWith('.svg') ? 9 : 11;
      const br = await brotli(bytes, {params: {[constants.BROTLI_PARAM_QUALITY]: quality}});
      if (br.length < bytes.length) await writeFile(path + '.br', br);
      const gz = await gzipAsset(bytes, {level: 9});
      if (gz.length < bytes.length) await writeFile(path + '.gz', gz);
    }
  }));
}
