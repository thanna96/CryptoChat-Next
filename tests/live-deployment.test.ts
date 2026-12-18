import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const load = async (value: string | undefined, tag: string) => {
  if (value === undefined) delete process.env.EXPO_PUBLIC_CRYPTOCHAT_DEPLOYMENT;
  else process.env.EXPO_PUBLIC_CRYPTOCHAT_DEPLOYMENT = value;
  return import('../apps/client/src/live/deployment.ts?' + tag);
};

test('the hosted wording says it is a test build and claims nothing about security', async () => {
  const local = await load(undefined, 'local');
  const hosted = await load('hosted', 'hosted');
  delete process.env.EXPO_PUBLIC_CRYPTOCHAT_DEPLOYMENT;
  assert.equal(local.hosted, false);
  assert.equal(local.wording.build, 'Local development build');
  assert.equal(hosted.hosted, true);
  assert.equal(hosted.wording.build, 'Test build');
  assert.match(hosted.wording.notice, /not independently reviewed/);
  assert.match(hosted.wording.short, /Test build.*not independently reviewed.*invented/);
  for (const text of Object.values(hosted.wording) as string[]) {
    assert.doesNotMatch(text, /local|machine|mail page|development/i, text);
    assert.doesNotMatch(text, /\b(secure|encrypted|private|safe|protected)\b/i, text);
  }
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
