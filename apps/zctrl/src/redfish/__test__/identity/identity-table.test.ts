import type { IdentityWarning } from '@repo/redfish-identity';
import {
  IDENTITY_VECTORS,
  identityTree,
  MANAGER,
  mutateTree,
  SERVICE_ROOT,
  SYSTEM,
  vectorOf,
  type TreeEdit,
} from '@repo/redfish-identity/testing';
import type { BmcStackId } from '@repo/utils';
import { describe, expect, it } from 'vitest';

import {
  loadSupermicroTeeFixture,
  SUPERMICRO_X13_ASSUMED_FIXTURE,
  SUPERMICRO_X14_FIXTURE,
} from '../supermicro-tee.testutil.js';
import { probeTree } from './probe-tree.js';

describe('identity table', () => {
  it.for(IDENTITY_VECTORS)(
    '$name resolves its stack, platform generation and cpu vendor',
    async ({ tree, expected }) => {
      const { identity } = await probeTree(tree);

      expect(identity.warning).toBeNull();
      expect({
        stack: identity.resolvedStack,
        platformGeneration: identity.platformGeneration.value,
        cpuVendor: identity.cpuVendor,
      }).toEqual(expected);
    },
  );

  it('spreads the 20 corpus systems over nine stacks', () => {
    const counts: Partial<Record<BmcStackId, number>> = {};
    for (const { expected } of IDENTITY_VECTORS) counts[expected.stack] = (counts[expected.stack] ?? 0) + 1;

    expect(IDENTITY_VECTORS).toHaveLength(20);
    expect(counts).toEqual({
      idrac9: 3,
      xcc2: 3,
      ilo4: 1,
      'cisco-cbmc': 1,
      supermicro: 5,
      'supermicro-openbmc': 1,
      'ami-megarac': 3,
      'aivres-ast2600': 1,
      'aivres-openbmc': 2,
    });
  });

  it('reads cpuVendor from ProcessorSummary.Model on 17 of 20 systems', () => {
    expect(IDENTITY_VECTORS.filter(({ expected }) => expected.cpuVendor !== null)).toHaveLength(17);
  });

  it.for([
    { name: 'supermicro/sys-222ha-tn', fixture: SUPERMICRO_X14_FIXTURE, generation: 'X14', raw: 'X14DBM-AP' },
    { name: 'supermicro/x13-assumed', fixture: SUPERMICRO_X13_ASSUMED_FIXTURE, generation: 'X13', raw: 'X13-ASSUMED' },
  ])('$name resolves supermicro from the flat repo fixture', async ({ fixture, generation, raw }) => {
    const { identity } = await probeTree(loadSupermicroTeeFixture(fixture).tree, '/redfish/v1');

    expect(identity.resolvedStack).toBe('supermicro');
    expect(identity.ruleVia).toEqual(['serviceRoot.Vendor=Supermicro']);
    expect(identity.platformGeneration).toEqual({ value: generation, source: 'chassis', raw });
  });
});

describe('undecided identity', () => {
  it('resolves unknown with rulesOverlap when two rules match', async () => {
    const tree = identityTree({
      root: { Product: 'AMI Redfish Server', Oem: { Ami: {}, Supermicro: {} } },
      system: {},
      manager: { Model: 'ASPEED', Oem: { Supermicro: {} } },
    });
    const { identity } = await probeTree(tree);

    expect(identity.resolvedStack).toBe('unknown');
    expect(identity.warning).toEqual({ code: 'rulesOverlap', stacks: ['supermicro', 'ami-megarac'] });
  });

  it('resolves unknown with noRuleMatched when no family signal is present', async () => {
    const { identity } = await probeTree(identityTree({ root: {}, system: {}, manager: { Model: 'Generic BMC' } }));

    expect(identity.resolvedStack).toBe('unknown');
    expect(identity.warning).toEqual({ code: 'noRuleMatched' });
  });
});

type Mutant = {
  readonly name: string;
  readonly sample: string;
  readonly edits: readonly TreeEdit[];
  readonly stack: BmcStackId;
  readonly platformGeneration: string;
  readonly warning: IdentityWarning | null;
};

