#!/usr/bin/env node
// writes the plugin catalog table in installing-plugins.mdx from the hydraos keys of the public plugin packages.
// usage: node plugin-catalog.mjs [--check]; --check exits 1 when the table differs from the keys.

import { readHydraosPackageMeta } from '@hydrahost/plugin-sdk';
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isPublicMirror, parseNegations, parsePathsManifest, published } from '../../../scripts/lib/public-paths.mjs';

export const DOC = 'apps/docs/content/extend/installing-plugins.mdx';
export const START = '{/* plugin-catalog:start */}';
export const END = '{/* plugin-catalog:end */}';

const DEFAULTS = new Map([
  [true, 'On'],
  [false, 'Off'],
  ['when-configured', 'When configured'],
]);

// the hub discovers only the dependencies of plugins-config; any other package needs an operator file entry.
function hubCandidates(root) {
  const pkg = JSON.parse(readFileSync(join(root, 'packages/plugins-config/package.json'), 'utf8'));
  return new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.optionalDependencies ?? {})]);
}

// the public mirror ships no .public-paths, so every package there is public.
function publicFilter(root) {
  if (isPublicMirror(root)) return () => true;
  const raw = readFileSync(join(root, '.public-paths'), 'utf8');
  const allow = parsePathsManifest(raw);
  const deny = parseNegations(raw);
  return (path) => published(path, allow, deny);
}

// same rule as overlayKey in plugins-config, whose package entry builds the whole registry when imported.
function overrideVariable(id) {
  return `HYDRAOS_PLUGIN_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_ENABLED`;
}

function catalogRows(root) {
  const candidates = hubCandidates(root);
  const isPublic = publicFilter(root);
  const rows = [];
  for (const entry of readdirSync(join(root, 'packages/plugins'), { withFileTypes: true })) {
    const path = `packages/plugins/${entry.name}/package.json`;
    if (!entry.isDirectory() || !existsSync(join(root, path)) || !isPublic(path)) continue;
    const pkg = JSON.parse(readFileSync(join(root, path), 'utf8'));
    const meta = readHydraosPackageMeta(pkg, path);
    if (meta === undefined || !candidates.has(pkg.name)) continue;
    const label = DEFAULTS.get(meta.enable);
    if (label === undefined) throw new Error(`${path}: no catalog label for hydraos.enable ${String(meta.enable)}`);
    rows.push([`\`${meta.id}\``, `\`${pkg.name}\``, label, `\`${overrideVariable(meta.id)}\``]);
  }
  return rows.sort((a, b) => a[0].localeCompare(b[0]));
}

// Match the formatter's column padding so the catalog drift check stays clean.
function renderTable(rows) {
  const header = ['Plugin', 'Package', 'Default', 'Override'];
  const widths = header.map((_, column) => Math.max(...[header, ...rows].map((row) => row[column].length)));
  const line = (cells) => `| ${cells.map((cell, column) => cell.padEnd(widths[column])).join(' | ')} |`;
  return [line(header), line(widths.map((width) => '-'.repeat(width))), ...rows.map(line)].join('\n');
}

function catalog(root) {
  const file = join(root, DOC);
  const doc = readFileSync(file, 'utf8');
  const start = doc.indexOf(START);
  const end = doc.indexOf(END);
  if (start === -1) throw new Error(`${DOC} has no ${START}`);
  if (end < start) throw new Error(`${DOC} has no ${END} after ${START}`);
  const expected = `${doc.slice(0, start + START.length)}\n\n${renderTable(catalogRows(root))}\n\n${doc.slice(end)}`;
  return { file, doc, expected };
}

export function checkCatalog(root) {
  const { doc, expected } = catalog(root);
  return doc === expected;
}

export function writeCatalog(root) {
  const { file, doc, expected } = catalog(root);
  if (doc === expected) return false;
  writeFileSync(file, expected);
  return true;
}

function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  if (process.argv.includes('--check')) {
    if (checkCatalog(root)) return;
    console.error(`${DOC} does not match the plugin keys. Run: node apps/docs/scripts/plugin-catalog.mjs`);
    process.exit(1);
  }
  console.info(writeCatalog(root) ? `updated ${DOC}` : `${DOC} is current`);
}

// run the CLI only when executed directly, so tests can import the helpers.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
