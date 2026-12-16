import type * as Sdk from '@matrix-org/matrix-sdk-crypto-wasm';

export type SdkModule = typeof Sdk;

/** Where `scripts/vendor-crypto.mjs` puts the SDK files. Served from the site root. */
export const defaultVendorUrl = '/vendor/dist/matrix-sdk-crypto-wasm/';

const slot = Symbol.for('cryptochat.matrix-sdk-crypto-wasm');
const loads = new Map<string, Promise<SdkModule>>();

type Holder = { [slot]?: SdkModule };

/**
 * Loads the SDK at run time from the vendor copy. A module script tag keeps the bundler from
 * rewriting the import or the `.wasm` URL, needs no `eval`, and works under a `script-src 'self'`
 * policy that also allows `'wasm-unsafe-eval'`. The vendor `loader.mjs` imports the SDK's own
 * browser entry and hands the module over through a global symbol.
 */
export function loadSdk(vendorUrl = defaultVendorUrl): Promise<SdkModule> {
  const base = new URL(vendorUrl, globalThis.location?.href).href;
  let pending = loads.get(base);
  if (!pending) {
    pending = inject(base).then(async (sdk) => {
      await sdk.initAsync(new URL('pkg/matrix_sdk_crypto_wasm_bg.wasm', base));
      return sdk;
    });
    pending.catch(() => loads.delete(base));
    loads.set(base, pending);
  }
  return pending;
}

function inject(base: string): Promise<SdkModule> {
  const holder = globalThis as Holder;
  const ready = holder[slot];
  if (ready) return Promise.resolve(ready);
  if (typeof document === 'undefined') {
    return Promise.reject(new Error('The crypto SDK needs a browser document'));
  }
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.type = 'module';
    script.src = new URL('loader.mjs', base).href;
    script.onload = () => {
      const sdk = holder[slot];
      if (sdk) resolve(sdk);
      else reject(new Error('The crypto SDK loader did not provide the module'));
    };
    script.onerror = () => {
      script.remove();
      reject(new Error('The crypto SDK files are missing. Run scripts/vendor-crypto.mjs.'));
    };
    document.head.append(script);
  });
}