const DELL_MANAGER_17G: TreeEdit = { path: MANAGER, patch: { Model: '17G Monolithic' } };

describe('mutants of corpus systems', () => {
  it.for<Mutant>([
    {
      name: 'xcc2 System.Model V4',
      sample: 'lenovo/xcc3/sr680a',
      edits: [{ path: SYSTEM, patch: { Model: 'ThinkSystem SR680a V4' } }],
      stack: 'xcc2',
      platformGeneration: '4',
      warning: null,
    },
    {
      name: 'xcc2 System.Model without a V suffix',
      sample: 'lenovo/xcc3/sr680a',
      edits: [{ path: SYSTEM, patch: { Model: 'ThinkSystem SR680a' } }],
      stack: 'xcc2',
      platformGeneration: 'unknown',
      warning: null,
    },
    {
      name: 'XClarity Controller 3',
      sample: 'lenovo/xcc3/sr780a',
      edits: [{ path: MANAGER, patch: { Model: 'Lenovo XClarity Controller 3' } }],
      stack: 'unknown',
      platformGeneration: 'unknown',
      warning: { code: 'controllerGenerationUnknown', families: ['xcc2'] },
    },
    {
      name: 'Dell Manager.Model 17G',
      sample: 'dell/idrac9/xe9680',
      edits: [DELL_MANAGER_17G],
      stack: 'unknown',
      platformGeneration: 'unknown',
      warning: { code: 'controllerGenerationUnknown', families: ['idrac9'] },
    },
    {
      name: 'HPE root that is not iLO 4',
      sample: 'hp/ilo4/dl360',
      edits: [
        {
          path: '/redfish/v1/',
          patch: { Oem: { Hp: { Manager: [{ ManagerType: 'iLO 5' }] } } },
        },
        { path: '/redfish/v1/Managers/1/', patch: { FirmwareVersion: 'iLO 5 v2.10' } },
      ],
      stack: 'unknown',
      platformGeneration: 'unknown',
      warning: { code: 'controllerGenerationUnknown', families: ['ilo4'] },
    },
    {
      name: 'Cisco ServiceRoot without Vendor',
      sample: 'cisco/cbmc/cai-845a-m8',
      edits: [{ path: SERVICE_ROOT, patch: { Vendor: undefined } }],
      stack: 'cisco-cbmc',
      platformGeneration: '8',
      warning: null,
    },
    {
      name: 'Cisco ServiceRoot without Oem.Ami',
      sample: 'cisco/cbmc/cai-845a-m8',
      edits: [{ path: SERVICE_ROOT, patch: { Oem: { Cisco: { ProductName: 'UCS C845A M8' } } } }],
      stack: 'cisco-cbmc',
      platformGeneration: '8',
      warning: null,
    },
    {
      name: 'Aivres Manager.Model ast2500',
      sample: 'aivres/ast2600/kr6288-x2-a0-r0-00',
      edits: [{ path: MANAGER, patch: { Model: 'ast2500' } }],
      stack: 'unknown',
      platformGeneration: 'unknown',
      warning: { code: 'controllerGenerationUnknown', families: ['aivres-ast2600'] },
    },
    {
      name: 'AMI root with an OEM Vendor and Oem.Ami',
      sample: 'ami/bmc/38810600',
      edits: [{ path: SERVICE_ROOT, patch: { Vendor: 'Gigabyte' } }],
      stack: 'ami-megarac',
      platformGeneration: 'unknown',
      warning: null,
    },
    {
      name: 'System.Manufacturer that names another vendor',
      sample: 'ami/bmc/38810600',
      edits: [{ path: SYSTEM, patch: { Manufacturer: 'Dell Inc.' } }],
      stack: 'ami-megarac',
      platformGeneration: 'unknown',
      warning: null,
    },
  ])('$name resolves $stack', async ({ sample, edits, stack, platformGeneration, warning }) => {
    const { identity } = await probeTree(mutateTree(vectorOf(sample).tree, edits));

    expect(identity.resolvedStack).toBe(stack);
    expect(identity.platformGeneration.value).toBe(platformGeneration);
    expect(identity.warning).toEqual(warning);
  });
});

