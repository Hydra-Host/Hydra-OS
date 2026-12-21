'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { tier } = require('./tiers.cjs');

test('classifies core files', () => {
  assert.equal(tier('dhcp/hostname.ts'), 'core');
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
