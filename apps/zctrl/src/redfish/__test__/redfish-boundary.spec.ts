import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

import { type SourceScan, scanSource } from '../../__test__/source-scan.js';

const ZCTRL_ROOT = resolve(__dirname, '..', '..', '..');
const TREE = 'src/redfish';
const ENTRY = 'src/redfish';
const SCAN_ROOTS = ['src', 'test', 'scripts'];
const TOOL_ROOTS = ['test', 'scripts'];
const ENV_HOME = 'src/redfish/redfish.config.ts';
const PRODUCTION_PACKAGES = new Set(['undici', 'zod', '@repo/redfish-identity', '@repo/utils']);
const TEST_PACKAGES = new Set([...PRODUCTION_PACKAGES, '@repo/redfish-identity/testing', 'vitest']);
const LEGACY_FILES = new Set([
  'src/redfish/bmc-coordinates.ts',
  'src/redfish/index.ts',
  'src/redfish/redact.ts',
  'src/redfish/redfish.config.ts',
]);

const RATCHET: readonly string[] = [
  'inbound src/monitoring/device-health/redfish-ping.ts -> src/redfish/bmc-coordinates',
  'inbound src/monitoring/device-health/redfish-ping.ts -> src/redfish/redfish.config',
  'inbound src/oob/redfish-operations.ts -> src/redfish/vendor/base/tee',
  'inbound src/oob/redfish.service.ts -> src/redfish/vendor/base/tee',
  'inbound src/oob/redfish/steps/tee-config.step.ts -> src/redfish/vendor/base/tee',
  'inbound src/ssh/ssh.config.ts -> src/redfish/redfish.config',
  'inbound src/sync/sync.config.ts -> src/redfish/redfish.config',
  'inbound src/zctrl-network/network-scan.service.ts -> src/redfish/bmc-coordinates',
  'inbound src/zctrl-network/network-scan.service.ts -> src/redfish/redfish.config',
  'inbound src/zctrl-network/scan-budget.ts -> src/redfish/bmc-coordinates',
  'inbound test/corpus-generators/generate-fixtures.gen.ts -> src/redfish/vendor/base/base',
  'outbound src/redfish/__test__/dell-lib.test.ts -> src/oob/oob.config',
  'outbound src/redfish/bmc-coordinates.ts -> @repo/monitoring-common',
  'outbound src/redfish/redfish.config.ts -> @repo/monitoring-common',
  'outbound src/redfish/redfish.config.ts -> @repo/monitoring-common',
  'outbound src/redfish/vendor/base/base.ts -> src/common/env-utils',
  'outbound src/redfish/vendor/base/base.ts -> src/logger/logger.service',
  'outbound src/redfish/vendor/dell/lib.ts -> src/oob/oob.config',
  'env src/redfish/bmc-coordinates.ts',
  'env src/redfish/bmc-coordinates.ts',
  'env src/redfish/vendor/base/base.ts',
];

interface BoundaryRule {
  readonly appliesTo: (file: string) => boolean;
  readonly findings: (file: string, scan: SourceScan) => string[];
}

function isInTree(path: string): boolean {
  return path === TREE || path.startsWith(`${TREE}/`);
}

function isInTransport(path: string): boolean {
  return path === `${TREE}/transport` || path.startsWith(`${TREE}/transport/`);
}

function isTestFile(path: string): boolean {
  return /(^|\/)__test__\//.test(path) || /\.(spec|test)\.ts$/.test(path);
}

function isToolFile(path: string): boolean {
  return TOOL_ROOTS.some((root) => path.startsWith(`${root}/`));
}

function isTreeTestHelper(path: string): boolean {
  return path.startsWith(`${TREE}/__test__/`);
}

function isTreeProduction(path: string): boolean {
  return isInTree(path) && !isTestFile(path);
}

function isLegacy(path: string): boolean {
  return LEGACY_FILES.has(path) || path.startsWith(`${TREE}/vendor/`);
}

function resolveTarget(file: string, specifier: string): string | null {
  let target: string;
  if (specifier.startsWith('.')) target = posix.join(posix.dirname(file), specifier);
  else if (specifier === 'src' || specifier.startsWith('src/')) target = posix.normalize(specifier);
  else if (specifier === '@' || specifier.startsWith('@/')) target = posix.join('src', specifier.slice(1));
  else return null;
  return target.replace(/\.(js|ts)$/, '').replace(/\/index$/, '');
}

