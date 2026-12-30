import type { BmcStackId } from '@repo/utils';

import type { IdentityRule, PlatformGenerationRead } from './identity-rule.types';
import {
  anyOf,
  managerFirmware,
  managerModel,
  managerOem,
  NEVER,
  productIs,
  serviceRootOem,
  serviceRootOemValue,
  vendorIs,
  vendorMatches,
} from './identity-signals';

const SUPERMICRO_MARKER = anyOf(managerOem('Supermicro'), serviceRootOem('Supermicro'), vendorIs('Supermicro'));
const OPENBMC_MARKER = anyOf(managerModel(/^OpenBmc$/), managerOem('OpenBmc'));
const CISCO_MARKER = anyOf(vendorMatches(/^Cisco/), serviceRootOem('Cisco'), managerOem('Cisco'));
const SUPERMICRO_BOARD: PlatformGenerationRead = { read: 'chassis', path: 'Model', pattern: /^([A-Z]\d{2})/ };

// one rule per stack with requires and excludes, so no evaluation order exists and the disjointness spec pins it
export const IDENTITY_RULES: { readonly [K in BmcStackId]: IdentityRule } = {
  idrac9: {
    requires: [anyOf(vendorIs('Dell'), serviceRootOem('Dell'), managerOem('Dell'))],
    controllerGeneration: { name: 'iDRAC9', signal: managerModel(/^1[4-6]G\b/) },
    platformGeneration: { read: 'manager', path: 'Model', pattern: /^(\d+)G\b/ },
  },
  xcc2: {
    requires: [vendorIs('Lenovo'), managerOem('Lenovo')],
    controllerGeneration: { name: 'XCC2', signal: managerModel(/XClarity Controller 2\b/) },
    platformGeneration: { read: 'system', path: 'Model', pattern: /\bV(\d)$/ },
  },
  ilo4: {
    requires: [anyOf(serviceRootOem('Hp'), serviceRootOem('Hpe'))],
    controllerGeneration: {
      name: 'iLO4',
      signal: anyOf(serviceRootOemValue('Hp.Manager.0.ManagerType', /^iLO 4\b/), managerFirmware(/^iLO 4\b/)),
    },
  },
  'cisco-cbmc': {
    requires: [CISCO_MARKER],
    platformGeneration: { read: 'manager', path: 'Oem.Cisco.ProductName', pattern: /\bM(\d+)\b/ },
  },
  supermicro: {
    requires: [SUPERMICRO_MARKER],
    excludes: [OPENBMC_MARKER],
    platformGeneration: SUPERMICRO_BOARD,
  },
  'supermicro-openbmc': {
    requires: [SUPERMICRO_MARKER, OPENBMC_MARKER],
    platformGeneration: SUPERMICRO_BOARD,
  },
  'ami-megarac': {
    requires: [anyOf(vendorIs('AMI'), productIs('AMI Redfish Server'), serviceRootOem('Ami'))],
    excludes: [CISCO_MARKER],
    oemFlavor: { ignoreKeys: ['Ami'] },
  },
  'aivres-ast2600': {
    requires: [serviceRootOem('Public'), managerOem('Public')],
    excludes: [managerOem('OpenBmc')],
    controllerGeneration: { name: 'ast2600', signal: managerModel(/^ast2600$/) },
  },
  'aivres-openbmc': {
    requires: [serviceRootOem('Public'), managerOem('Public'), managerOem('OpenBmc')],
    controllerGeneration: { name: 'OpenBmc', signal: managerModel(/^OpenBmc$/) },
  },
  unknown: { requires: [NEVER] },
};
