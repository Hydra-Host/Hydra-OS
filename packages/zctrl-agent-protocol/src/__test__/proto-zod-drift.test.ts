import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { FAILURE_DETAIL_LEVELS } from '../failure-detail.js';
import { ConsoleProfile, operations as consoleOperations } from '../operations/console.js';
import { deployOS, installLuksScripts } from '../operations/deploy.js';
import { operations } from '../operations/index.js';
import {
  BootstrapCaCertificate,
  BootstrapElasticAgent,
  BootstrapHostVolume,
  FIREWALL_STEP_NAMES,
  FirewallAction,
  FirewallDefaultAction,
  FirewallForwarding,
  FirewallNatMasquerade,
  FirewallPortRange,
  FirewallProtocol,
  FirewallRule,
  FirewallStepStatus,
  IP_ADDRESS_ORIGINS,
  IP_FAMILIES,
  NETPLAN_TRIAL_KINDS,
  NETWORK_CONFIG_STEP_NAMES,
  NETWORK_INTERFACE_KINDS,
  NON_KEYPAIR_SECRET_KINDS,
  NetplanFileDigest,
  NetplanFilePair,
  NetplanTrialState,
  SetupSecretKind,
  operations as setupOperations,
} from '../operations/setup.js';
import { DiskLayout, DiskReport, EncryptedVolume, ResolvedDiskLayout, wipeDisks } from '../operations/storage.js';

import { protoFieldNames, protoMessageFields, repoRoot } from './proto-parse.utils.js';

function capitalize(s: string): string {
  return s.length === 0 ? s : s[0]!.toUpperCase() + s.slice(1).toLowerCase();
}

function toPascalCase(s: string): string {
  return s
    .split(/[_-]|(?<=[a-z0-9])(?=[A-Z])/)
    .filter((seg) => seg.length > 0)
    .map(capitalize)
    .join('');
}

function readAllOperationMessages(): Set<string> {
  const opsDir = join(repoRoot(), 'proto', 'brokkr', 'agent', 'v1', 'operations');
  const messages = new Set<string>();
  for (const entry of readdirSync(opsDir)) {
    if (!entry.endsWith('.proto')) continue;
    const content = readFileSync(join(opsDir, entry), 'utf-8');
    for (const match of content.matchAll(/^message\s+([A-Z][A-Za-z0-9]+)/gm)) {
      messages.add(match[1]!);
    }
  }
  return messages;
}

// Union-aware key extraction: a discriminated union's field set is the union of its options' keys.
function zodFieldKeys(schema: z.ZodTypeAny): string[] {
  if (schema instanceof z.ZodDiscriminatedUnion) {
    const keys = new Set<string>();
    for (const option of schema.options as z.ZodTypeAny[]) {
      for (const key of zodObjectKeys(option)) keys.add(key);
    }
    return [...keys];
  }
  return zodObjectKeys(schema);
}

function zodObjectKeys(schema: z.ZodTypeAny): string[] {
  let s: z.ZodTypeAny = schema;
  for (;;) {
    if (s instanceof z.ZodEffects) {
      s = (s as z.ZodEffects<z.ZodTypeAny>).innerType();
    } else if (
      !(s instanceof z.ZodObject) &&
      'unwrap' in (s as object) &&
      typeof (s as { unwrap?: unknown }).unwrap === 'function'
    ) {
      s = (s as unknown as { unwrap: () => z.ZodTypeAny }).unwrap();
    } else {
      break;
    }
  }
  if (!(s instanceof z.ZodObject)) throw new Error('expected a ZodObject');
  return Object.keys((s as z.ZodObject<z.ZodRawShape>).shape);
}

function expectedProtoNames(zodKey: string): { input: string; output: string } {
  const dot = zodKey.indexOf('.');
  if (dot === -1) {
    throw new Error(`malformed Zod operation key (expected 'namespace.op'): ${zodKey}`);
  }
  const ns = zodKey.slice(0, dot);
  const op = zodKey.slice(dot + 1);
  const base = toPascalCase(ns) + toPascalCase(op);
  return { input: `${base}Input`, output: `${base}Output` };
}

