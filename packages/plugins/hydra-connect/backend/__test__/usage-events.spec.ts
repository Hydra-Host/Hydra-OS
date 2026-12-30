// The usage catalog: every hub event core declares is subscribed, each sends exactly its documented properties,
// and no personal or free-form value from a payload (names, emails, addresses, user ids, prices, error text) reaches them.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEVICE_SUMMARY_PROPERTIES, USAGE_EVENT_PROPERTIES, USAGE_EVENT_TYPES } from '@repo/hydra-connect-client';
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';

import { USAGE_EVENT_NAMES, usageProperties, type UsageEvent } from '../usage-events';
import { DEVICE, NOW, USAGE_FIXTURES } from './usage-fixtures';

const REPO = join(__dirname, '..', '..', '..', '..', '..');
const CORE_EVENT_FILES = ['apps/api/src/events/hydraos-events.types.ts', 'packages/lifecycle/src/lifecycle-events.ts'];

function coreEventNames(): string[] {
  return CORE_EVENT_FILES.flatMap((file) =>
    [...readFileSync(join(REPO, file), 'utf8').matchAll(/^ {4}'([a-z_.]+)':/gm)].map((match) => match[1] ?? ''),
  );
}

const ids = { jobId: 'job-1', deviceId: 'device-1', deploymentId: 'deployment-1', organizationId: 'org-1' };
const fabric = { deploymentId: 'deployment-1', deviceId: 'device-1', zoneId: 'zone-1', organizationId: 'org-1', planId: 'plan-1' };
const failedDeployment = { deploymentId: 'deployment-1', customerOrganizationId: 'org-customer-1' };

const EXPECTED: { [E in UsageEvent]: Record<string, unknown> } = {
  'organization.created': { organizationId: 'org-1', tenantType: 'SupplyCustomer' },
  'organization.suspended': { organizationId: 'org-1' },
  'organization.unsuspended': { organizationId: 'org-1' },
  'member.added': { organizationId: 'org-1', role: 'Admin' },
  'member.removed': { organizationId: 'org-1' },
  'zone.created': { zoneId: 'zone-1', networkType: 'ROUTED' },
  'zone.deactivated': { zoneId: 'zone-1' },
  'zone.alert': { zoneId: 'zone-1', timeSinceHeartbeatSeconds: 600, deviceCount: 40, activeRentalsCount: 12 },
  'bridge.alert': {
    deviceId: 'device-zctrl',
    zoneId: 'zone-1',
    timeSinceLastSeenSeconds: 300,
    bridgeVersion: '2.3.1',
  },
  'zctrl.maintenance.changed': { zoneId: 'zone-1' },
  'device.failed': {
    deviceId: 'device-1',
    lifecycleJobId: 'job-1',
    ...failedDeployment,
    failureClass: 'provision_failed',
    customerImpacting: true,
  },
  'device.diagnostics.failed': {
    deviceId: 'device-1',
    episodeKey: 'diag-1',
    ...failedDeployment,
    type: 'Gpu',
    errorCount: 2,
  },
  'device.power_changed': { deviceId: 'device-1', from: 'PoweringOff', to: 'Off', source: 'bridge' },
  'lifecycle.dispatched': { ...ids, jobType: 'Commission', source: 'UI' },
  'lifecycle.deferred': { ...ids, jobType: 'Provision', source: 'API', cause: 'gate', deferredBy: 'operator-hub' },
  'cluster.attached': { deploymentId: 'deployment-1', clusterId: 'cluster-1', organizationId: 'org-1' },
  'cluster.detached': { deploymentId: 'deployment-1', clusterId: 'cluster-1', organizationId: 'org-1' },
  'deployment.fabric_applied': fabric,
  'deployment.fabric_failed': { ...fabric, operation: 'apply', errorCode: 'UFM_TIMEOUT' },
  'provision.started': {
    ...ids,
    supplierOrganizationId: 'org-supplier-1',
    internalProvision: false,
    manualBilling: false,
    billingFrequency: 'MONTHLY',
    deviceClass: 'h100-sxm-8x',
  },
  'lifecycle.completed': { ...ids, jobType: 'Commission', durationMs: null },
  'lifecycle.failed': { ...ids, jobType: 'Enrichment', aborted: true, reason: 'aborted', durationMs: 42_000 },
  'provision.completed': { ...ids, jobType: 'Provision', durationMs: 610_000 },
  'provision.failed': { ...ids, jobType: 'Provision', reason: 'bridge_failed', customerNotified: true },
  'reprovision.completed': { ...ids, jobType: 'Reprovision' },
  'deprovision.completed': { ...ids, jobType: 'Deprovision' },
  'deprovision.failed': { ...ids, jobType: 'Deprovision' },
  'deployment.interruption.scheduled': { deploymentId: 'deployment-1', organizationId: 'org-1', leadSeconds: 3600 },
  'deployment.interruption.completed': { deploymentId: 'deployment-1', organizationId: 'org-1' },
  'deployment.interruption.queued': { incomingOrgId: 'org-2', deviceId: 'device-1', delayMs: 900_000 },
};

const LISTED_PRICES = new Set(['hourlyPrice', 'floorHourlyPrice']);

function identifyingStrings(value: unknown): string[] {
  if (typeof value === 'string') return /secret|example|\d+\.\d+\.\d+\.\d+/.test(value) ? [value] : [];
  if (typeof value === 'number' && !Number.isInteger(value)) return [String(value)];
  if (Array.isArray(value)) return value.flatMap(identifyingStrings);
  if (value && typeof value === 'object' && !(value instanceof Date))
    return Object.entries(value).flatMap(([key, v]) => (LISTED_PRICES.has(key) ? [] : identifyingStrings(v)));
  return [];
}

describe('usage events', () => {
  it('subscribes to exactly the hub events core declares', () => {
    expect([...USAGE_EVENT_NAMES].sort()).toEqual([...new Set(coreEventNames())].sort());
  });

  it.each(USAGE_EVENT_NAMES)('%s sends only its picked properties', (event) => {
    expect(usageProperties(event, USAGE_FIXTURES[event], NOW)).toEqual(EXPECTED[event]);
  });

  it('the host DeviceFacts has exactly the fields the Hydra Connect device schema lists', () => {
    expect(Object.keys(DEVICE_SUMMARY_PROPERTIES)).toEqual(Object.keys(DEVICE));
  });

  it('sends exactly the event types Hydra Connect types', () => {
    expect([...USAGE_EVENT_NAMES].sort()).toEqual([...USAGE_EVENT_TYPES].sort());
  });

  it.each(USAGE_EVENT_NAMES)('%s matches the Hydra Connect ingest schema key for key', (event) => {
    const strict = z.strictObject(USAGE_EVENT_PROPERTIES[event]);
    expect(strict.safeParse(usageProperties(event, USAGE_FIXTURES[event], NOW)).success).toBe(true);
  });

  it.each(USAGE_EVENT_NAMES)('%s leaks no personal or free-form value from its payload', (event) => {
    const sent = JSON.stringify(usageProperties(event, USAGE_FIXTURES[event], NOW));
    for (const secret of identifyingStrings(USAGE_FIXTURES[event])) expect(sent).not.toContain(secret);
  });

  it('clamps an interruption already in the past to zero lead time', () => {
    const past = {
      ...USAGE_FIXTURES['deployment.interruption.scheduled'],
      interruptAt: new Date('2026-11-16T11:00:00Z'),
    };
    expect(usageProperties('deployment.interruption.scheduled', past, NOW).leadSeconds).toBe(0);
  });
});
