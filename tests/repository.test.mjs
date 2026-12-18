import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const read = (path) => readFileSync(path, 'utf8');

test('setup instructions and source links resolve from a clean checkout', () => {
  for (const file of globSync(['*.md', 'docs/**/*.md'])) {
    for (const [, target] of read(file).matchAll(/\]\(([^)]+)\)/g)) {
      const [path] = target.split('#');
      if (!path || /^(https:|mailto:)/.test(path)) continue;
      assert.ok(existsSync(join(dirname(file), path)), file + ' links to missing ' + path);
    }
  }
  const { engines, packageManager } = JSON.parse(read('package.json'));
  assert.equal(read('.nvmrc').trim(), engines.node);
  assert.equal(packageManager, 'npm@' + engines.npm);
  assert.ok(read('README.md').includes('Node.js ' + engines.node));
  assert.ok(read('README.md').includes('npm ' + engines.npm));
});

test('no tracked text file carries a leftover merge conflict marker', () => {
  // Prettier reflows the markers in Markdown instead of failing, so formatting does not catch them.
  const marker = /^\s*(?:<{7}|>{7}) \S|^\s*(?:> ){6}> \S/m;
  const text = /\.(?:md|ts|tsx|mjs|js|json|yml|yaml|sql|html|css|sh|swift)$/;
  const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0');
  for (const file of files) {
    if (!text.test(file) || file === 'package-lock.json' || !existsSync(file)) continue;
    assert.doesNotMatch(read(file), marker, file + ' has a merge conflict marker');
  }
});

test('public forms lead with the private reporting route and request synthetic evidence', () => {
  const dir = '.github/ISSUE_TEMPLATE/';
  const settings = parse(read(dir + 'config.yml'));
  const report = settings.contact_links[0].url;
  assert.equal(report, 'https://github.com/thanna96/CryptoChat-Next/security/advisories/new');
  assert.equal(settings.blank_issues_enabled, false);
  for (const form of ['bug.yml', 'feature.yml']) {
    const { body } = parse(read(dir + form));
    const notice = body[0].attributes.value;
    assert.ok(notice.includes(report));
    assert.match(notice, /synthetic/i);
    const fields = body.slice(1);
    assert.equal(new Set(fields.map(({ id }) => id)).size, fields.length);
    assert.ok(fields.every(({ attributes }) => attributes.label));
  }
  const { updates } = parse(read('.github/dependabot.yml'));
  assert.deepEqual(updates.map((entry) => entry['package-ecosystem']).sort(), [
    'github-actions',
    'npm',
  ]);
  // The Expo SDK names the versions of these three, and the Node types follow the pinned runtime.
  const ignored = Object.fromEntries(
    updates
      .find((entry) => entry['package-ecosystem'] === 'npm')
      .ignore.map((rule) => [rule['dependency-name'], rule['update-types']]),
  );
  for (const name of ['react', 'react-dom', 'react-native']) {
    assert.deepEqual(
      ignored[name],
      ['patch', 'minor', 'major'].map((level) => 'version-update:semver-' + level),
      name,
    );
  }
  assert.deepEqual(ignored['@types/node'], ['version-update:semver-major']);
});
