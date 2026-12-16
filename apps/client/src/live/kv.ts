/** Local persistence for one browser profile. The web build backs it with IndexedDB. */
export type Kv = {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  /** Every entry whose key starts with `prefix`, with the prefix removed. */
  entries<T>(prefix: string): Promise<[string, T][]>;
  clear(): Promise<void>;
};

/** Survives a reload so the crypto store can be removed before the SDK opens it. */
export type PendingWipe = { storeName: string | null; notice: string };
