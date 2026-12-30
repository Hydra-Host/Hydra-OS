import { isRecord, type BmcStackId } from '@repo/utils';

import type { IdentityDocuments } from './identity-documents';
import { IDENTITY_RULES } from './identity-rules';
import { readIdentityDocuments, type FetchDocument } from './read-identity-documents';
import type { CpuVendor } from './redfish-identity.types';
import type { IdentityRuleLookup } from './resolve-identity';

export type IdentityExpectation = {
  readonly stack: BmcStackId;
  readonly platformGeneration: string;
  readonly cpuVendor: CpuVendor | null;
};

export type RedfishTree = Readonly<Record<string, unknown>>;

export type IdentityVector = {
  readonly sample: string;
  readonly name: string;
  readonly tree: RedfishTree;
  readonly expected: IdentityExpectation;
};

export type TreeEdit =
  | { readonly path: string; readonly patch: Readonly<Record<string, unknown>> }
  | { readonly path: string; readonly replace: unknown }
  | { readonly path: string; readonly remove: true };

type Document = Readonly<Record<string, unknown>>;

type TreeParts = {
  readonly root: Document;
  readonly system: Document;
  readonly manager: Document;
  readonly chassis?: Document;
  readonly managerPath?: string;
  readonly extra?: Readonly<Record<string, unknown>>;
};

export const SERVICE_ROOT = '/redfish/v1/';
export const SYSTEMS = '/redfish/v1/Systems';
export const SYSTEM = '/redfish/v1/Systems/1';
export const MANAGER = '/redfish/v1/Managers/1';
export const CHASSIS = '/redfish/v1/Chassis/1';

export function identityTree(parts: TreeParts): RedfishTree {
  const managerPath = parts.managerPath ?? MANAGER;
  return {
    [SERVICE_ROOT]: { ...parts.root, Systems: { '@odata.id': SYSTEMS } },
    [SYSTEMS]: { Members: [{ '@odata.id': SYSTEM }] },
    [SYSTEM]: {
      ...parts.system,
      Links: { ManagedBy: [{ '@odata.id': managerPath }], Chassis: [{ '@odata.id': CHASSIS }] },
    },
    [managerPath]: parts.manager,
    ...(parts.chassis === undefined ? {} : { [CHASSIS]: parts.chassis }),
    ...parts.extra,
  };
}

function cpu(model: string): Document {
  return { ProcessorSummary: { Model: model } };
}

const DELL_ROOT: Document = {
  Vendor: 'Dell',
  Product: 'Integrated Dell Remote Access Controller',
  RedfishVersion: '1.20.1',
  Oem: { Dell: {} },
};
const DELL_MANAGER = (firmware: string): Document => ({
  Model: '16G Monolithic',
  FirmwareVersion: firmware,
  Oem: { Dell: {} },
});
const LENOVO_MANAGER = (firmware: string): Document => ({
  Model: 'Lenovo XClarity Controller 2',
  FirmwareVersion: firmware,
  Oem: { Lenovo: {} },
});
const ASPEED_MANAGER = (firmware: string): Document => ({
  Model: 'ASPEED',
  FirmwareVersion: firmware,
  Oem: { Supermicro: {} },
});
const SUPERMICRO_CPU = cpu('Intel(R) Xeon(R) processor');
const AIVRES_OPENBMC_MANAGER: Document = {
  Model: 'OpenBmc',
  FirmwareVersion: '2.01.e1(2025-05-12 06:45:47)',
  Oem: { OpenBmc: {}, Public: {} },
};
const CISCO_OEM: Document = { Ami: {}, Cisco: { ProductName: 'UCS C845A M8' } };

