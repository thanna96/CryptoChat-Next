import * as accounts from './accounts.ts';
import { reply } from './http.ts';
import { apiVersion } from '@cryptochat/contracts/live';
import type { Route } from './service.ts';

const health = async () => reply(200, { ok: true, apiVersion });

export function routes(): Route[] {
  return [
    { method: 'GET', pattern: /^\/health$/, open: true, handle: health },
    {
      method: 'POST',
      pattern: /^\/auth\/code$/,
      open: true,
      handle: async (c, r) => reply(202, await accounts.requestCode(c, r.body, r.client)),
    },
    {
      method: 'POST',
      pattern: /^\/auth\/verify$/,
      open: true,
      handle: async (c, r) => reply(200, await accounts.verifyCode(c, r.body)),
    },
    {
      method: 'POST',
      pattern: /^\/account$/,
      open: true,
      handle: async (c, r) => reply(201, await accounts.createAccount(c, r.body)),
    },
    {
      method: 'POST',
      pattern: /^\/installations$/,
      open: true,
      handle: async (c, r) => reply(201, await accounts.enroll(c, r.body)),
    },
    {
      method: 'GET',
      pattern: /^\/me$/,
      handle: async (c, r) => reply(200, await accounts.me(c, r.caller)),
    },
    {
      method: 'PUT',
      pattern: /^\/me\/preferences$/,
      handle: async (c, r) => reply(200, await accounts.setPreferences(c, r.caller, r.body)),
    },
    {
      method: 'POST',
      pattern: /^\/logout$/,
      handle: async (c, r) => {
        await accounts.logout(c, r.caller);
        return reply(204);
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/account$/,
      handle: async (c, r) => {
        await accounts.deleteAccount(c, r.caller);
        return reply(204);
      },
    },
  ];
}