describe('proto ↔ zod operation drift', () => {
  const protoMessages = readAllOperationMessages();

  const KNOWN_DRIFT = new Set<string>(['diagnostic.write_serial_tokens']);

  it('every Zod operation has a matching proto Input/Output pair', () => {
    const missing: string[] = [];
    for (const key of Object.keys(operations)) {
      if (KNOWN_DRIFT.has(key)) continue;
      const { input, output } = expectedProtoNames(key);
      if (!protoMessages.has(input)) missing.push(`${key} → ${input}`);
      if (!protoMessages.has(output)) missing.push(`${key} → ${output}`);
    }
    expect(missing, `proto messages missing for Zod ops:\n  ${missing.join('\n  ')}`).toEqual([]);
  });

  it('every proto Input/Output pair has a matching Zod operation', () => {
    const zodExpected = new Set<string>();
    for (const key of Object.keys(operations)) {
      const { input, output } = expectedProtoNames(key);
      zodExpected.add(input);
      zodExpected.add(output);
    }
    const orphans: string[] = [];
    for (const msg of protoMessages) {
      if (!msg.endsWith('Input')) continue;
      const pair = msg.replace(/Input$/, 'Output');
      if (!protoMessages.has(pair)) continue;
      if (!zodExpected.has(msg)) orphans.push(msg);
      if (!zodExpected.has(pair)) orphans.push(pair);
    }
    expect(orphans, `proto operation messages with no Zod counterpart:\n  ${orphans.join('\n  ')}`).toEqual([]);
  });
});

describe('proto ↔ zod field parity (disk-options reusable messages)', () => {
  const storageProto = readFileSync(
    join(repoRoot(), 'proto', 'brokkr', 'agent', 'v1', 'operations', 'storage.proto'),
    'utf-8',
  );

  const cases: Array<{ proto: string; zod: z.ZodTypeAny; label: string; mustInclude: string[] }> = [
    {
      proto: 'StorageDiskLayout',
      zod: DiskLayout,
      label: 'DiskLayout',
      mustInclude: ['fs_type', 'mountpoint', 'wipe', 'disks'],
    },
    {
      proto: 'StorageResolvedDiskLayout',
      zod: ResolvedDiskLayout,
      label: 'ResolvedDiskLayout',
      mustInclude: ['fs_type', 'mountpoint', 'wipe', 'disks', 'size_bytes'],
    },
    {
      proto: 'StorageDiskReport',
      zod: DiskReport,
      label: 'DiskReport',
      mustInclude: ['wipe_error', 'verification', 'result'],
    },
  ];

  for (const { proto, zod, label, mustInclude } of cases) {
    it(`${label}: proto field set equals the Zod field set`, () => {
      const protoFields = new Set(protoFieldNames(storageProto, proto));
      const zodFields = new Set(zodObjectKeys(zod));

      const missingFromProto = [...zodFields].filter((f) => !protoFields.has(f));
      const missingFromZod = [...protoFields].filter((f) => !zodFields.has(f));

      expect(
        missingFromProto,
        `${label}: Zod fields with no matching ${proto} proto field: ${missingFromProto.join(', ')}`,
      ).toEqual([]);
      expect(
        missingFromZod,
        `${label}: ${proto} proto fields with no matching Zod field: ${missingFromZod.join(', ')}`,
      ).toEqual([]);
    });

    it(`${label}: carries the data-loss-critical fields on both sides`, () => {
      const protoFields = new Set(protoFieldNames(storageProto, proto));
      const zodFields = new Set(zodObjectKeys(zod));
      for (const f of mustInclude) {
        expect(protoFields.has(f), `${proto} proto must declare field "${f}"`).toBe(true);
        expect(zodFields.has(f), `${label} Zod must declare field "${f}"`).toBe(true);
      }
    });
  }

  const deployProto = readFileSync(
    join(repoRoot(), 'proto', 'brokkr', 'agent', 'v1', 'operations', 'deploy.proto'),
    'utf-8',
  );

  const deployCases: Array<{ proto: string; zod: z.ZodTypeAny; label: string }> = [
    { proto: 'DeployInstallLuksScriptsInput', zod: installLuksScripts.input, label: 'installLuksScripts' },
    { proto: 'DeployDeployOsInput', zod: deployOS.input, label: 'deployOS' },
  ];

  for (const { proto, zod, label } of deployCases) {
    it(`${label}: carries rekey_volumes on both sides`, () => {
      const protoFields = new Set(protoFieldNames(deployProto, proto));
      const zodFields = new Set(zodObjectKeys(zod));
      expect(protoFields.has('rekey_volumes'), `${proto} proto must declare field "rekey_volumes"`).toBe(true);
      expect(zodFields.has('rekey_volumes'), `${label} Zod must declare field "rekey_volumes"`).toBe(true);
    });
  }

  it('EncryptedVolume: proto field set equals the Zod field set', () => {
    const protoFields = new Set(protoFieldNames(deployProto, 'DeployEncryptedVolumeConfig'));
    const zodFields = new Set(zodObjectKeys(EncryptedVolume));
    const missingFromProto = [...zodFields].filter((f) => !protoFields.has(f));
    const missingFromZod = [...protoFields].filter((f) => !zodFields.has(f));
    expect(
      missingFromProto,
      `EncryptedVolume Zod fields with no matching DeployEncryptedVolumeConfig proto field: ${missingFromProto.join(', ')}`,
    ).toEqual([]);
    expect(
      missingFromZod,
      `DeployEncryptedVolumeConfig proto fields with no matching EncryptedVolume Zod field: ${missingFromZod.join(', ')}`,
    ).toEqual([]);
    expect(protoFields.has('luks_uuid'), 'DeployEncryptedVolumeConfig proto must declare field "luks_uuid"').toBe(true);
    expect(zodFields.has('luks_uuid'), 'EncryptedVolume Zod must declare field "luks_uuid"').toBe(true);
  });

  it('wipeDisks: carries full_wipe on both sides', () => {
    const protoFields = new Set(protoFieldNames(storageProto, 'StorageWipeDisksInput'));
    const zodFields = new Set(zodObjectKeys(wipeDisks.input));
    expect(protoFields.has('full_wipe'), 'StorageWipeDisksInput proto must declare field "full_wipe"').toBe(true);
    expect(zodFields.has('full_wipe'), 'wipeDisks Zod must declare field "full_wipe"').toBe(true);
  });

  it('StorageWipeError sub-message matches the Zod wipe_error sub-object', () => {
    const protoFields = new Set(protoFieldNames(storageProto, 'StorageWipeError'));
    const wipeError = (DiskReport as z.ZodObject<z.ZodRawShape>).shape['wipe_error'];
    const zodFields = new Set(zodObjectKeys(wipeError as z.ZodTypeAny));
    expect([...zodFields].sort()).toEqual([...protoFields].sort());
  });
});

