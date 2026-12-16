import { CryptoUnavailable, type CryptoPort } from '../live/crypto-port';

/**
 * Platforms without a supported SDK binding. The web build uses `crypto.web.ts`. A native
 * iPhone binding needs a development build and is not part of the local web build.
 */
export function createCryptoPort(): CryptoPort {
  const unavailable = () =>
    Promise.reject(new CryptoUnavailable('Encrypted chat is not available on this platform yet.'));
  return { open: unavailable, destroy: unavailable };
}
