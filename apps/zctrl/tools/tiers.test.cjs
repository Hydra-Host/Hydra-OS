'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('@typescript/native/ast');
const { API } = require('@typescript/native/sync');
const { tier, scanZctrlFiles, WIRE_MEMBERS } = require('./tiers.cjs');
const depcruise = require('../../../.dependency-cruiser.cjs');

test('classifies core files', () => {
  assert.equal(tier('dhcp/hostname.ts'), 'core');
});

test('classifies the wire seam as core', () => {
  assert.equal(tier('wire/index.ts'), 'core');
});

test('classifies both redis key builder files as core', () => {
  assert.equal(tier('common/redis/hub-wire-keys.ts'), 'core');
  assert.equal(tier('common/redis/redis-keys.ts'), 'core');
});

test('classifies workflow files', () => {
  assert.equal(tier('inference-benchmarks/inference-benchmarks.module.ts'), 'workflows');
});

test('maps svc files to features', () => {
  assert.equal(tier('dhcp/dhcp-manager.service.ts'), 'features');
  assert.equal(tier('dhcp/dhcp-atom-planner.ts'), 'features');
  assert.equal(tier('dhcp/dhcp-manager-deps.ts'), 'features');
  assert.equal(tier('dhcp/dhcp-manager-engine.ts'), 'features');
});

test('rejects unclassified files', () => {
  assert.throws(() => tier('unknown/new-file.ts'), /Unclassified zone controller file/);
});

test('classifies only the ICMP service module as features; other monitoring modules stay app', () => {
  assert.equal(tier('monitoring/icmp/icmp-service.module.ts'), 'features');
  assert.equal(tier('monitoring/icmp/icmp.module.ts'), 'app');
  assert.equal(tier('monitoring/icmp/other.module.ts'), 'app');
  assert.equal(tier('monitoring/snmp/icmp-service.module.ts'), 'app');
  assert.equal(tier('monitoring/credentials/credentials.module.ts'), 'app');
});

test('the wire seam rule exempts only the seam and tests', () => {
  const seam = depcruise.forbidden.find((rule) => rule.name === 'wire-through-seam');
  assert.equal(seam.from.pathNot, ['^apps/zctrl/src/wire/', '/__test__/', '\\.(spec|test)\\.ts$'].join('|'));
});

test('only the wire seam rule is an error', () => {
  const errors = depcruise.forbidden.filter((rule) => rule.severity === 'error').map((rule) => rule.name);
  assert.deepEqual(errors, ['wire-through-seam']);
});

const src = path.join(__dirname, '../src');
const typescript = new API();

function moduleSpecifiers(sourceFile) {
  const specifiers = [];
  const visit = (node) => {
    let literal;
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      literal = node.moduleSpecifier;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      literal = node.argument.literal;
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      literal = node.arguments[0];
    }
    if (literal && ts.isStringLiteral(literal)) {
      specifiers.push({
        text: literal.text,
        line: sourceFile.getLineAndCharacterOfPosition(literal.getStart()).line + 1,
      });
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return specifiers;
}

function resolveRelative(fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(src, path.dirname(fromFile), specifier).replace(/\.js$/, '');
  for (const candidate of [`${base}.ts`, path.join(base, 'index.ts')]) {
    if (fs.existsSync(candidate)) return path.relative(src, candidate).split(path.sep).join('/');
  }
  return null;
}

test('outside its own directory, a wire member is imported only through wire/, for values and types', () => {
  const members = new Set(WIRE_MEMBERS);
  const violations = [];
  for (const { path: file } of scanZctrlFiles()) {
    if (file.startsWith('wire/')) continue;
    const sourceFile = typescript.createSourceFile(file, fs.readFileSync(path.join(src, file), 'utf8')).sourceFile;
    for (const { text, line } of moduleSpecifiers(sourceFile)) {
      const target = resolveRelative(file, text);
      if (target && members.has(target) && path.posix.dirname(target) !== path.posix.dirname(file)) {
        violations.push(`${file}:${line} -> ${target}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});