describe('proto ↔ zod field parity (setup.* inputs)', () => {
  const setupProto = readFileSync(
    join(repoRoot(), 'proto', 'brokkr', 'agent', 'v1', 'operations', 'setup.proto'),
    'utf-8',
  );

  const factsInterface = setupOperations.collectNetworkFacts.output.shape.interfaces.element;
  const cases: Array<{ proto: string; zod: z.ZodTypeAny; label: string }> = [
    { proto: 'SetupBootstrapHostInput', zod: setupOperations.bootstrapHost.input, label: 'bootstrapHost' },
    // The reusable bootstrap sub-messages, so drift inside shared_volumes /
    // ca_certificates entries is caught, not just the opaque parent field names.
    { proto: 'SetupHostVolume', zod: BootstrapHostVolume, label: 'BootstrapHostVolume' },
    { proto: 'SetupCaCertificate', zod: BootstrapCaCertificate, label: 'BootstrapCaCertificate' },
    { proto: 'SetupElasticAgent', zod: BootstrapElasticAgent, label: 'BootstrapElasticAgent' },
    { proto: 'SetupDeliverZoneFactsInput', zod: setupOperations.deliverZoneFacts.input, label: 'deliverZoneFacts' },
    {
      proto: 'SetupDeliverStaticSecretsInput',
      zod: setupOperations.deliverStaticSecrets.input,
      label: 'deliverStaticSecrets',
    },
    {
      proto: 'SetupDeliverNetbirdSetupKeyInput',
      zod: setupOperations.deliverNetbirdSetupKey.input,
      label: 'deliverNetbirdSetupKey',
    },
    {
      proto: 'SetupDeliverNomadCertsInput',
      zod: setupOperations.deliverNomadCerts.input,
      label: 'deliverNomadCerts',
    },
    {
      proto: 'SetupDeliverZctrlTlsInput',
      zod: setupOperations.deliverZctrlTls.input,
      label: 'deliverZctrlTls',
    },
    {
      proto: 'SetupDeliverNetworkConfigInput',
      zod: setupOperations.deliverNetworkConfig.input,
      label: 'deliverNetworkConfig',
    },
    {
      proto: 'SetupCollectNetworkPathInput',
      zod: setupOperations.collectNetworkPath.input,
      label: 'collectNetworkPath',
    },
    // Output listed too: the hub stores these fields on the device record.
    {
      proto: 'SetupCollectNetworkPathOutput',
      zod: setupOperations.collectNetworkPath.output,
      label: 'collectNetworkPath.output',
    },
    {
      proto: 'SetupInspectNetworkConfigInput',
      zod: setupOperations.inspectNetworkConfig.input,
      label: 'inspectNetworkConfig',
    },
    {
      proto: 'SetupInspectNetworkConfigOutput',
      zod: setupOperations.inspectNetworkConfig.output,
      label: 'inspectNetworkConfig.output',
    },
    // The sub-messages too: drift inside a digest or the trial state is caught, not just
    // the opaque parent field names.
    {
      proto: 'SetupNetplanFileDigest',
      zod: NetplanFileDigest,
      label: 'NetplanFileDigest',
    },
    {
      proto: 'SetupNetplanFilePair',
      zod: NetplanFilePair,
      label: 'NetplanFilePair',
    },
    {
      proto: 'SetupNetplanTrialState',
      zod: NetplanTrialState,
      label: 'NetplanTrialState',
    },
    {
      proto: 'SetupCollectNetworkFactsInput',
      zod: setupOperations.collectNetworkFacts.input,
      label: 'collectNetworkFacts',
    },
    {
      proto: 'SetupCollectNetworkFactsOutput',
      zod: setupOperations.collectNetworkFacts.output,
      label: 'collectNetworkFacts.output',
    },
    { proto: 'SetupNetworkFactsInterface', zod: factsInterface, label: 'collectNetworkFacts.interface' },
    {
      proto: 'SetupNetworkFactsAddress',
      zod: factsInterface.shape.addresses.element,
      label: 'collectNetworkFacts.address',
    },
    { proto: 'SetupNetworkFactsBond', zod: factsInterface.shape.bond.unwrap(), label: 'collectNetworkFacts.bond' },
    { proto: 'SetupNetworkFactsVlan', zod: factsInterface.shape.vlan.unwrap(), label: 'collectNetworkFacts.vlan' },
    {
      proto: 'SetupNetworkFactsDefaultRoute',
      zod: setupOperations.collectNetworkFacts.output.shape.default_routes.element,
      label: 'collectNetworkFacts.default_route',
    },
    { proto: 'SetupRotateSecretInput', zod: setupOperations.rotateSecret.input, label: 'rotateSecret' },
    { proto: 'SetupApplyFirewallInput', zod: setupOperations.applyFirewall.input, label: 'applyFirewall' },
    {
      proto: 'SetupApplyFirewallOutput',
      zod: setupOperations.applyFirewall.output,
      label: 'applyFirewall.output',
    },
    { proto: 'SetupFirewallRule', zod: FirewallRule, label: 'FirewallRule' },
    { proto: 'SetupFirewallPortRange', zod: FirewallPortRange, label: 'FirewallPortRange' },
    { proto: 'SetupFirewallNatMasquerade', zod: FirewallNatMasquerade, label: 'FirewallNatMasquerade' },
    { proto: 'SetupFirewallForwarding', zod: FirewallForwarding, label: 'FirewallForwarding' },
    {
      proto: 'SetupFirewallRuleCounts',
      zod: (setupOperations.applyFirewall.output as z.ZodObject<z.ZodRawShape>).shape['rule_counts'] as z.ZodTypeAny,
      label: 'applyFirewall.rule_counts',
    },
    {
      proto: 'SetupFirewallStep',
      zod: (
        (setupOperations.applyFirewall.output as z.ZodObject<z.ZodRawShape>).shape['steps'] as z.ZodArray<z.ZodTypeAny>
      ).element,
      label: 'applyFirewall.steps[]',
    },
  ];

  for (const { proto, zod, label } of cases) {
    it(`${label}: proto field set equals the Zod field set`, () => {
      const protoFields = new Set(protoFieldNames(setupProto, proto));
      const zodFields = new Set(zodFieldKeys(zod));

      const missingFromProto = [...zodFields].filter((f) => !protoFields.has(f));
      const missingFromZod = [...protoFields].filter((f) => !zodFields.has(f));

      expect(
        missingFromProto,
        `${label}: Zod fields with no matching ${proto} proto field: ${missingFromProto.join(', ')}`,
      ).toEqual([]);
      expect(
        missingFromZod,
        `${label}: ${proto} proto fields with no matching Zod field: ${missingFromZod.join(', ')}`,
      ).toEqual([]);
    });
  }

  // proto3 `optional` is explicit presence: an unset field decodes to undefined, so the Zod side must accept
  // an absent key. A field the schema also lets the agent send as null is nullish, not just optional.
  describe('proto optional fields are optional on the Zod side (setup.collectNetworkFacts)', () => {
    const factsOutput = setupOperations.collectNetworkFacts.output;
    const presenceCases: Array<{ proto: string; zod: z.ZodTypeAny; label: string }> = [
      {
        proto: 'SetupCollectNetworkFactsInput',
        zod: setupOperations.collectNetworkFacts.input,
        label: 'collectNetworkFacts',
      },
      { proto: 'SetupCollectNetworkFactsOutput', zod: factsOutput, label: 'collectNetworkFacts.output' },
      { proto: 'SetupNetworkFactsInterface', zod: factsInterface, label: 'collectNetworkFacts.interface' },
      {
        proto: 'SetupNetworkFactsAddress',
        zod: factsInterface.shape.addresses.element,
        label: 'collectNetworkFacts.address',
      },
      { proto: 'SetupNetworkFactsBond', zod: factsInterface.shape.bond.unwrap(), label: 'collectNetworkFacts.bond' },
      { proto: 'SetupNetworkFactsVlan', zod: factsInterface.shape.vlan.unwrap(), label: 'collectNetworkFacts.vlan' },
      {
        proto: 'SetupNetworkFactsDefaultRoute',
        zod: factsOutput.shape.default_routes.element,
        label: 'collectNetworkFacts.default_route',
      },
    ];

    for (const { proto, zod, label } of presenceCases) {
      it(`${label}: every proto optional field accepts an absent key`, () => {
        const shape = (zod as z.ZodObject<z.ZodRawShape>).shape;
        const protoOptional = protoMessageFields(setupProto, proto)
          .filter((field) => field.optional)
          .map((field) => field.name);
        const notOptional = protoOptional.filter((name) => shape[name] === undefined || !shape[name].isOptional());
        expect(
          notOptional,
          `${label}: ${proto} optional fields the Zod schema requires: ${notOptional.join(', ')}`,
        ).toEqual([]);
      });
    }

    it('collectNetworkFacts.interface: the scalar optionals mac and master are nullish', () => {
      const optionalScalars = protoMessageFields(setupProto, 'SetupNetworkFactsInterface')
        .filter((field) => field.optional && field.type === 'string')
        .map((field) => field.name);
      expect(optionalScalars.sort()).toEqual(['mac', 'master']);
      for (const name of optionalScalars) {
        const field = factsInterface.shape[name as 'mac' | 'master'];
        expect(field.safeParse(undefined).success, `${name} must accept an absent value`).toBe(true);
        expect(field.safeParse(null).success, `${name} must accept null`).toBe(true);
      }
    });

    it('collectNetworkFacts.interface: an interface that omits mac and master parses', () => {
      const bare = {
        name: 'eno1',
        mtu: 1500,
        oper_state: 'up',
        kind: 'physical',
        addresses: [],
      };
      expect(factsInterface.safeParse(bare).success).toBe(true);
    });
  });

  it('SetupBootstrapStepStatusKind: proto members mirror the Zod status enum', () => {
    const steps = (setupOperations.bootstrapHost.output as z.ZodObject<z.ZodRawShape>).shape['steps'];
    const step = (steps as z.ZodArray<z.ZodObject<z.ZodRawShape>>).element;
    const status = step.shape['status'] as z.ZodEnum<[string, ...string[]]>;
    expect(status.options.length).toBeGreaterThan(0);
    for (const value of status.options) {
      expect(setupProto, `setup.proto must declare SETUP_BOOTSTRAP_STEP_STATUS_KIND_${value.toUpperCase()}`).toContain(
        `SETUP_BOOTSTRAP_STEP_STATUS_KIND_${value.toUpperCase()}`,
      );
    }
    const protoMembers = [...setupProto.matchAll(/SETUP_BOOTSTRAP_STEP_STATUS_KIND_([A-Z0-9_]+)/g)]
      .map((m) => m[1]!)
      .filter((name) => name !== 'UNSPECIFIED');
    const zodOptions = new Set(status.options.map((v) => v.toUpperCase()));
    for (const member of protoMembers) {
      expect(zodOptions, `proto declares STEP_STATUS_KIND_${member} but the Zod enum has no member`).toContain(member);
    }
  });

  it('SetupNetworkConfigStepStatusKind: proto members mirror the Zod status enum', () => {
    const steps = (setupOperations.deliverNetworkConfig.output as z.ZodObject<z.ZodRawShape>).shape['steps'];
    const step = (steps as z.ZodArray<z.ZodObject<z.ZodRawShape>>).element;
    const status = step.shape['status'] as z.ZodEnum<[string, ...string[]]>;
    expect(status.options.length).toBeGreaterThan(0);
    for (const value of status.options) {
      expect(
        setupProto,
        `setup.proto must declare SETUP_NETWORK_CONFIG_STEP_STATUS_KIND_${value.toUpperCase()}`,
      ).toContain(`SETUP_NETWORK_CONFIG_STEP_STATUS_KIND_${value.toUpperCase()}`);
    }
    const protoMembers = [...setupProto.matchAll(/SETUP_NETWORK_CONFIG_STEP_STATUS_KIND_([A-Z0-9_]+)/g)]
      .map((m) => m[1]!)
      .filter((name) => name !== 'UNSPECIFIED');
    const zodOptions = new Set(status.options.map((v) => v.toUpperCase()));
    for (const member of protoMembers) {
      expect(zodOptions, `proto declares STEP_STATUS_KIND_${member} but the Zod enum has no member`).toContain(member);
    }
  });

  it('SetupNetworkConfigStep: every documented step name appears in the proto comment', () => {
    for (const name of NETWORK_CONFIG_STEP_NAMES) {
      expect(setupProto, `setup.proto must document step name "${name}"`).toContain(`"${name}"`);
    }
  });

  it('SetupNetplanTrialState: every trial kind appears in the proto comment', () => {
    for (const kind of NETPLAN_TRIAL_KINDS) {
      expect(setupProto, `setup.proto must document trial kind "${kind}"`).toContain(`"${kind}"`);
    }
  });

  it('SetupFailureDetailLevel: proto members mirror the Zod level enum', () => {
    for (const value of FAILURE_DETAIL_LEVELS) {
      expect(setupProto, `setup.proto must declare SETUP_FAILURE_DETAIL_LEVEL_${value.toUpperCase()}`).toContain(
        `SETUP_FAILURE_DETAIL_LEVEL_${value.toUpperCase()} =`,
      );
    }
    const protoMembers = [...setupProto.matchAll(/SETUP_FAILURE_DETAIL_LEVEL_([A-Z0-9_]+) =/g)]
      .map((m) => m[1]!.toLowerCase())
      .filter((member) => member !== 'unspecified');
    expect(protoMembers.sort()).toEqual([...FAILURE_DETAIL_LEVELS].sort());
  });

  // Every Zod enum member needs a proto member and the reverse; UNSPECIFIED is proto-only.
  const enumCases: Array<{ prefix: string; options: readonly string[] }> = [
    { prefix: 'SETUP_FIREWALL_ACTION', options: FirewallAction.options },
    { prefix: 'SETUP_FIREWALL_DEFAULT_ACTION', options: FirewallDefaultAction.options },
    { prefix: 'SETUP_FIREWALL_PROTOCOL', options: FirewallProtocol.options },
    { prefix: 'SETUP_FIREWALL_STEP_STATUS_KIND', options: FirewallStepStatus.options },
  ];

  for (const { prefix, options } of enumCases) {
    it(`${prefix}_*: proto members mirror the Zod enum`, () => {
      const protoMembers = [...setupProto.matchAll(new RegExp(`^\\s*${prefix}_([A-Z0-9_]+)\\s*=`, 'gm'))]
        .map((m) => m[1]!)
        .filter((name) => name !== 'UNSPECIFIED');
      expect(protoMembers.sort()).toEqual(options.map((v) => v.toUpperCase()).sort());
    });
  }

  it('SetupFirewallStep: every documented step name appears in the proto comment', () => {
    for (const name of FIREWALL_STEP_NAMES) {
      expect(setupProto, `setup.proto must document firewall step name "${name}"`).toContain(`"${name}"`);
    }
  });

  it('SetupFirewallPortSpec: the oneof members are exactly a single port and a range, as the Zod ports union', () => {
    const members = protoMessageFields(setupProto, 'SetupFirewallPortSpec');
    expect(members.map((m) => [m.name, m.type]).sort()).toEqual([
      ['port', 'uint32'],
      ['range', 'SetupFirewallPortRange'],
    ]);
    expect(protoFieldNames(setupProto, 'SetupFirewallPortRange').sort()).toEqual(['from', 'to']);

    const ruleObject = (
      FirewallRule instanceof z.ZodEffects ? FirewallRule.innerType() : FirewallRule
    ) as z.ZodObject<z.ZodRawShape>;
    const ports = (
      ruleObject.shape['ports'] as z.ZodOptional<z.ZodArray<z.ZodUnion<[z.ZodTypeAny, z.ZodTypeAny]>>>
    ).unwrap().element;
    const unwrap = (t: z.ZodTypeAny): z.ZodTypeAny => (t instanceof z.ZodEffects ? unwrap(t.innerType()) : t);
    const kinds = ports.options.map((option) => {
      const inner = unwrap(option);
      if (inner instanceof z.ZodNumber) return 'number';
      return inner instanceof z.ZodObject ? Object.keys(inner.shape).sort() : '?';
    });
    expect(kinds).toEqual(['number', ['from', 'to']]);
  });

  it('SetupSecretKind: every Zod member has a SETUP_SECRET_KIND_* proto member', () => {
    expect(SetupSecretKind.options.length).toBeGreaterThan(0);
    for (const value of SetupSecretKind.options) {
      expect(setupProto, `setup.proto must declare SETUP_SECRET_KIND_${value.toUpperCase()}`).toContain(
        `SETUP_SECRET_KIND_${value.toUpperCase()}`,
      );
    }
  });

  it('SetupSecretKind: the Zod enum has no member for UNSPECIFIED', () => {
    expect(SetupSecretKind.options.map((v) => v.toUpperCase())).not.toContain('UNSPECIFIED');
  });

  it('SetupSecretKind: the retired VAULT_SECRET_ID stays reserved, not re-declared', () => {
    expect(setupProto).toMatch(/reserved\s+"SETUP_SECRET_KIND_VAULT_SECRET_ID"/);
    expect(setupProto).toMatch(/enum\s+SetupSecretKind\s*\{[^}]*reserved\s+5\b/);
    expect(setupProto).not.toMatch(/^\s*SETUP_SECRET_KIND_VAULT_SECRET_ID\s*=/m);
    expect(SetupSecretKind.options).not.toContain('vault_secret_id');
  });

  it('SetupSecretKind: the retired NETBIRD_SETUP_KEY stays reserved, not re-declared', () => {
    expect(setupProto).toMatch(/reserved\s+"SETUP_SECRET_KIND_NETBIRD_SETUP_KEY"/);
    expect(setupProto).toMatch(/enum\s+SetupSecretKind\s*\{[^}]*reserved\s+4\b/);
    expect(setupProto).not.toMatch(/^\s*SETUP_SECRET_KIND_NETBIRD_SETUP_KEY\s*=/m);
    expect(SetupSecretKind.options).not.toContain('netbird_setup_key');
  });

  it('SetupSecretKind: the rotateSecret union branches cover exactly the enum', () => {
    expect([...NON_KEYPAIR_SECRET_KINDS, 'ssh_keypair'].sort()).toEqual([...SetupSecretKind.options].sort());
  });

  // Same mirror contract as SetupSecretKind: JSON wire is the lowercase Zod option, proto adds UNSPECIFIED = 0.
  const factsEnums: Array<{ proto: string; prefix: string; options: readonly string[] }> = [
    { proto: 'SetupNetworkInterfaceKind', prefix: 'SETUP_NETWORK_INTERFACE_KIND_', options: NETWORK_INTERFACE_KINDS },
    { proto: 'SetupIpFamily', prefix: 'SETUP_IP_FAMILY_', options: IP_FAMILIES },
    { proto: 'SetupIpAddressOrigin', prefix: 'SETUP_IP_ADDRESS_ORIGIN_', options: IP_ADDRESS_ORIGINS },
  ];

  describe.each(factsEnums)('$proto enum mirror', ({ proto, prefix, options }) => {
    const body = (): string => {
      const match = setupProto.match(new RegExp(`enum\\s+${proto}\\s*\\{([^}]*)\\}`));
      expect(match, `setup.proto must declare enum ${proto}`).not.toBeNull();
      return match![1]!;
    };
    const protoMembers = (): string[] =>
      [...body().matchAll(new RegExp(`^\\s*${prefix}([A-Z0-9_]+)\\s*=\\s*(\\d+)`, 'gm'))].map((m) => m[1]!);

    it('every Zod member has a proto member', () => {
      expect(options.length).toBeGreaterThan(0);
      for (const value of options) {
        expect(protoMembers(), `${proto} must declare ${prefix}${value.toUpperCase()}`).toContain(value.toUpperCase());
      }
    });

    it('every proto member except UNSPECIFIED has a Zod member', () => {
      const zodOptions = new Set(options.map((v) => v.toUpperCase()));
      for (const member of protoMembers().filter((name) => name !== 'UNSPECIFIED')) {
        expect(zodOptions, `${proto} declares ${prefix}${member} but the Zod enum has no member`).toContain(member);
      }
    });

    it('UNSPECIFIED is 0 and absent from the Zod enum', () => {
      expect(body()).toMatch(new RegExp(`${prefix}UNSPECIFIED\\s*=\\s*0\\b`));
      expect(options.map((v) => v.toUpperCase())).not.toContain('UNSPECIFIED');
    });
  });

  it('SetupSecretKind: every SETUP_SECRET_KIND_* proto member has a Zod member', () => {
    // Only `NAME = n;` members count: a retired member lives on as `reserved "NAME"`.
    const protoMembers = [...setupProto.matchAll(/^\s*SETUP_SECRET_KIND_([A-Z0-9_]+)\s*=/gm)]
      .map((m) => m[1]!)
      .filter((name) => name !== 'UNSPECIFIED');
    expect(protoMembers.length).toBeGreaterThan(0);
    const zodOptions = new Set(SetupSecretKind.options.map((v) => v.toUpperCase()));
    for (const member of protoMembers) {
      expect(zodOptions, `setup.proto declares SETUP_SECRET_KIND_${member} but the Zod enum has no member`).toContain(
        member,
      );
    }
  });
});

