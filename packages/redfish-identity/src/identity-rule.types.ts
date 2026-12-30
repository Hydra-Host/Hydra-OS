import type { IdentityDocuments } from './identity-documents';

// returns the evidence label it matched or null, and reads the ServiceRoot and Manager only, never the System
export type IdentitySignal = (documents: IdentityDocuments) => string | null;

export type PlatformGenerationRead = {
  readonly read: 'manager' | 'system' | 'chassis';
  readonly path: string;
  readonly pattern: RegExp;
};

export type IdentityRule = {
  readonly requires: readonly [IdentitySignal, ...IdentitySignal[]];
  readonly excludes?: readonly IdentitySignal[];
  readonly controllerGeneration?: { readonly name: string; readonly signal: IdentitySignal };
  readonly platformGeneration?: PlatformGenerationRead;
  readonly oemFlavor?: { readonly ignoreKeys: readonly [string, ...string[]] };
};
