/* global document, location */
import * as sdk from './matrix/index.mjs';
import { run } from './scenarios.mjs';

const status = document.querySelector('#status');
const list = document.querySelector('#results');
let payload;
try {
  await sdk.initAsync();
  const versions = sdk.getVersions();
  status.textContent = 'Running with Matrix Rust crypto ' + versions.matrix_sdk_crypto;
  const results = await run(sdk, ({ name, passed }) => {
    const item = document.createElement('li');
    item.textContent = (passed ? 'Passed: ' : 'Failed: ') + name;
    list.append(item);
  });
  payload = {
    versions: { crypto: versions.matrix_sdk_crypto, vodozemac: versions.vodozemac },
    userAgent: navigator.userAgent,
    results,
  };
  status.textContent = results.every((result) => result.passed) ? 'All passed' : 'Failures';
} catch (error) {
  payload = { error: String(error?.message ?? error).slice(0, 200) };
  status.textContent = 'Stopped: ' + payload.error;
}
await fetch(new URL('result', location.href), {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(payload),
});
document.body.dataset.finished = 'true';
