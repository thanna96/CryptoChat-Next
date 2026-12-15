/* global crypto, document, location, window */

const key = () => crypto.getRandomValues(new Uint8Array(32));
const name = () => 'probe-' + crypto.randomUUID();

async function matrix() {
  const sdk = await import('./matrix/index.mjs');
  await sdk.initAsync();
  const handle = await sdk.StoreHandle.openWithKey(name(), key());
  const device = new sdk.DeviceId('DEMO');
  const user = new sdk.UserId('@sample:example.invalid');
  const machine = await sdk.OlmMachine.initFromStore(user, device, handle);
  machine.close();
  const versions = sdk.getVersions();
  return 'Matrix Rust ' + versions.matrix_sdk_crypto + ', vodozemac ' + versions.vodozemac;
}

async function wire() {
  const sdk = await import('./wire/corecrypto.js');
  await sdk.initWasmModule({
    onFatal: async () => {
      document.querySelector('#wire').textContent = 'Wire worker stopped';
    },
  });
  const db = await sdk.Database.open(name(), await sdk.DatabaseKey.create(key()));
  const client = await sdk.CoreCrypto.new(db);
  if ((await client.findCredentials({})).length !== 0) throw Error('Expected empty store');
  if ((await sdk.version()) !== '12.0.0') throw Error('Unexpected version');
  return 'Wire CoreCrypto 12.0.0';
}

async function check(id, openStore) {
  const result = document.querySelector('#' + id);
  try {
    result.textContent = 'Opened ' + (await openStore());
  } catch (error) {
    const reason =
      error?.inner?.msg === 'installing the OPFS pool'
        ? 'OPFS initialization failed'
        : 'storage check failed';
    result.textContent = id + ' unavailable (' + reason + ')';
  }
}

if (location.hostname === '127.0.0.1' && window.isSecureContext) {
  await Promise.all([check('matrix', matrix), check('wire', wire)]);
  document.body.dataset.finished = 'true';
}
