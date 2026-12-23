// One palette, the same in TypeScript and CSS, readable in both themes.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { palette, type ColorName } from '../apps/client/src/platform/palette.ts';

const themes = ['light', 'dark'] as const;

/** WCAG relative luminance of `#RRGGBB`. */
function luminance(color: string) {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const value = parseInt(color.slice(at, at + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string) {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y) as [number, number];
  return (high + 0.05) / (low + 0.05);
}

const text: [ColorName, ColorName[]][] = [
  ['ink', ['canvas', 'surface', 'soft', 'tint']],
  ['muted', ['canvas', 'surface', 'soft', 'tint', 'line']],
  ['accent', ['canvas', 'surface', 'soft', 'tint']],
  ['fail', ['canvas', 'surface', 'soft', 'tint']],
  ['onMain', ['main', 'pressed']],
  ['railInk', ['rail', 'railHover']],
  ['heroInk', ['hero']],
  ['onHeroMain', ['heroMain', 'heroPressed']],
  ['warnInk', ['warnBack']],
];

test('text keeps AA contrast and field outlines stay visible in both themes', () => {
  for (const theme of themes) {
    const of = palette[theme];
    for (const [front, backs] of text)
      for (const back of backs)
        assert.ok(contrast(of[front], of[back]) >= 4.5, `${theme}: ${front} on ${back}`);
    for (const back of ['canvas', 'surface'] as const)
      assert.ok(contrast(of.field, of[back]) >= 3, `${theme}: field on ${back}`);
  }
});

test('the stylesheet holds the same values as the palette', () => {
  const css = readFileSync('apps/client/src/platform/palette.css', 'utf8');
  const [light, dark] = css.split(":root[data-theme='dark']") as [string, string];
  for (const [theme, block] of [
    ['light', light],
    ['dark', dark],
  ] as const) {
    const found = Object.fromEntries(
      [...block.matchAll(/--([a-z-]+): (#[0-9a-f]+);/g)].map(([, name, value]) => [
        name!.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()),
        value!.toUpperCase(),
      ]),
    );
    assert.deepEqual(found, palette[theme], theme);
  }
  assert.doesNotMatch(css, /prefers-color-scheme/);
});

test('no screen writes its own color', () => {
  const root = 'apps/client/src/';
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.tsx')) continue;
    assert.doesNotMatch(readFileSync(root + file, 'utf8'), /#[0-9a-f]{6}\b|rgba?\(/i, file);
  }
});