function treeTargets(file: string, scan: SourceScan, valueOnly = false): string[] {
  return scan.edges
    .filter((edge) => !valueOnly || !edge.typeOnly)
    .map((edge) => resolveTarget(file, edge.specifier))
    .filter((target): target is string => target !== null && isInTree(target));
}

function outboundTarget(file: string, specifier: string): string | null {
  if (specifier.startsWith('node:')) return null;
  const target = resolveTarget(file, specifier);
  if (target === null) {
    const allowed = isTestFile(file) ? TEST_PACKAGES : PRODUCTION_PACKAGES;
    return allowed.has(specifier) ? null : specifier;
  }
  if (isInTree(target)) return null;
  if (isTestFile(file) && (target.startsWith('src/__test__/') || specifier.endsWith('.json'))) return null;
  return target;
}

function repeat(count: number, entry: string): string[] {
  return Array.from({ length: count }, () => entry);
}

const RULES: readonly BoundaryRule[] = [
  {
    appliesTo: (file) => !isInTree(file) && !isTestFile(file),
    findings: (file, scan) =>
      treeTargets(file, scan)
        .filter((target) => target !== ENTRY && !(isToolFile(file) && isTreeTestHelper(target)))
        .map((target) => `inbound ${file} -> ${target}`),
  },
  {
    appliesTo: isInTree,
    findings: (file, scan) =>
      scan.edges
        .map((edge) => outboundTarget(file, edge.specifier))
        .filter((target): target is string => target !== null)
        .map((target) => `outbound ${file} -> ${target}`),
  },
  {
    appliesTo: (file) => isTreeProduction(file) && file !== ENV_HOME,
    findings: (file, scan) => repeat(scan.envReads, `env ${file}`),
  },
  {
    appliesTo: (file) => isTreeProduction(file) && !isLegacy(file),
    findings: (file, scan) => [
      ...repeat(scan.clockReads, `clock ${file}`),
      ...scan.edges
        .filter((edge) => edge.specifier.startsWith('node:timers'))
        .map((edge) => `clock ${file} -> ${edge.specifier}`),
    ],
  },
  {
    appliesTo: (file) => isTreeProduction(file) && isInTransport(file),
    findings: (file, scan) =>
      treeTargets(file, scan)
        .filter((target) => !isInTransport(target))
        .map((target) => `layer ${file} -> ${target}`),
  },
  {
    appliesTo: (file) => isTreeProduction(file) && /^src\/redfish\/stacks\/[^/]+\//.test(file),
    findings: (file, scan) =>
      treeTargets(file, scan, true)
        .filter((target) => !target.startsWith(`${TREE}/stacks/`))
        .map((target) => `layer ${file} -> ${target}`),
  },
  {
    appliesTo: (file) => isTreeProduction(file) && file.endsWith('.types.ts'),
    findings: (file, scan) => [
      ...scan.edges.filter((edge) => !edge.typeOnly).map((edge) => `types ${file} -> ${edge.specifier}`),
      ...repeat(scan.runtimeStatements, `types ${file}`),
    ],
  },
];

function findingsFor(file: string, source: string): string[] {
  const rules = RULES.filter((rule) => rule.appliesTo(file));
  if (rules.length === 0) return [];
  const scan = scanSource(file, source);
  return rules.flatMap((rule) => rule.findings(file, scan));
}

function readZctrlFile(file: string): string {
  return readFileSync(join(ZCTRL_ROOT, file), 'utf8');
}

function zctrlSourceFiles(): string[] {
  return SCAN_ROOTS.filter((root) => existsSync(join(ZCTRL_ROOT, root))).flatMap((root) =>
    readdirSync(join(ZCTRL_ROOT, root), { recursive: true, encoding: 'utf8' })
      .filter((name) => /\.[cm]?[jt]s$/.test(name))
      .map((name) => posix.join(root, name.split(sep).join('/'))),
  );
}

