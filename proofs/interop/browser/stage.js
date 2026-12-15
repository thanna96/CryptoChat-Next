/* global document, fetch, indexedDB, location, URLSearchParams */
import { missingStore, receive, replay, send } from './exchange.js';
import { takeWriter } from './store.js';

async function get(file) {
  const response = await fetch(file);
  if (!response.ok) throw Error('Unavailable fixture');
  return new Uint8Array(await response.arrayBuffer());
}

async function post(file, bytes) {
  const response = await fetch(file, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bytes,
  });
  if (!response.ok) throw Error('Handoff refused');
}

async function run(stage) {
  switch (stage) {
    case 'send': {
      const packets = await send(await get('key-package'));
      for (const [file, bytes] of Object.entries(packets)) {
        await post(file, bytes);
        // Discard the first acknowledgement. Retry the identical SDK output.
        if (file === 'web-0') await post(file, bytes);
      }
      break;
    }
    case 'second-tab':
      if (await takeWriter()) throw Error('Second writer opened');
      break;
    case 'receive':
      await receive(await Promise.all([get('ios-0'), get('ios-1')]));
      break;
    case 'replay':
      await replay(await get('ios-0'));
      break;
    case 'missing-database':
      await missingStore(false);
      break;
    case 'missing-key':
      await new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase('temporary-keys');
        request.onsuccess = resolve;
        request.onerror = () => reject(request.error);
      });
      await missingStore(true);
      break;
    default:
      throw Error('Unknown test step');
  }
}

const params = new URLSearchParams(location.search);
const stage = params.get('step');
try {
  await run(stage);
  await post(stage + '-ok');
  document.querySelector('p').textContent = 'Completed synthetic step';
} catch {
  await post(stage + '-failed');
  document.querySelector('p').textContent = 'Stopped synthetic step';
}
// A simulator Safari tab closes its document to release both the worker and writer lock.
if (params.has('discard')) location.replace('about:blank');
