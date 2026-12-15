import type { ServerTab } from './server-tabs';

export const OVERVIEW: ServerTab = { name: 'Overview', segment: '' };
export const CHANGELOG: ServerTab = { name: 'Changelog', segment: 'changelog' };
export const METADATA: ServerTab = { name: 'Metadata', segment: 'metadata' };

export const CIRCUIT_TABS: readonly ServerTab[] = [OVERVIEW, METADATA];

export const CIRCUIT_TYPE_TABS: readonly ServerTab[] = [OVERVIEW, { name: 'Circuits', segment: 'circuits' }, METADATA];

export const PROVIDER_TABS: readonly ServerTab[] = [
  OVERVIEW,
  { name: 'Networks', segment: 'networks' },
  { name: 'Circuits', segment: 'circuits' },
  METADATA,
];

export const RACK_TABS: readonly ServerTab[] = [
  OVERVIEW,
  { name: 'Elevation', segment: 'elevation' },
  { name: 'Devices', segment: 'devices' },
  METADATA,
];

export const CABLE_TABS: readonly ServerTab[] = [OVERVIEW, METADATA];

export const INTERFACE_TABS: readonly ServerTab[] = [OVERVIEW, METADATA];

export const PORT_TABS: readonly ServerTab[] = [OVERVIEW, METADATA];

export const PROVIDER_NETWORK_TABS: readonly ServerTab[] = [OVERVIEW, METADATA];

export const DEPLOYMENT_TABS: readonly ServerTab[] = [OVERVIEW, METADATA];

export const DEVICE_TABS: readonly ServerTab[] = [OVERVIEW, METADATA];

export const RACK_ROLE_TABS: readonly ServerTab[] = [OVERVIEW, METADATA];

export const DEVICE_MODEL_TABS: readonly ServerTab[] = [OVERVIEW, METADATA];

const MANUFACTURER_DEVICE_MODELS: ServerTab = { name: 'Device models', segment: 'device-models' };

export const MANUFACTURER_TABS: readonly ServerTab[] = [OVERVIEW, MANUFACTURER_DEVICE_MODELS, METADATA];

// Vendor support contacts are operator data, shown on the operator tabs only.
export const ADMIN_MANUFACTURER_TABS: readonly ServerTab[] = [
  ...MANUFACTURER_TABS.slice(0, -1),
  { name: 'Contacts', segment: 'contacts' },
  METADATA,
];

export const BGP_PEER_GROUP_TABS: readonly ServerTab[] = [
  OVERVIEW,
  { name: 'Sessions', segment: 'sessions' },
  METADATA,
];

export const PREFIX_LIST_TABS: readonly ServerTab[] = [OVERVIEW, { name: 'Sessions', segment: 'sessions' }, METADATA];

export const BGP_SESSION_TABS: readonly ServerTab[] = [OVERVIEW, METADATA];

// The operator tabs link a peer group's sessions from the overview instead of a Sessions tab.
export const ADMIN_BGP_PEER_GROUP_TABS: readonly ServerTab[] = [OVERVIEW, METADATA];

export const BGP_PREFIX_LIST_RULE_TABS: readonly ServerTab[] = [OVERVIEW, METADATA];

export const IP_ADDRESS_TABS: readonly ServerTab[] = [
  OVERVIEW,
  { name: 'BGP sessions', segment: 'bgp-sessions' },
  CHANGELOG,
  METADATA,
];

export const GATEWAY_TABS: readonly ServerTab[] = [OVERVIEW, CHANGELOG, METADATA];

export const IP_RANGE_TABS: readonly ServerTab[] = [
  OVERVIEW,
  { name: 'IP addresses', segment: 'ip-addresses' },
  CHANGELOG,
  METADATA,
];

export const ASN_TABS: readonly ServerTab[] = [
  OVERVIEW,
  { name: 'Sessions', segment: 'sessions' },
  CHANGELOG,
  METADATA,
];

export const IPAM_ROLE_TABS: readonly ServerTab[] = [
  OVERVIEW,
  { name: 'Prefixes', segment: 'prefixes' },
  { name: 'IP ranges', segment: 'ip-ranges' },
  CHANGELOG,
  METADATA,
];

export const PREFIX_TABS: readonly ServerTab[] = [
  OVERVIEW,
  { name: 'Child prefixes', segment: 'child-prefixes' },
  { name: 'IP ranges', segment: 'ip-ranges' },
  { name: 'IP addresses', segment: 'ip-addresses' },
  { name: 'VRRP bindings', segment: 'vrrp-bindings' },
  CHANGELOG,
  METADATA,
];