function observedFindings(): string[] {
  return zctrlSourceFiles().flatMap((file) => {
    const source = readZctrlFile(file);
    return isInTree(file) || source.includes('redfish') ? findingsFor(file, source) : [];
  });
}

function unmatched(entries: readonly string[], against: readonly string[]): string[] {
  const remaining = [...against];
  return entries.filter((entry) => {
    const index = remaining.indexOf(entry);
    if (index === -1) return true;
    remaining.splice(index, 1);
    return false;
  });
}

describe('redfish import boundary on the zone controller source', () => {
  const observed = observedFindings();

  it('walks the test and script trees as well as src', () => {
    expect(zctrlSourceFiles()).toEqual(
      expect.arrayContaining(['src/redfish/index.ts', 'test/setup/mock-redis-bullmq.ts']),
    );
  });

  it('adds no exception beyond the ratchet', () => {
    expect(unmatched(observed, RATCHET)).toEqual([]);
  });

  it('lists no exception the code no longer has', () => {
    expect(unmatched(RATCHET, observed)).toEqual([]);
  });

  it('sees the app imports that go through redfish/index and passes them', () => {
    const oobModule = 'src/oob/oob.module.ts';
    const source = readZctrlFile(oobModule);
    const targets = scanSource(oobModule, source).edges.map((edge) => resolveTarget(oobModule, edge.specifier));
    expect(targets).toContain(ENTRY);
    expect(findingsFor(oobModule, source)).toEqual([]);
  });

  it('passes app modules under oob/redfish and redfish-workflow, which sit outside the tree', () => {
    const files = ['src/oob/redfish/steps/disable-os-boot.step.ts', 'src/redfish-workflow/redfish.workflow.ts'];
    expect(files.flatMap((file) => findingsFor(file, readZctrlFile(file)))).toEqual([]);
  });
});

