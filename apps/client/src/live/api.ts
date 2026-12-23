import {
  stateHeader,
  type Accepted,
  type ApiError,
  type CodePurpose,
  type Contact,
  type CryptoRequestKind,
  type Enrollment,
  type EnrollRequest,
  type ErrorCode,
  type InstallationSummary,
  type Me,
  type ReadResult,
  type ReportReason,
  type SignInGrant,
  type SyncResponse,
} from '@cryptochat/contracts/live';
import { wording } from './deployment.ts';

/**
 * A failed call. `status` is 0 when no reply of the service arrived, so the outcome is unknown
 * and the same request may be repeated. Messages never contain request or response bodies.
 */
export class ApiFailure extends Error {
  readonly status: number;
  readonly code: ErrorCode | 'network' | 'server';
  readonly retryAfter?: number;
  readonly installation?: InstallationSummary;
  constructor(
    status: number,
    code: ErrorCode | 'network' | 'server',
    message: string,
    retryAfter?: number,
    installation?: InstallationSummary,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
    this.installation = installation;
  }
  /** No answer, a server fault or a rate limit. Repeating the same request is safe. */
  get transient() {
    return this.status === 0 || this.status >= 500 || this.code === 'rate_limited';
  }
  /** The session no longer works. Stop and return to sign-in. */
  get retired() {
    return (
      this.status === 401 &&
      (this.code === 'installation_retired' ||
        this.code === 'unauthenticated' ||
        this.code === 'state_rolled_back')
    );
  }
}

/** How long a call may take before it counts as unanswered. A free host needs a minute to wake. */
const answerWithinMs = 90_000;

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export type ApiOptions = {
  base: string;
  session?: () => string | null;
  /** The rollback check value, sent with every authenticated call once it is known. */
  state?: () => string | null;
  fetch?: Fetch;
};

/** `EXPO_PUBLIC_CRYPTOCHAT_API` may name the service origin or its `/api` path. */
export function apiBase(configured: string | undefined): string {
  const value = (configured ?? '').trim().replace(/\/+$/, '');
  return value.endsWith('/api') ? value : value + '/api';
}

export function createApi({
  base,
  session,
  state,
  fetch: send = (u, i) => fetch(u, i),
}: ApiOptions) {
  const unanswered = () => new ApiFailure(0, 'network', `${wording.Service} did not answer.`);
  async function call<T>(
    method: string,
    path: string,
    body?: unknown,
    options: { signal?: AbortSignal; auth?: boolean; waitMs?: number } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const token = options.auth === false ? null : session?.();
    if (token) headers.Authorization = 'Bearer ' + token;
    const reported = token ? state?.() : null;
    if (reported) headers[stateHeader] = reported;
    // Without a limit one stalled connection would hold up everything queued behind it.
    const limit = AbortSignal.timeout(answerWithinMs + (options.waitMs ?? 0));
    const signal = options.signal ? AbortSignal.any([options.signal, limit]) : limit;
    let response: Response;
    try {
      response = await send(base + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw unanswered();
    }
    if (response.status === 204) return undefined as T;
    let parsed: unknown;
    try {
      const text = await response.text();
      parsed = text ? JSON.parse(text) : undefined;
    } catch (error) {
      if (options.signal?.aborted) throw error;
      parsed = undefined;
    }
    if (response.ok) {
      // Every success the service gives is a 204 or JSON. Anything else is a reply cut short or a
      // page from a host in front of it, such as one shown while it wakes, so the outcome is
      // unknown. Taking it for a success would lose a receipt or fail a message for good.
      if (parsed === undefined) throw unanswered();
      return parsed as T;
    }
    const error = (parsed as ApiError | undefined)?.error;
    if (error && typeof error.code === 'string') {
      throw new ApiFailure(
        response.status,
        error.code,
        typeof error.message === 'string' ? error.message : error.code,
        error.retryAfter,
        error.installation,
      );
    }
    throw new ApiFailure(
      response.status,
      response.status >= 500 ? 'server' : 'invalid_request',
      `${wording.Service} answered with status ${response.status}.`,
    );
  }
  const id = encodeURIComponent;
  const open = { auth: false };
  return {
    requestCode: (email: string, purpose: CodePurpose) =>
      call<object>('POST', '/auth/code', { email, purpose }, open),
    verifyCode: (email: string, code: string) =>
      call<SignInGrant>('POST', '/auth/verify', { email, code }, open),
    createAccount: (grant: string, username: string) =>
      call<{ username: string }>('POST', '/account', { grant, username }, open),
    enroll: (request: EnrollRequest) => call<Enrollment>('POST', '/installations', request, open),

    me: () => call<Me>('GET', '/me'),
    setPreferences: (readIndicators: boolean) =>
      call<Me>('PUT', '/me/preferences', { readIndicators }),
    logout: () => call<void>('POST', '/logout'),
    deleteAccount: () => call<void>('DELETE', '/account'),

    lookup: (username: string) => call<{ username: string }>('GET', '/users/' + id(username)),
    contacts: () => call<Contact[]>('GET', '/contacts'),
    requestContact: (username: string) => call<Contact>('POST', '/contacts', { username }),
    contactAction: (
      conversationId: string,
      action: 'accept' | 'decline' | 'cancel' | 'block' | 'unblock',
    ) => call<Contact | undefined>('POST', `/contacts/${id(conversationId)}/${action}`),
    verified: (conversationId: string, peerGeneration: number) =>
      call<Contact>('POST', `/contacts/${id(conversationId)}/verified`, { peerGeneration }),
    report: (conversationId: string, reason: ReportReason) =>
      call<void>('POST', `/contacts/${id(conversationId)}/report`, { reason }),

    crypto: (
      kind: CryptoRequestKind,
      body: unknown,
      route?: { eventType: string; txnId: string },
    ): Promise<unknown> => {
      if (kind === 'to_device') {
        if (!route) return Promise.reject(new Error('A to-device request needs a route.'));
        return call('PUT', `/crypto/sendToDevice/${id(route.eventType)}/${id(route.txnId)}`, {
          body,
        });
      }
      return call('POST', cryptoPaths[kind], { body });
    },

    send: (conversationId: string, messageId: string, ciphertext: unknown) =>
      call<Accepted>('PUT', `/conversations/${id(conversationId)}/messages/${id(messageId)}`, {
        ciphertext,
      }),
    delivered: (messageId: string) => call<void>('POST', `/messages/${id(messageId)}/delivered`),
    read: (messageId: string, readAt: number) =>
      call<ReadResult>('POST', `/messages/${id(messageId)}/read`, { readAt }),

    sync: (since: string | null, wait: number, signal?: AbortSignal) =>
      call<SyncResponse>(
        'GET',
        '/sync' + (since === null ? '' : `?since=${id(since)}&wait=${wait}`),
        undefined,
        { signal, waitMs: wait * 1000 },
      ),
  };
}

export type Api = ReturnType<typeof createApi>;

const cryptoPaths: Record<Exclude<CryptoRequestKind, 'to_device'>, string> = {
  keys_upload: '/crypto/keys/upload',
  keys_query: '/crypto/keys/query',
  keys_claim: '/crypto/keys/claim',
  signatures_upload: '/crypto/keys/signatures/upload',
  signing_keys_upload: '/crypto/keys/device_signing/upload',
};
