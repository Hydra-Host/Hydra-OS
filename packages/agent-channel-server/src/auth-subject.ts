// Authenticated caller identity attached by the bearer-token auth interceptor; minting/verification stays app-side.

// null on a token minted before boot binding and on a mint that no boot started
export interface BootBinding {
  bootId: string | null;
  peerIp: string | null;
  planId: string | null;
}

export const NO_BOOT_BINDING: BootBinding = { bootId: null, peerIp: null, planId: null };

export interface DeviceSubject extends BootBinding {
  kind: 'device';
  deviceId: string;
  issuedAt: number;
}

export interface DiscoverySubject extends BootBinding {
  kind: 'discovery';
  discoveryId: string;
  issuedAt: number;
  expiresAt: number;
}

// A zone controller host's agent. Distinct from 'device' so setup.* secret delivery can tell a zone controller
// from bare metal. The `kind` literal and `bridgeId` member are wire values and stay.
export interface ZctrlSubject {
  kind: 'bridge';
  bridgeId: string;
  issuedAt: number;
}

// Single-use credential that may only be exchanged via RenewToken for a fresh token of the granted kind.
export interface BootstrapSubject extends BootBinding {
  kind: 'bootstrap';
  grants: 'device' | 'discovery';
  subjectId: string;
  tokenHash: string;
  issuedAt: number;
  expiresAt: number;
}

export type AuthSubject = DeviceSubject | DiscoverySubject | ZctrlSubject | BootstrapSubject;

/** @deprecated Use `ZctrlSubject`. */
export type BridgeSubject = ZctrlSubject;
