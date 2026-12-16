import { CryptoUnavailable, type CryptoPort } from '../live/crypto-port';
import { createMatrixPort } from './crypto/matrix';
import { defaultVendorUrl, loadSdk } from './crypto/load';

/**
 * The browser crypto port, backed by the Matrix Rust crypto WASM binding. The SDK is fetched
 * from the vendor copy only when `open()` is called, and only in the live build. The synthetic
 * demo never loads it. See `crypto.md`.
 */
export function createCryptoPort(options: { vendorUrl?: string } = {}): CryptoPort {
  if (process.env.EXPO_PUBLIC_CRYPTOCHAT_MODE !== 'live') {
    const unavailable = () =>
      Promise.reject(new CryptoUnavailable('Encrypted chat is only available in the live build.'));
    return { open: unavailable, destroy: unavailable };
  }
  return createMatrixPort(() => loadSdk(options.vendorUrl ?? defaultVendorUrl));
}
