import * as accounts from './accounts.ts';
import * as contacts from './contacts.ts';
import * as messages from './messages.ts';
import * as relay from './relay.ts';
import { sync } from './sync.ts';
import { reply } from './http.ts';
import { apiVersion } from '@cryptochat/contracts/live';
import type { Context } from './context.ts';
import type { Route } from './service.ts';

/** Answers only once the database answers, so a platform routes no traffic to a broken start. */
const health = async (context: Context) => {
  await context.db.query('select 1');
  return reply(200, { ok: true, apiVersion });
};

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
      handle: async (c, r) => reply(200, await accounts.verifyCode(c, r.body, r.client)),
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
    {
      method: 'GET',
      pattern: /^\/users\/([^/]+)$/,
      handle: async (c, r) => reply(200, await contacts.lookup(c, r.caller, r.params[0]!)),
    },
    {
      method: 'GET',
      pattern: /^\/contacts$/,
      handle: async (c, r) =>
        reply(200, (await contacts.list(c.db, r.caller.accountId)).map(contacts.publicContact)),
    },
    {
      method: 'POST',
      pattern: /^\/contacts$/,
      handle: async (c, r) => reply(201, await contacts.request(c, r.caller, r.body)),
    },
    {
      method: 'POST',
      pattern: /^\/contacts\/([^/]+)\/(accept|decline|cancel|block|unblock)$/,
      handle: async (c, r) => {
        const result = await contacts.act(
          c,
          r.caller,
          r.params[0]!,
          r.params[1] as contacts.Action,
        );
        return result ? reply(200, result) : reply(204);
      },
    },
    {
      method: 'POST',
      pattern: /^\/contacts\/([^/]+)\/verified$/,
      handle: async (c, r) =>
        reply(200, await contacts.verified(c, r.caller, r.params[0]!, r.body)),
    },
    {
      method: 'POST',
      pattern: /^\/contacts\/([^/]+)\/report$/,
      handle: async (c, r) => {
        await contacts.report(c, r.caller, r.params[0]!, r.body);
        return reply(204);
      },
    },
    {
      method: 'POST',
      pattern: /^\/crypto\/keys\/upload$/,
      handle: async (c, r) => reply(200, await relay.keysUpload(c, r.caller, r.body)),
    },
    {
      method: 'POST',
      pattern: /^\/crypto\/keys\/query$/,
      handle: async (c, r) => reply(200, await relay.keysQuery(c, r.caller, r.body)),
    },
    {
      method: 'POST',
      pattern: /^\/crypto\/keys\/claim$/,
      handle: async (c, r) => reply(200, await relay.keysClaim(c, r.caller, r.body)),
    },
    {
      method: 'POST',
      pattern: /^\/crypto\/keys\/signatures\/upload$/,
      handle: async (c, r) => reply(200, await relay.signaturesUpload(c, r.caller, r.body)),
    },
    {
      method: 'POST',
      pattern: /^\/crypto\/keys\/device_signing\/upload$/,
      handle: async (c, r) => reply(200, await relay.signingKeysUpload(c, r.caller, r.body)),
    },
    {
      method: 'PUT',
      pattern: /^\/crypto\/sendToDevice\/([^/]+)\/([^/]+)$/,
      handle: async (c, r) =>
        reply(200, await relay.sendToDevice(c, r.caller, r.params[0]!, r.params[1]!, r.body)),
    },
    {
      method: 'GET',
      pattern: /^\/sync$/,
      handle: async (c, r) => reply(200, await sync(c, r.caller, r.query, r.signal)),
    },
    {
      method: 'PUT',
      pattern: /^\/conversations\/([^/]+)\/messages\/([^/]+)$/,
      handle: async (c, r) =>
        reply(200, await messages.send(c, r.caller, r.params[0]!, r.params[1]!, r.body)),
    },
    {
      method: 'POST',
      pattern: /^\/messages\/([^/]+)\/delivered$/,
      handle: async (c, r) => {
        await messages.delivered(c, r.caller, r.params[0]!);
        return reply(204);
      },
    },
    {
      method: 'POST',
      pattern: /^\/messages\/([^/]+)\/read$/,
      handle: async (c, r) => reply(200, await messages.read(c, r.caller, r.params[0]!, r.body)),
    },
  ];
}
