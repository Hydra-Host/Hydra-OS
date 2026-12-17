// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'theme-init.js'), 'utf8');

function runThemeInit() {
  new Function(source)();
}

function resetDom() {
  const doc = document.documentElement;
  for (const attr of ['data-style', 'data-color', 'data-mode', 'data-preset', 'data-theme']) {
    doc.removeAttribute(attr);
  }
  localStorage.clear();
}

afterEach(resetDom);

describe('theme-init.js', () => {
  it('applies built-in defaults when nothing is stored', () => {
    runThemeInit();
    const doc = document.documentElement;
    expect(doc.getAttribute('data-style')).toBe('retro');
    expect(doc.getAttribute('data-color')).toBe('violet');
    expect(doc.getAttribute('data-mode')).toBe('dark');
  });

  it.each(['hydraos', 'brokkr'])('applies a choice stored under the %s keys', (prefix) => {
    localStorage.setItem(`${prefix}-style`, 'modern');
    localStorage.setItem(`${prefix}-color`, 'pink');
    localStorage.setItem(`${prefix}-mode`, 'light');
    runThemeInit();
    const doc = document.documentElement;
    expect(doc.getAttribute('data-style')).toBe('modern');
    expect(doc.getAttribute('data-color')).toBe('pink');
    expect(doc.getAttribute('data-mode')).toBe('light');
  });

  it('prefers the new key over the old key', () => {
    localStorage.setItem('hydraos-color', 'green');
    localStorage.setItem('brokkr-color', 'pink');
    runThemeInit();
    expect(document.documentElement.getAttribute('data-color')).toBe('green');
  });

  it('ignores unknown stored values', () => {
    localStorage.setItem('hydraos-color', 'teal');
    runThemeInit();
    expect(document.documentElement.getAttribute('data-color')).toBe('violet');
  });

  it('removes the retired data-theme and data-preset attributes', () => {
    const doc = document.documentElement;
    doc.setAttribute('data-theme', 'hydra-dark');
    doc.setAttribute('data-preset', 'hydra');
    localStorage.setItem('brokkr-theme', 'hydra-dark');
    runThemeInit();
    expect(doc.hasAttribute('data-theme')).toBe(false);
    expect(doc.hasAttribute('data-preset')).toBe(false);
    expect(doc.getAttribute('data-style')).toBe('retro');
  });

  it('still migrates legacy theme ids', () => {
    localStorage.setItem('brokkr-theme', 'yellow');
    runThemeInit();
    const doc = document.documentElement;
    expect(doc.getAttribute('data-style')).toBe('retro');
    expect(doc.getAttribute('data-color')).toBe('gold');
    expect(doc.getAttribute('data-mode')).toBe('dark');
  });

  it('migrates the legacy solarized-light theme to the solarized color', () => {
    localStorage.setItem('brokkr-theme', 'solarized-light');
    runThemeInit();
    const doc = document.documentElement;
    expect(doc.getAttribute('data-color')).toBe('solarized');
    expect(doc.getAttribute('data-mode')).toBe('light');
  });
});
