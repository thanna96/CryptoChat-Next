/* global indexedDB */
// Each inspection uses a fresh connection. Leave no open handle while parked.
globalThis.store = async function (change) {
  const open = indexedDB.open('synthetic-expiry', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('local');
  const db = await new Promise((resolve, reject) => {
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('local', change ? 'readwrite' : 'readonly');
      const table = tx.objectStore('local');
      const keys = table.getAllKeys();
      const rows = table.getAll();
      let result;
      rows.onsuccess = () => {
        const records = Object.fromEntries(keys.result.map((key, i) => [key, rows.result[i]]));
        result = change ? change(records) : { records };
        if (!change) return;
        table.put(result.records.guard, 'guard');
        if (result.records.copy) table.put(result.records.copy, 'copy');
        else table.delete('copy');
      };
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
};