describe('proto ↔ zod field parity (console.* inputs and outputs)', () => {
  const consoleProto = readFileSync(
    join(repoRoot(), 'proto', 'brokkr', 'agent', 'v1', 'operations', 'console.proto'),
    'utf-8',
  );

  // Both directions are listed: the open output is what the hub's relay keys its session on.
  const cases: Array<{ proto: string; zod: z.ZodTypeAny; label: string }> = [
    { proto: 'ConsoleOpenInput', zod: consoleOperations.open.input, label: 'open.input' },
    { proto: 'ConsoleOpenOutput', zod: consoleOperations.open.output, label: 'open.output' },
    { proto: 'ConsoleCloseInput', zod: consoleOperations.close.input, label: 'close.input' },
    { proto: 'ConsoleCloseOutput', zod: consoleOperations.close.output, label: 'close.output' },
  ];

  for (const { proto, zod, label } of cases) {
    it(`${label}: proto field set equals the Zod field set`, () => {
      const protoFields = new Set(protoFieldNames(consoleProto, proto));
      const zodFields = new Set(zodFieldKeys(zod));

      const missingFromProto = [...zodFields].filter((f) => !protoFields.has(f));
      const missingFromZod = [...protoFields].filter((f) => !zodFields.has(f));

      expect(
        missingFromProto,
        `${label}: Zod fields with no matching ${proto} proto field: ${missingFromProto.join(', ')}`,
      ).toEqual([]);
      expect(
        missingFromZod,
        `${label}: ${proto} proto fields with no matching Zod field: ${missingFromZod.join(', ')}`,
      ).toEqual([]);
    });
  }

  it('ConsoleOpenInput: carries the session rendezvous and credential fields on both sides', () => {
    const protoFields = new Set(protoFieldNames(consoleProto, 'ConsoleOpenInput'));
    const zodFields = new Set(zodObjectKeys(consoleOperations.open.input));
    for (const f of ['session_id', 'producer_token', 'profile', 'operator_email']) {
      expect(protoFields.has(f), `ConsoleOpenInput proto must declare field "${f}"`).toBe(true);
      expect(zodFields.has(f), `console.open Zod must declare field "${f}"`).toBe(true);
    }
  });

  // Zod spells the profile as the OS account name (hyphenated); proto enum members cannot carry '-'.
  const toProtoMember = (value: string): string => value.toUpperCase().replace(/-/g, '_');

  it('ConsoleProfile: every Zod member has a CONSOLE_PROFILE_* proto member', () => {
    expect(ConsoleProfile.options.length).toBeGreaterThan(0);
    for (const value of ConsoleProfile.options) {
      expect(consoleProto, `console.proto must declare CONSOLE_PROFILE_${toProtoMember(value)}`).toContain(
        `CONSOLE_PROFILE_${toProtoMember(value)}`,
      );
    }
  });

  it('ConsoleProfile: every CONSOLE_PROFILE_* proto member has a Zod member', () => {
    const protoMembers = [...consoleProto.matchAll(/CONSOLE_PROFILE_([A-Z0-9_]+)/g)]
      .map((m) => m[1]!)
      .filter((name) => name !== 'UNSPECIFIED');
    expect(protoMembers.length).toBeGreaterThan(0);
    const zodOptions = new Set(ConsoleProfile.options.map(toProtoMember));
    for (const member of protoMembers) {
      expect(zodOptions, `console.proto declares CONSOLE_PROFILE_${member} but the Zod enum has no member`).toContain(
        member,
      );
    }
  });

  it('ConsoleProfile: the Zod enum has no member for UNSPECIFIED', () => {
    expect(ConsoleProfile.options.map(toProtoMember)).not.toContain('UNSPECIFIED');
  });
});