describe('redfish boundary rules', () => {
  it('refuses a deep import into the tree from app code, by relative path or alias', () => {
    const source = [
      "import { sleep } from '../redfish/vendor/base/base.js';",
      "import type { TeeSetResult } from 'src/redfish/vendor/base/tee';",
      "export const redact = () => import('@/redfish/redact');",
      "export type DellLib = typeof import('../redfish/vendor/dell/lib.js');",
      "export const config = require('../redfish/redfish.config');",
    ].join('\n');
    expect(findingsFor('src/oob/new-feature.service.ts', source)).toEqual([
      'inbound src/oob/new-feature.service.ts -> src/redfish/vendor/base/base',
      'inbound src/oob/new-feature.service.ts -> src/redfish/vendor/base/tee',
      'inbound src/oob/new-feature.service.ts -> src/redfish/redact',
      'inbound src/oob/new-feature.service.ts -> src/redfish/vendor/dell/lib',
      'inbound src/oob/new-feature.service.ts -> src/redfish/redfish.config',
    ]);
  });

  it('accepts app imports through redfish/index and lookalike redfish directories', () => {
    const source = [
      "import { RedfishDevice } from '../redfish/index.js';",
      "import { RedfishBootHandler } from '../redfish';",
      "import { TeeConfigStep } from './redfish/steps/tee-config.step';",
      "import { decideTeeAction } from '../oob/redfish/decide-tee-action.js';",
      "import { buildRedfishSaga } from '../redfish-workflow/redfish.workflow';",
    ].join('\n');
    expect(findingsFor('src/oob/new-feature.service.ts', source)).toEqual([]);
  });

  it('leaves test files outside the tree free to reach tree internals', () => {
    const source = "import { transcriptRequester } from '../../../redfish/__test__/corpus/replay.js';";
    expect(findingsFor('src/oob/redfish/__test__/tee-config.golden.spec.ts', source)).toEqual([]);
  });

  it('lets the test and script trees reach tree test helpers and nothing else past redfish/index', () => {
    const source = [
      "import { transcriptPath } from '../../src/redfish/__test__/corpus/corpus-config';",
      "import type { JsonRecord } from '../../src/redfish/index.js';",
      "import { resolveAttributeName } from '../../src/redfish/vendor/supermicro/tee-attributes';",
      "vi.mock(import('../../src/redfish/vendor/base/base.js'));",
    ].join('\n');
    expect(findingsFor('test/corpus-generators/minimize.ts', source)).toEqual([
      'inbound test/corpus-generators/minimize.ts -> src/redfish/vendor/supermicro/tee-attributes',
      'inbound test/corpus-generators/minimize.ts -> src/redfish/vendor/base/base',
    ]);
    const scriptSource = "import { replayDiscovery } from '../src/redfish/__test__/corpus/replay.js';";
    const appSource = "import { replayDiscovery } from '../redfish/__test__/corpus/replay.js';";
    expect(findingsFor('scripts/probe.ts', scriptSource)).toEqual([]);
    expect(findingsFor('src/oob/new-feature.service.ts', appSource)).toEqual([
      'inbound src/oob/new-feature.service.ts -> src/redfish/__test__/corpus/replay',
    ]);
  });

  it('refuses Nest, the wire package, app paths and vitest from production files in the tree', () => {
    const source = [
      "import { Injectable } from '@nestjs/common';",
      "import type { BiosIntent } from '@repo/hub-zctrl-protocol';",
      "import { runLongWait } from '../../saga-framework/run-long-wait.js';",
      "import { getLogger } from '../../logger/logger.service.js';",
      "import { describe } from 'vitest';",
    ].join('\n');
    expect(findingsFor('src/redfish/bios/planner.ts', source)).toEqual([
      'outbound src/redfish/bios/planner.ts -> @nestjs/common',
      'outbound src/redfish/bios/planner.ts -> @repo/hub-zctrl-protocol',
      'outbound src/redfish/bios/planner.ts -> src/saga-framework/run-long-wait',
      'outbound src/redfish/bios/planner.ts -> src/logger/logger.service',
      'outbound src/redfish/bios/planner.ts -> vitest',
    ]);
  });

  it('accepts node builtins, the allowed packages and tree-relative imports in production files', () => {
    const source = [
      "import { createHash } from 'node:crypto';",
      "import { Agent } from 'undici';",
      "import { z } from 'zod';",
      "import { decideStack } from '@repo/redfish-identity';",
      "import { isRecord } from '@repo/utils';",
      "import type { JsonRecord } from '../vendor/base/base.js';",
      "import { BMC_STACKS } from '../stacks/index.js';",
    ].join('\n');
    expect(findingsFor('src/redfish/bios/planner.ts', source)).toEqual([]);
  });

  it('accepts the identity vectors in tree tests and refuses them in production files', () => {
    const source = "import { IDENTITY_VECTORS } from '@repo/redfish-identity/testing';";
    expect(findingsFor('src/redfish/__test__/new.spec.ts', source)).toEqual([]);
    expect(findingsFor('src/redfish/session/new.ts', source)).toEqual([
      'outbound src/redfish/session/new.ts -> @repo/redfish-identity/testing',
    ]);
  });

  it('accepts vitest, src/__test__ helpers and JSON fixtures in tree tests and refuses other app imports', () => {
    const allowed = [
      "import { describe, expect, it } from 'vitest';",
      "import { loadCorpus } from '../../__test__/load-corpus.js';",
      "import tree from './fixtures/supermicro-x13-assumed-names.redfish-tree.json';",
      "import { readFileSync } from 'node:fs';",
    ].join('\n');
    const refused = [
      "import { Test } from '@nestjs/testing';",
      "import { RedfishService } from '../../oob/redfish.service.js';",
      "vi.mock('../../logger/logger.service.js');",
    ].join('\n');
    expect(findingsFor('src/redfish/__test__/new.spec.ts', allowed)).toEqual([]);
    expect(findingsFor('src/redfish/__test__/new.spec.ts', refused)).toEqual([
      'outbound src/redfish/__test__/new.spec.ts -> @nestjs/testing',
      'outbound src/redfish/__test__/new.spec.ts -> src/oob/redfish.service',
      'outbound src/redfish/__test__/new.spec.ts -> src/logger/logger.service',
    ]);
  });

  it('refuses a process.env read in production files outside redfish.config.ts', () => {
    const source = [
      'export const port = process.env.SIM_REDFISH_PORT;',
      "export const env = process['env'];",
      'export function readPort(env: NodeJS.ProcessEnv): string | undefined {',
      '  return env.SIM_REDFISH_PORT;',
      '}',
    ].join('\n');
    expect(findingsFor('src/redfish/identity/resolve.ts', source)).toEqual([
      'env src/redfish/identity/resolve.ts',
      'env src/redfish/identity/resolve.ts',
    ]);
    expect(findingsFor('src/redfish/redfish.config.ts', source)).toEqual([]);
    expect(findingsFor('src/redfish/__test__/resolve.spec.ts', source)).toEqual([]);
  });

  it('refuses a clock or timer in new tree code and leaves the legacy vendor tree alone', () => {
    const source = [
      "import { scheduler } from 'node:timers/promises';",
      'export async function settle(): Promise<number> {',
      '  await new Promise((resolve) => setTimeout(resolve, 10));',
      '  await scheduler.wait(10);',
      '  return Date.now() - new Date().getTime();',
      '}',
    ].join('\n');
    expect(findingsFor('src/redfish/recovery/settle.ts', source)).toEqual([
      'clock src/redfish/recovery/settle.ts',
      'clock src/redfish/recovery/settle.ts',
      'clock src/redfish/recovery/settle.ts',
      'clock src/redfish/recovery/settle.ts -> node:timers/promises',
    ]);
    expect(findingsFor('src/redfish/vendor/base/reboot-helpers.ts', source)).toEqual([]);
  });

  it('accepts injected timing, parsed BMC timestamps and request timeouts in new tree code', () => {
    const source = [
      'export async function settle(timing: { now(): number; sleep(ms: number): Promise<void> }, at: string): Promise<number> {',
      '  await timing.sleep(10);',
      '  request.setTimeout(5_000);',
      '  return timing.now() - new Date(at).getTime();',
      '}',
    ].join('\n');
    expect(findingsFor('src/redfish/recovery/settle.ts', source)).toEqual([]);
  });

  it('keeps transport/ free of every other tree module', () => {
    const source = [
      "import { Agent } from 'undici';",
      "import { classifyFailure } from './failure.js';",
      "import { buildRedfishConfig } from '../redfish.config.js';",
      "import type { JsonRecord } from '../vendor/base/base.js';",
    ].join('\n');
    expect(findingsFor('src/redfish/transport/bmc-client.ts', source)).toEqual([
      'layer src/redfish/transport/bmc-client.ts -> src/redfish/redfish.config',
      'layer src/redfish/transport/bmc-client.ts -> src/redfish/vendor/base/base',
    ]);
  });

  it('keeps per-stack data free of runtime imports from tree services', () => {
    const source = [
      "import type { StackDialect } from '../../bios/stack-dialect.types.js';",
      "import { INTEL_TEE_IDS } from '../shared/tee-ids.js';",
      "import { isRecord } from '@repo/utils';",
      "import { planStages } from '../../bios/planner.js';",
    ].join('\n');
    expect(findingsFor('src/redfish/stacks/idrac9/bios-dialect.ts', source)).toEqual([
      'layer src/redfish/stacks/idrac9/bios-dialect.ts -> src/redfish/bios/planner',
    ]);
    expect(findingsFor('src/redfish/stacks/index.ts', "import { dell } from '../vendor/dell/index.js';")).toEqual([]);
  });

  it('keeps *.types.ts files free of runtime code and value imports', () => {
    const typesOnly = [
      "import type { BiosSettingId } from '@repo/utils';",
      "import type { JsonRecord } from '../vendor/base/base.js';",
      'export type Signal = (docs: JsonRecord) => boolean;',
      'export interface StageStep {',
      '  readonly set: BiosSettingId;',
      '}',
    ].join('\n');
    const withValues = [
      "import { BIOS_SETTING_IDS } from '@repo/utils';",
      'export type StageStep = { readonly set: string };',
      'export const DEFAULT_STAGE: StageStep = { set: BIOS_SETTING_IDS[0] };',
    ].join('\n');
    expect(findingsFor('src/redfish/bios/stack-dialect.types.ts', typesOnly)).toEqual([]);
    expect(findingsFor('src/redfish/bios/stack-dialect.types.ts', withValues)).toEqual([
      'types src/redfish/bios/stack-dialect.types.ts -> @repo/utils',
      'types src/redfish/bios/stack-dialect.types.ts',
    ]);
  });
});