export const IDENTITY_VECTORS: readonly IdentityVector[] = [
  {
    sample: 'aivres/ast2600/kr6288-x2-a0-r0-00',
    name: 'aivres-ast2600/kr6288-x2-a0-r0-00',
    tree: identityTree({
      root: { Oem: { Public: { Manufacturer: 'AIVRES' } } },
      system: { Manufacturer: 'AIVRES', Model: 'KR6288-X2-A0-R0-00', ...cpu('INTEL(R) XEON(R) PLATINUM 8558') },
      manager: { Model: 'ast2600', FirmwareVersion: '5.20.00 (2025-07-11 09:14:48)', Oem: { Public: {} } },
      chassis: { Model: 'KR6288-X2-A0-R0-00' },
    }),
    expected: { stack: 'aivres-ast2600', platformGeneration: 'unknown', cpuVendor: 'intel' },
  },
  {
    sample: 'aivres/openbmc/kr9288x3',
    name: 'aivres-openbmc/kr9288x3',
    tree: identityTree({
      root: { Oem: { Public: { Manufacturer: 'AiVRES' } } },
      system: { Manufacturer: 'AiVRES', Model: 'KR9288X3' },
      manager: AIVRES_OPENBMC_MANAGER,
      chassis: { Model: 'KR9288X3' },
    }),
    expected: { stack: 'aivres-openbmc', platformGeneration: 'unknown', cpuVendor: null },
  },
  {
    sample: 'ami/bmc/38810600',
    name: 'ami-megarac/hpe-cray-xd670',
    tree: identityTree({
      root: { Vendor: 'AMI', Product: 'AMI Redfish Server', Oem: { Ami: {}, Gbt: {} } },
      system: { Manufacturer: 'HPE', Model: 'HPE Cray XD670', ...cpu('INTEL(R) XEON(R) PLATINUM 8558') },
      manager: { Model: '38810600', FirmwareVersion: '1.20.00', Oem: { Ami: {}, Gct: {} } },
      managerPath: '/redfish/v1/Managers/Self',
      extra: {
        '/redfish/v1/Managers': { Members: [{ '@odata.id': '/redfish/v1/Managers/HGX_BMC_0' }] },
        '/redfish/v1/Managers/HGX_BMC_0': {
          error: { '@Message.ExtendedInfo': [{ MessageId: 'Base.1.0.ResourceMissingAtURI' }] },
        },
      },
    }),
    expected: { stack: 'ami-megarac', platformGeneration: 'unknown', cpuVendor: 'intel' },
  },
  {
    sample: 'ami/bmc/41062141930',
    name: 'ami-megarac/41062141930',
    tree: identityTree({
      root: { Vendor: 'AMI', Product: 'AMI Redfish Server', Oem: { Ami: {}, Dre: {} } },
      system: { Manufacturer: 'ASRockRack', Model: ' ', ...cpu('AMD EPYC 7B13 64-Core Processor') },
      manager: { Model: '41062141930', FirmwareVersion: '1.23.0', Oem: { Ami: {} } },
    }),
    expected: { stack: 'ami-megarac', platformGeneration: 'unknown', cpuVendor: 'amd' },
  },
  {
    sample: 'ami/bmc/514222860',
    name: 'ami-megarac/514222860',
    tree: identityTree({
      root: { Product: 'AMI Redfish Server', Oem: { Ami: {} } },
      system: { Manufacturer: 'Tencent', Model: '', ...cpu('AMD EPYC 7763 64-Core Processor') },
      manager: { Model: '514222860', FirmwareVersion: '1.25.2' },
    }),
    expected: { stack: 'ami-megarac', platformGeneration: 'unknown', cpuVendor: 'amd' },
  },
  {
    sample: 'ami/openbmc/intel',
    name: 'aivres-openbmc/fru-blank-board',
    tree: identityTree({
      root: { Oem: { Public: { Manufacturer: 'NULL' } } },
      system: { Manufacturer: 'NULL', Model: 'NULL' },
      manager: AIVRES_OPENBMC_MANAGER,
      chassis: { Model: 'NULL' },
    }),
    expected: { stack: 'aivres-openbmc', platformGeneration: 'unknown', cpuVendor: null },
  },
  {
    sample: 'cisco/cbmc/cai-845a-m8',
    name: 'cisco-cbmc/cai-845a-m8',
    tree: identityTree({
      root: { Vendor: 'Cisco Systems Inc', Product: 'CAI-845A-M8', Oem: CISCO_OEM },
      system: { Manufacturer: 'Cisco Systems Inc', Model: 'CAI-845A-M8' },
      manager: { Model: 'CAI-845A-M8', FirmwareVersion: '2.0(1.250096)', Oem: CISCO_OEM },
    }),
    expected: { stack: 'cisco-cbmc', platformGeneration: '8', cpuVendor: null },
  },
  {
    sample: 'dell/idrac9/r760xa',
    name: 'idrac9/r760xa',
    tree: identityTree({
      root: DELL_ROOT,
      system: {
        Manufacturer: 'Dell Inc.',
        Model: 'PowerEdge R760xa',
        BiosVersion: '2.4.4',
        ...cpu('Intel(R) Xeon(R) Gold 6438M'),
      },
      manager: DELL_MANAGER('7.10.90.00'),
    }),
    expected: { stack: 'idrac9', platformGeneration: '16', cpuVendor: 'intel' },
  },
  {
    sample: 'dell/idrac9/r7615',
    name: 'idrac9/r7615',
    tree: identityTree({
      root: DELL_ROOT,
      system: { Manufacturer: 'Dell Inc.', Model: 'PowerEdge R7615', ...cpu('AMD EPYC 9334 32-Core Processor') },
      manager: DELL_MANAGER('7.20.30.50'),
    }),
    expected: { stack: 'idrac9', platformGeneration: '16', cpuVendor: 'amd' },
  },
  {
    sample: 'dell/idrac9/xe9680',
    name: 'idrac9/xe9680',
    tree: identityTree({
      root: DELL_ROOT,
      system: { Manufacturer: 'Dell Inc.', Model: 'PowerEdge XE9680', ...cpu('INTEL(R) XEON(R) PLATINUM 8562Y+') },
      manager: DELL_MANAGER('7.20.80.50'),
    }),
    expected: { stack: 'idrac9', platformGeneration: '16', cpuVendor: 'intel' },
  },
  {
    sample: 'hp/ilo4/dl360',
    name: 'ilo4/dl360',
    tree: {
      '/redfish/v1/': {
        Oem: { Hp: { Manager: [{ ManagerType: 'iLO 4' }] } },
        Systems: { '@odata.id': '/redfish/v1/Systems/' },
      },
      '/redfish/v1/Systems/': { Members: [{ '@odata.id': '/redfish/v1/Systems/1/' }] },
      '/redfish/v1/Systems/1/': {
        Manufacturer: 'HPE',
        Model: 'ProLiant DL360 Gen9',
        ...cpu('Intel(R) Xeon(R) CPU E5-2620 v4 @ 2.10GHz'),
        links: { ManagedBy: [{ href: '/redfish/v1/Managers/1/' }] },
      },
      '/redfish/v1/Managers/1/': { FirmwareVersion: 'iLO 4 v2.80', Oem: { Hp: {} } },
    },
    expected: { stack: 'ilo4', platformGeneration: 'unknown', cpuVendor: 'intel' },
  },
  {
    sample: 'lenovo/xcc3/sr675',
    name: 'xcc2/sr675',
    tree: identityTree({
      root: { Vendor: 'Lenovo' },
      system: { Manufacturer: 'Lenovo', Model: 'ThinkSystem SR675 V3', ...cpu('AMD EPYC 9554 64-Core Processor') },
      manager: LENOVO_MANAGER('QGX336D 5.10 2024-02-29'),
    }),
    expected: { stack: 'xcc2', platformGeneration: '3', cpuVendor: 'amd' },
  },
  {
    sample: 'lenovo/xcc3/sr680a',
    name: 'xcc2/sr680a',
    tree: identityTree({
      root: { Vendor: 'Lenovo' },
      system: { Manufacturer: 'Lenovo', Model: 'ThinkSystem SR680a V3', ...cpu('INTEL(R) XEON(R) PLATINUM 8568Y+') },
      manager: LENOVO_MANAGER('R3X308M 3.10 2024-11-21'),
    }),
    expected: { stack: 'xcc2', platformGeneration: '3', cpuVendor: 'intel' },
  },
  {
    sample: 'lenovo/xcc3/sr780a',
    name: 'xcc2/sr780a',
    tree: identityTree({
      root: { Vendor: 'Lenovo' },
      system: { Manufacturer: 'Lenovo', Model: 'ThinkSystem SR780a V3', ...cpu('INTEL(R) XEON(R) PLATINUM 8570') },
      manager: LENOVO_MANAGER('R3X314R 5.10 2025-05-08'),
    }),
    expected: { stack: 'xcc2', platformGeneration: '3', cpuVendor: 'intel' },
  },
  {
    sample: 'supermicro/aspeed/superserver',
    name: 'supermicro/superserver',
    tree: identityTree({
      root: { Oem: {} },
      system: { Manufacturer: 'Supermicro', Model: 'Super Server', ...SUPERMICRO_CPU },
      manager: ASPEED_MANAGER('3.93'),
      chassis: { Model: '' },
    }),
    expected: { stack: 'supermicro', platformGeneration: 'unknown', cpuVendor: 'intel' },
  },
  {
    sample: 'supermicro/aspeed/sys-2029tp-hc1r',
    name: 'supermicro/sys-2029tp-hc1r',
    tree: identityTree({
      root: { Oem: { Supermicro: {} } },
      system: { Manufacturer: 'Supermicro', Model: 'SYS-2029TP-HC1R-G2-FS011', ...SUPERMICRO_CPU },
      manager: ASPEED_MANAGER('01.74.13'),
      chassis: {},
    }),
    expected: { stack: 'supermicro', platformGeneration: 'unknown', cpuVendor: 'intel' },
  },
  {
    sample: 'supermicro/aspeed/sys-4029gp-trt2',
    name: 'supermicro/sys-4029gp-trt2',
    tree: identityTree({
      root: { Oem: {} },
      system: { Manufacturer: 'Supermicro', Model: 'SYS-4029GP-TRT2', ...SUPERMICRO_CPU },
      manager: ASPEED_MANAGER('6.64'),
      chassis: { Model: 'NONE' },
    }),
    expected: { stack: 'supermicro', platformGeneration: 'unknown', cpuVendor: 'intel' },
  },
  {
    sample: 'supermicro/aspeed/sys-421ge-nbrt',
    name: 'supermicro/sys-421ge-nbrt',
    tree: identityTree({
      root: { Vendor: 'Supermicro', Product: null, Oem: { Supermicro: {} } },
      system: { Manufacturer: 'Supermicro', Model: 'SYS-421GE-NBRT-LCC', ...SUPERMICRO_CPU },
      manager: ASPEED_MANAGER('01.03.30'),
      chassis: { Model: 'X13DEG-D' },
    }),
    expected: { stack: 'supermicro', platformGeneration: 'X13', cpuVendor: 'intel' },
  },
  {
    sample: 'supermicro/aspeed/sys-821ge-tnhr',
    name: 'supermicro/sys-821ge-tnhr',
    tree: identityTree({
      root: { Oem: { Supermicro: {} } },
      system: { Manufacturer: 'Supermicro', Model: 'SYS-821GE-TNHR-LC0-HP001', ...SUPERMICRO_CPU },
      manager: ASPEED_MANAGER('01.01.06'),
      chassis: { Model: 'X13DEG-OAD' },
    }),
    expected: { stack: 'supermicro', platformGeneration: 'X13', cpuVendor: 'intel' },
  },
  {
    sample: 'supermicro/openbmc/r12spd',
    name: 'supermicro-openbmc/r12spd',
    tree: identityTree({
      root: { Vendor: 'Supermicro', Product: 'R12SPD-A' },
      system: { Manufacturer: 'Supermicro', Model: 'R12SPD', ...cpu('Ampere(R) Altra(R) Processor') },
      manager: { Model: 'OpenBmc', FirmwareVersion: '51.02.25.00', Oem: { OpenBmc: {}, Supermicro: {} } },
      chassis: { Model: 'R12SPD-A' },
    }),
    expected: { stack: 'supermicro-openbmc', platformGeneration: 'R12', cpuVendor: 'arm' },
  },
];

