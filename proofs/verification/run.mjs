// Stages the checksum-verified releases outside the checkout, runs the Matrix verification
// scenarios in the chosen environment and inspects the Wire release for a supported path.
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, webkit } from '@playwright/test';
import { sameAccountScenarios } from './same-account.mjs';
import { completePass, scenarios } from './scenarios.mjs';
import { serve } from './server.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const modes = ['node', 'chromium', 'webkit', 'simulator-safari'];
const which = process.argv[2] ?? 'node';
const details = process.argv.includes('--details');
// The default suite is the #38 contact proof. `--same-account` selects the #53 suite instead.
const suite = process.argv.includes('--same-account') ? 'same-account' : 'contact';
if (!modes.includes(which)) throw Error('Use one of: ' + modes.join(', '));
const sources = [
  'index.html',
  'page.mjs',
  'scenarios.mjs',
  'same-account.mjs',
  'relay.mjs',
  'outbox.mjs',
];
const deadline = 180000;

const execute = (tool, args, env = process.env) =>
  execFileSync(tool, args, {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: deadline,
    killSignal: 'SIGKILL',
  }).trim();

const within = (promise, label) =>
  Promise.race([
    promise,
    delay(deadline, null, { ref: false }).then(() => {
      throw Error(label + ' timed out');
    }),
  ]);

// Reports what the Wire release offers for identity. Loading the module does not start it.
async function inspectWire(web) {
  const sdk = await import(pathToFileURL(join(web, 'wire/corecrypto.js')));
  const methods = ['CoreCrypto', 'CoreCryptoContext', 'X509CredentialAcquisition'].flatMap((name) =>
    Object.getOwnPropertyNames(sdk[name]?.prototype ?? {})
      .filter((method) => !method.endsWith('Ffi'))
      .map((method) => name + '.' + method),
  );
  const names = [...Object.keys(sdk), ...methods];
  const interactive = names.filter((name) => /sas|qr|emoji|shortauth|verif/i.test(name));
  const identity = names.filter((name) =>
    /identit|x509|pki|fingerprint|e2ei|thumbprint/i.test(name),
  );
  console.log('Wire CoreCrypto 12.0.0 package, inspected without starting the WASM module');
  console.log('  Interactive verification exports:', interactive.length ? interactive : 'none');
  console.log('  Identity-related exports:', identity.join(', '));
  console.log(
    '  STOP: no QR or matching-code flow. X.509 acquisition needs an ACME service and identity provider.',
  );
  return interactive.length === 0;
}

async function inBrowser(engine, server) {
  const browser = await engine.launch();
  try {
    const context = await browser.newContext();
    await context.route('**/*', (route) =>
      route
        .request()
        .url()
        .startsWith(server.origin + '/')
        ? route.continue()
        : route.abort(),
    );
    const page = await context.newPage();
    page.on('pageerror', (error) => console.error('Page error:', error.message));
    await page.goto(server.url + '?suite=' + suite);
    const payload = await within(server.result, 'Browser run');
    payload.environment = engine.name() + ' ' + browser.version() + ', Playwright';
    return payload;
  } finally {
    await browser.close();
  }
}

async function inNode(web, server) {
  const sdk = await import(pathToFileURL(join(web, 'matrix/index.mjs')));
  await sdk.initAsync(new URL('matrix/pkg/matrix_sdk_crypto_wasm_bg.wasm', server.url));
  const { run, scenarios } = await import(pathToFileURL(join(web, 'verification/scenarios.mjs')));
  const { sameAccountScenarios } = await import(
    pathToFileURL(join(web, 'verification/same-account.mjs'))
  );
  const versions = sdk.getVersions();
  return {
    environment: 'Node.js ' + process.versions.node,
    versions: { crypto: versions.matrix_sdk_crypto, vodozemac: versions.vodozemac },
    results: await run(sdk, undefined, suite === 'same-account' ? sameAccountScenarios : scenarios),
  };
}

async function inSimulator(server) {
  if (process.platform !== 'darwin') throw Error('The simulator run needs a Mac with Xcode.');
  const simctl = (...args) => execute('xcrun', ['simctl', ...args]);
  const device = simctl(
    'create',
    'Temporary CryptoChat verification',
    'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
  );
  try {
    simctl('boot', device);
    simctl('bootstatus', device);
    const preflight = () => {
      simctl('openurl', device, server.url + 'ready');
      return Promise.race([server.ready, delay(45000, false, { ref: false })]);
    };
    if (!(await preflight())) {
      console.warn('Cold Safari preflight failed:', server.progress());
      simctl('terminate', device, 'com.apple.mobilesafari');
      if (!(await preflight())) throw Error('Safari preflight failed: ' + server.progress());
    }
    console.log('Safari requested a script from the loopback server');
    simctl('openurl', device, server.url + '?suite=' + suite);
    const payload = await within(server.result, 'Simulator run').catch((error) => {
      console.error('Last loopback activity on the simulator:', server.progress());
      throw error;
    });
    payload.environment = 'Safari on a disposable iPhone 17 simulator';
    return payload;
  } finally {
    // Report every cleanup problem without replacing the original exception or
    // dropping a completed set of observations.
    for (const action of ['shutdown', 'delete']) {
      try {
        simctl(action, device);
      } catch (error) {
        console.error('Simulator cleanup failed during', action, error.code ?? error.status);
        process.exitCode = 1;
      }
    }
  }
}

function summarize(payload) {
  if (payload.error) {
    console.log('Stopped before the scenarios:', payload.error);
    return false;
  }
  console.log(payload.environment);
  if (payload.userAgent) console.log('  User agent:', payload.userAgent);
  console.log(
    '  Matrix Rust crypto',
    payload.versions.crypto + ', vodozemac',
    payload.versions.vodozemac,
  );
  let checks = 0;
  for (const result of payload.results) {
    checks += result.checks.length;
    console.log((result.passed ? '  PASS ' : '  FAIL ') + result.name);
    for (const check of result.checks.filter((entry) => details || !entry.ok)) {
      const note = check.detail ? ' (' + check.detail + ')' : '';
      console.log('    ' + (check.ok ? 'ok: ' : 'failed: ') + check.label + note);
    }
  }
  console.log('  ' + payload.results.length + ' scenarios, ' + checks + ' checks');
  return completePass(payload.results, suite === 'same-account' ? sameAccountScenarios : scenarios);
}

async function main() {
  const work = await mkdtemp(join(tmpdir(), 'cryptochat-verification-'));
  let server;
  try {
    const staged = execute('sh', [join(here, '../bindings/prepare.sh'), 'browser'], {
      ...process.env,
      TMPDIR: work,
    });
    const web = join(staged, 'web');
    for (const file of sources) await cp(join(here, file), join(web, 'verification', file));
    const wireStopped = await inspectWire(web);
    server = await serve(web);
    const payload =
      which === 'node'
        ? await inNode(web, server)
        : which === 'simulator-safari'
          ? await inSimulator(server)
          : await inBrowser({ chromium, webkit }[which], server);
    const passed = summarize(payload);
    if (!passed || !wireStopped) process.exitCode = 1;
    console.log(
      passed
        ? 'Matrix SDK verification passed in this isolated run. Not a physical-device or integrated result.'
        : 'Matrix SDK verification did not pass.',
    );
  } finally {
    server?.close();
    await rm(work, { recursive: true, force: true });
  }
}

await main();
