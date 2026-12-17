// The vendored crypto SDK is checked against pinned hashes, so a changed file is noticed.
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loader, pinned, verifyVendor } from '../apps/client/scripts/vendor-crypto.mjs';

const client = join(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'client');
const sdk = dirname(
  createRequire(join(client, 'package.json')).resolve('@matrix-org/matrix-sdk-crypto-wasm'),
);

async function copy(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cryptochat-vendor-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'pkg'));
  for (const file of Object.keys(pinned)) {
    if (file === 'loader.mjs') await writeFile(join(directory, file), loader);
    else await copyFile(join(sdk, file), join(directory, file));
  }
  return directory;
}

test('the installed SDK files match their pinned hashes', async (t) => {
  await verifyVendor(await copy(t));
});

for (const file of [
  'pkg/matrix_sdk_crypto_wasm_bg.wasm',
  'pkg/matrix_sdk_crypto_wasm_bg.js',
  'loader.mjs',
]) {
  test(`a changed ${file} is refused`, async (t) => {
    const directory = await copy(t);
    await appendFile(join(directory, file), '\n');
    await assert.rejects(verifyVendor(directory), /does not match its pinned hash/);
  });
}

test('a missing SDK file is refused', async (t) => {
  const directory = await copy(t);
  await rm(join(directory, 'index.mjs'));
  await assert.rejects(verifyVendor(directory), /missing index\.mjs/);
});
