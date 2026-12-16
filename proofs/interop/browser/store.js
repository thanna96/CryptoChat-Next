/* global crypto, indexedDB, navigator */

// One writer per profile. Hold the lock until this document is discarded.
// A designated successor can wait for the closing document to release it.
export function takeWriter({ wait = false } = {}) {
  return new Promise((resolve, reject) => {
    navigator.locks
      .request('synthetic-mls', { ifAvailable: !wait }, (lock) => {
        resolve(Boolean(lock));
        if (lock) return new Promise(() => {});
      })
      .catch(reject);
  });
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

async function newKeys() {
  const wrapping = await crypto.subtle.generateKey({ name: 'AES-KW', length: 256 }, false, [
    'wrapKey',
    'unwrapKey',
  ]);
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const wrapped = await crypto.subtle.wrapKey('raw', key, wrapping, 'AES-KW');
  return { wrapping, wrapped };
}

// This protects against accidentally persisting the raw SDK key. Same-origin script
// can still ask the browser to unwrap it. No hardware backing is assumed.
export async function openStoreKey(create) {
  const request = indexedDB.open('temporary-keys', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('local');
  const db = await requestResult(request);
  try {
    if (create) {
      const record = await newKeys();
      const tx = db.transaction('local', 'readwrite');
      // An explicit first run cannot overwrite an existing installation.
      tx.objectStore('local').add(record, 'database');
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    }
    const record = await requestResult(
      db.transaction('local').objectStore('local').get('database'),
    );
    if (!record || record.wrapping.extractable) return null;
    const key = await crypto.subtle.unwrapKey(
      'raw',
      record.wrapped,
      record.wrapping,
      'AES-KW',
      'AES-GCM',
      true,
      ['encrypt'],
    );
    return new Uint8Array(await crypto.subtle.exportKey('raw', key));
  } finally {
    db.close();
  }
}
