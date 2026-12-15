import { z } from 'zod';

// known Device.internalName prefixes per role (`{prefix}-{nnnn}-{zone uuidSuffix}`), from prod usage;
// first entry is the form default.
export const DEVICE_NAME_PREFIXES = {
  Server: [
    'gpu',
    'cpu',
    'storage',
    'control-plane',
    'control-plane-worker',
    'control-plane-etcd',
    'control-plane-ceph',
    'control-plane-lb',
    'ufm',
    'vpn',
  ],
  Bridge: ['bridge'],
  Switch: [
    'ew-leaf',
    'ew-spine',
    'frontend-mgmt',
    'backend-mgmt',
    'mgmt',
    'mgmt-oob',
    'console',
    'ns-leaf',
    'ns-leaf-border',
    'ns-leaf-compute',
    'ns-leaf-control',
    'ns-leaf-hps',
    'ns-spine',
    'ns-spine-tan',
    'access-switch',
  ],
  Router: ['softgate', 'router', 'firewall'],
  PDU: ['pdu'],
  CDU: ['cdu'],
  RackBrush: ['brush-panel'],
  PatchPanel: ['patch-panel'],
} as const;

export type DeviceNamePrefixRole = keyof typeof DEVICE_NAME_PREFIXES;

export const internalNamePrefixSchema = (role: DeviceNamePrefixRole) =>
  z
    .enum(DEVICE_NAME_PREFIXES[role])
    .optional()
    .describe('Prefix for the generated internal name. Applied only when the device has a zone and no internal name.');