describe('identity facts', () => {
  it.for([
    { sample: 'dell/idrac9/r760xa', generation: { value: '16', source: 'manager', raw: '16G Monolithic' } },
    { sample: 'lenovo/xcc3/sr675', generation: { value: '3', source: 'system', raw: 'ThinkSystem SR675 V3' } },
    { sample: 'cisco/cbmc/cai-845a-m8', generation: { value: '8', source: 'manager', raw: 'UCS C845A M8' } },
    { sample: 'supermicro/aspeed/sys-421ge-nbrt', generation: { value: 'X13', source: 'chassis', raw: 'X13DEG-D' } },
    { sample: 'supermicro/aspeed/sys-821ge-tnhr', generation: { value: 'X13', source: 'chassis', raw: 'X13DEG-OAD' } },
    { sample: 'supermicro/openbmc/r12spd', generation: { value: 'R12', source: 'chassis', raw: 'R12SPD-A' } },
    { sample: 'supermicro/aspeed/superserver', generation: { value: 'unknown', source: 'chassis', raw: '' } },
    { sample: 'supermicro/aspeed/sys-4029gp-trt2', generation: { value: 'unknown', source: 'chassis', raw: 'NONE' } },
    { sample: 'supermicro/aspeed/sys-2029tp-hc1r', generation: { value: 'unknown', source: 'chassis', raw: null } },
    { sample: 'ami/bmc/514222860', generation: { value: 'unknown', source: 'none', raw: null } },
  ])('$sample records platformGeneration with its source', async ({ sample, generation }) => {
    const { identity } = await probeTree(vectorOf(sample).tree);

    expect(identity.platformGeneration).toEqual(generation);
  });

  it.for([
    { sample: 'ami/bmc/38810600', oemFlavor: 'Gbt' },
    { sample: 'ami/bmc/41062141930', oemFlavor: 'Dre' },
    { sample: 'ami/bmc/514222860', oemFlavor: null },
    { sample: 'dell/idrac9/r760xa', oemFlavor: null },
  ])('$sample records oemFlavor $oemFlavor', async ({ sample, oemFlavor }) => {
    const { identity } = await probeTree(vectorOf(sample).tree);

    expect(identity.oemFlavor).toBe(oemFlavor);
  });

  it('carries the raw fields, make, rule evidence and controller generation', async () => {
    const { identity } = await probeTree(vectorOf('dell/idrac9/r760xa').tree);

    expect(identity.raw).toEqual({
      serviceRootVendor: 'Dell',
      serviceRootProduct: 'Integrated Dell Remote Access Controller',
      redfishVersion: '1.20.1',
      serviceRootOemKeys: ['Dell'],
      systemManufacturer: 'Dell Inc.',
      systemModel: 'PowerEdge R760xa',
      systemSubModel: null,
      chassisModel: null,
      managerModel: '16G Monolithic',
      managerOemKeys: ['Dell'],
      bmcFirmwareVersion: '7.10.90.00',
      biosVersion: '2.4.4',
    });
    expect(identity.make).toBe('Dell Inc.');
    expect(identity.ruleVia).toEqual(['serviceRoot.Vendor=Dell', 'manager.Model~^1[4-6]G\\b']);
    expect(identity.controllerGeneration).toBe('iDRAC9');
    expect(identity.resolverVersion).toBe(1);
  });

  it('leaves make null when the injected placeholder rule rejects System.Manufacturer', async () => {
    const tree = mutateTree(vectorOf('supermicro/aspeed/superserver').tree, [
      { path: SYSTEM, patch: { Manufacturer: 'None' } },
    ]);
    const { identity } = await probeTree(tree);

    expect(identity.make).toBeNull();
    expect(identity.raw.systemManufacturer).toBe('None');
  });
});
