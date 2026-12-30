import type { BmcStackId } from '@repo/utils';

export type IdentityDocumentName = 'serviceRoot' | 'systems' | 'system' | 'manager';

export type FailedReadReason = 'linkMissing' | 'noResponse' | 'httpError' | 'notJson' | 'unreadable';

export type IdentityWarning =
  | {
      readonly code: 'identityUnreadable';
      readonly document: IdentityDocumentName;
      readonly path: string | null;
      readonly reason: FailedReadReason;
    }
  | { readonly code: 'noRuleMatched' }
  | { readonly code: 'controllerGenerationUnknown'; readonly families: readonly BmcStackId[] }
  | { readonly code: 'rulesOverlap'; readonly stacks: readonly BmcStackId[] };

export type BmcIdentityWarningCode = 'stackDivergence' | IdentityWarning['code'];

export type CpuVendor = 'intel' | 'amd' | 'arm';

export type PlatformGeneration = {
  readonly value: string;
  readonly source: 'manager' | 'system' | 'chassis' | 'none';
  readonly raw: string | null;
};

export type IdentityRawFields = {
  readonly serviceRootVendor: string | null;
  readonly serviceRootProduct: string | null;
  readonly redfishVersion: string | null;
  readonly serviceRootOemKeys: readonly string[];
  readonly systemManufacturer: string | null;
  readonly systemModel: string | null;
  readonly systemSubModel: string | null;
  readonly chassisModel: string | null;
  readonly managerModel: string | null;
  readonly managerOemKeys: readonly string[];
  readonly bmcFirmwareVersion: string | null;
  readonly biosVersion: string | null;
};

export type RedfishIdentity = {
  readonly resolvedStack: BmcStackId;
  readonly ruleVia: readonly string[];
  readonly resolverVersion: number;
  readonly controllerGeneration: string | null;
  readonly platformGeneration: PlatformGeneration;
  readonly oemFlavor: string | null;
  readonly cpuVendor: CpuVendor | null;
  readonly make: string | null;
  readonly systemUuid: string | null;
  readonly raw: IdentityRawFields;
  readonly warning: IdentityWarning | null;
};
