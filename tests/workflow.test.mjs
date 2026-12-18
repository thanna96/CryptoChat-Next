import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';

const workflows = new URL('../.github/workflows/', import.meta.url);
const load = (file) => parse(readFileSync(new URL(file, workflows), 'utf8'));
const ci = load('ci.yml');
const gate = ci.jobs['ci-gate'];
const required = ['quality', 'web', 'ios'];

// The absence of a condition matters. A literal YAML false would silently skip the step.
function mandatory(entry) {
  return !Object.hasOwn(entry, 'if') && !entry['continue-on-error'];
}

test('mandatory jobs and steps cannot opt out of gate enforcement', () => {
  assert.equal(mandatory({}), true);
  assert.equal(mandatory({ if: false }), false);
  assert.equal(mandatory({ if: 'success()' }), false);
  assert.equal(mandatory({ 'continue-on-error': true }), false);
});

test('the source job checks Expo compatibility after the frozen install without prompting', () => {
  const commands = ci.jobs.quality.steps.map((step) => step.run);
  const install = commands.findIndex((run) => run?.startsWith('npm ci '));
  const check = commands.indexOf(
    'CI=1 npm exec --no --workspace @cryptochat/client -- expo install --check',
  );
  assert.ok(install >= 0 && check > install);
});

test('all pull requests and main pushes run one unprivileged ci-gate', () => {
  assert.deepEqual(ci.on, { pull_request: null, push: { branches: ['main'] } });
  assert.deepEqual(ci.permissions, { contents: 'read' });
  assert.deepEqual(gate.permissions, {});
  assert.equal(gate.if, 'always()');
  assert.ok(!gate['continue-on-error']);
  assert.equal(gate['runs-on'], 'ubuntu-24.04');
  assert.ok(gate['timeout-minutes'] > 0 && gate['timeout-minutes'] <= 5);
  assert.deepEqual(gate.needs.toSorted(), required.toSorted());
  const checks = readdirSync(workflows)
    .filter((file) => /\.ya?ml$/.test(file))
    .flatMap((file) => Object.entries(load(file).jobs).map(([id, job]) => job.name ?? id));
  assert.equal(checks.filter((name) => name === 'ci-gate').length, 1);
});

test('untrusted jobs have bounded time, pinned actions, no saved credentials or shared caches', () => {
  assert.doesNotMatch(JSON.stringify(ci), /\bsecrets\s*(?:\.|\[)/i);
  for (const id of required) {
    const job = ci.jobs[id];
    assert.equal(job['runs-on'], 'ubuntu-24.04');
    assert.ok(job['timeout-minutes'] > 0 && job['timeout-minutes'] <= 15);
    assert.ok(!job.permissions && mandatory(job));
    const actions = job.steps.filter((step) => step.uses);
    assert.equal(actions.length, 2);
    assert.match(actions[0].uses, /^actions\/checkout@[a-f0-9]{40}$/);
    assert.match(actions[1].uses, /^actions\/setup-node@[a-f0-9]{40}$/);
    assert.equal(actions[0].with['persist-credentials'], false);
    assert.equal(actions[1].with['package-manager-cache'], false);
    assert.equal(actions[1].with['node-version-file'], '.nvmrc');
    assert.equal(actions[1].with.cache, undefined);
    assert.ok(job.steps.some((step) => /^npm ci .*--ignore-scripts\b/.test(step.run)));
    assert.ok(job.steps.every(mandatory));
  }
});

test('required checks cover source, database proofs, audit, exports and browser tests', () => {
  const commands = (id) => ci.jobs[id].steps.map((step) => step.run);
  const quality = commands('quality');
  assert.ok(quality.includes('npm run check'));
  const proofs = quality.indexOf('node --test --test-concurrency=1 proofs/postgres/*.test.mjs');
  assert.ok(proofs >= 0);
  assert.ok(quality.indexOf('npm run test:service') > proofs);
  assert.ok(quality.includes('npm audit --audit-level=high'));
  assert.ok(quality.includes('npm ls --all > /dev/null'));
  assert.ok(commands('ios').includes('npm run export:ios'));
  const web = commands('web');
  const build = web.indexOf('npm run export:web');
  assert.ok(build >= 0 && web.indexOf('npm run test:web') > build);
});

// Run the gate's actual inline program, so changing its logic changes these results.
function runGate(results) {
  assert.equal(gate.steps.length, 1);
  const [step] = gate.steps;
  assert.ok(mandatory(step));
  assert.equal(step.shell, 'node {0}');
  assert.equal(step.env.RESULTS, '${{ toJSON(needs) }}');
  const processResult = spawnSync(process.execPath, ['--eval', step.run], {
    env: { RESULTS: JSON.stringify(results) },
    timeout: 5000,
  });
  assert.ifError(processResult.error);
  return processResult.status;
}

const passing = Object.fromEntries(required.map((name) => [name, { result: 'success' }]));

test('ci-gate accepts only the complete set of successful mandatory jobs', () => {
  assert.equal(runGate(passing), 0);
  assert.equal(runGate({ ...passing, unknown: { result: 'success' } }), 1);
});

for (const name of required) {
  test(`ci-gate fails closed on a non-passing or missing ${name} job`, () => {
    for (const result of ['failure', 'cancelled', 'skipped', 'unexpected', undefined]) {
      assert.equal(runGate({ ...passing, [name]: { result } }), 1, String(result));
    }
    const missing = { ...passing };
    delete missing[name];
    assert.equal(runGate(missing), 1);
    assert.equal(runGate({ ...missing, unrelated: { result: 'success' } }), 1);
  });
}
