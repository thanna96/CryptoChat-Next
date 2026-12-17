import { connect, expect, person, said, send, test } from './fixtures.ts';

// The live app runs under its Content-Security-Policy: the crypto SDK loads and works, and a
// script that is not a file from this origin does not run.

test('the app works under its policy and refuses an inline script', async ({
  browser,
  live,
  profiles,
}) => {
  const alice = await person(browser, live, profiles, 'alice');
  const bob = await person(browser, live, profiles, 'bob');
  for (const p of [alice, bob]) {
    await p.context.addInitScript(() => {
      const seen: string[] = [];
      (window as unknown as { cspViolations: string[] }).cspViolations = seen;
      document.addEventListener('securitypolicyviolation', (event) =>
        seen.push(`${event.effectiveDirective} ${event.blockedURI}`),
      );
    });
  }
  const response = await alice.page.goto(live.url + '/');
  const policy = response?.headers()['content-security-policy'] ?? '';
  expect(policy).toContain("script-src 'self' 'wasm-unsafe-eval'");
  expect(policy).toContain("frame-ancestors 'none'");
  // Playwright's own evaluation is exempt from the policy, so eval is checked through the header.
  expect(policy).not.toMatch(/\s'unsafe-eval'/);
  expect(policy).not.toMatch(/script-src[^;]*unsafe-inline/);

  // Signing in, verifying with emoji and messaging load and use the SDK under the policy.
  await connect(alice, bob, live);
  await send(alice.page, 'Synthetic note under the policy.');
  await expect(said(bob.page, 'Synthetic note under the policy.')).toBeVisible();
  for (const p of [alice, bob]) {
    expect(
      await p.page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations),
    ).toEqual([]);
  }

  const outcome = await alice.page.evaluate(async () => {
    const target = window as unknown as { inlineRan?: boolean; cspViolations: string[] };
    const script = document.createElement('script');
    script.textContent = 'window.inlineRan = true;';
    document.head.append(script);
    await new Promise((resolve) => setTimeout(resolve, 100));
    return { inline: target.inlineRan === true, violations: target.cspViolations };
  });
  expect(outcome.inline).toBe(false);
  expect(outcome.violations.some((v) => v.startsWith('script-src'))).toBe(true);
});
