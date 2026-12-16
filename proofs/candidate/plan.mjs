// Scenario names, result bookkeeping and synthetic text for the single-candidate proof.
// Pure functions only, so the unit tests need no SDK download or browser.
import { completePass as complete } from '../verification/scenarios.mjs';

export const SCENARIOS = [
  'Journey: mutual verification, a held send and two-way text',
  'Restart: cold start from each persistent store',
  'Forced exits between encryption, persistence and submission',
  'Older profile restored',
  'Hostile delivery and a changed identity',
  'Expiry: what the device can delete',
];

export const completePass = (results) =>
  complete(results, Object.fromEntries(SCENARIOS.map((name) => [name, true])));

export const RUN_ERROR = 'scenario completed';

// pass: every check succeeded. STOP: a check failed. unverified: nothing observed, or the
// run itself failed before the scenario could report its own observations.
export function verdict(result) {
  if (!result || result.checks.length === 0) return 'unverified';
  const failed = result.checks.filter((entry) => !entry.ok);
  if (failed.length === 0) return 'pass';
  if (failed.some((entry) => entry.label === RUN_ERROR)) return 'unverified';
  return 'STOP';
}

// Later scenarios build on the state earlier ones leave behind. After a run error they are
// reported as not run instead of producing misleading observations.
export function recorder() {
  const results = [];
  let broken = null;
  return {
    results,
    async scenario(name, body) {
      const checks = [];
      if (broken) {
        checks.push({
          label: RUN_ERROR,
          ok: false,
          detail: 'not run after a run error in ' + broken,
        });
        const result = { name, passed: false, checks };
        results.push(result);
        return result;
      }
      const check = (label, ok, detail) => {
        checks.push({ label, ok: Boolean(ok), detail: detail === undefined ? undefined : detail });
        return Boolean(ok);
      };
      try {
        await body(check);
      } catch (error) {
        const message = String(error?.message ?? error).split('\n')[0];
        checks.push({ label: RUN_ERROR, ok: false, detail: sanitizeUrl(message) });
        broken = name;
      }
      const result = { name, passed: checks.length > 0 && checks.every((c) => c.ok), checks };
      results.push(result);
      return result;
    },
  };
}

const LINES = [
  'Synthetic note for the candidate proof.',
  'Zoë · 東京 · مرحبا · 👩🏽‍💻 · é',
  'Ελληνικά · עברית · हिन्दी · 한국어 · ไทย',
  'A tab\tand a trailing space ',
  'Combining e\u0301 and a\u030a · flag 🇳🇿 · family 👨‍👩‍👧',
  '',
];

// Long multiline Unicode text, unique per label.
export function longText(label, lines = 48) {
  const body = Array.from({ length: lines }, (_, i) => i + 1 + '. ' + LINES[i % LINES.length]);
  return [label, ...body, 'End of ' + label].join('\n');
}

export const utf8Length = (text) => new TextEncoder().encode(text).length;

// Hides the random loopback origin and path in reported errors.
export const sanitizeUrl = (text) =>
  text.replace(/http:\/\/127\.0\.0\.1:\d+\/[0-9a-f-]+\//g, 'http://127.0.0.1:PORT/RANDOM/');

// Hides the loopback port in reported profile paths.
export const sanitizePath = (path) =>
  path.replaceAll('\\', '/').replace(/127\.0\.0\.1([_:])\d+/g, '127.0.0.1$1PORT');
