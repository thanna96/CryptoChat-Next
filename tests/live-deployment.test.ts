import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const load = async (value: string | undefined, tag: string) => {
  if (value === undefined) delete process.env.EXPO_PUBLIC_CRYPTOCHAT_DEPLOYMENT;
  else process.env.EXPO_PUBLIC_CRYPTOCHAT_DEPLOYMENT = value;
  return import('../apps/client/src/live/deployment.ts?' + tag);
};

test('the hosted wording names the hosted service and claims nothing about security', async () => {
  const local = await load(undefined, 'local');
  const hosted = await load('hosted', 'hosted');
  delete process.env.EXPO_PUBLIC_CRYPTOCHAT_DEPLOYMENT;
  assert.equal(local.hosted, false);
  assert.equal(local.wording.service, 'the local service');
  assert.equal(hosted.hosted, true);
  assert.equal(hosted.wording.service, 'the service');
  for (const text of Object.values(hosted.wording) as string[]) {
    assert.doesNotMatch(text, /local|machine|mail page|development/i, text);
    assert.doesNotMatch(text, /\b(secure|encrypted|private|safe|protected)\b/i, text);
  }
});

test('the landing page keeps its limits now that no bar repeats them', () => {
  const landing = readFileSync('apps/client/src/live/Landing.tsx', 'utf8');
  // The owner removed the hosted line about review. Nothing may claim the opposite.
  assert.doesNotMatch(landing, /independently (reviewed|assessed)|proven secure/);
  assert.match(landing, /Use invented names and text only\./);
  assert.match(landing, /can still copy or photograph what you send/);
  assert.match(landing, /Nobody can reset a forgotten passphrase/);
});

test('only the live build reads the deployment, so the demo build is unchanged', () => {
  const sources = [
    'apps/client/src/app/index.tsx',
    'apps/client/src/app/_layout.tsx',
    'apps/client/src/components/Inbox.tsx',
    'apps/client/src/features/demo.ts',
  ];
  for (const file of sources) {
    assert.doesNotMatch(
      readFileSync(file, 'utf8'),
      /deployment|EXPO_PUBLIC_CRYPTOCHAT_DEPLOYMENT/,
      file,
    );
  }
  const signIn = readFileSync('apps/client/src/live/SignIn.tsx', 'utf8');
  // The hosted sign-in names neither the mail page nor whether the address may sign in.
  assert.match(signIn, /If this address may sign in, a code is on its way/);
});