export function vectorOf(sample: string): IdentityVector {
  const vector = IDENTITY_VECTORS.find((candidate) => candidate.sample === sample);
  if (vector === undefined) throw new Error(`no identity vector for ${sample}`);
  return vector;
}

export function mutateTree(tree: RedfishTree, edits: readonly TreeEdit[]): RedfishTree {
  let next: Record<string, unknown> = { ...tree };
  for (const edit of edits) {
    if ('remove' in edit) {
      next = Object.fromEntries(Object.entries(next).filter(([path]) => path !== edit.path));
    } else if ('replace' in edit) {
      next[edit.path] = edit.replace;
    } else {
      const current = next[edit.path];
      next[edit.path] = { ...(isRecord(current) ? current : {}), ...edit.patch };
    }
  }
  return next;
}

export function onlyRule(stack: BmcStackId): IdentityRuleLookup {
  return (candidate) => (candidate === stack ? IDENTITY_RULES[candidate] : IDENTITY_RULES.unknown);
}

export function treeFetch(tree: RedfishTree): FetchDocument {
  return (path) => {
    const body = tree[path];
    return Promise.resolve(isRecord(body) ? { kind: 'read', body } : { kind: 'failed', reason: 'httpError' });
  };
}

export async function documentsOf(tree: RedfishTree, rootPath: string = SERVICE_ROOT): Promise<IdentityDocuments> {
  const { documents } = await readIdentityDocuments(rootPath, treeFetch(tree));
  return documents;
}
