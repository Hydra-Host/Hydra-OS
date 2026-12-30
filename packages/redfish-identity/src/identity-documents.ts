import { z } from 'zod';

import {
  computerSystemSchema,
  managerSchema,
  redfishLinkListSchema,
  serviceRootSchema,
  type ComputerSystem,
  type Manager,
  type RedfishLink,
  type ServiceRoot,
} from './documents';
import { selectHostSystemPath } from './host-system';

export const systemsCollectionSchema = z.object({ Members: redfishLinkListSchema });

export const chassisIdentitySchema = z.object({ Model: z.string().nullable().catch(null) });

export type ChassisIdentity = z.infer<typeof chassisIdentitySchema>;

export type IdentityDocuments = {
  readonly serviceRoot: ServiceRoot;
  readonly system: ComputerSystem;
  readonly manager: Manager;
};

export const EMPTY_IDENTITY_DOCUMENTS: IdentityDocuments = {
  serviceRoot: serviceRootSchema.parse({}),
  system: computerSystemSchema.parse({}),
  manager: managerSchema.parse({}),
};

export function linkPath(link: RedfishLink | null | undefined): string | null {
  if (link === null || link === undefined) return null;
  return link['@odata.id'] ?? link.href;
}

export function hostSystemPath(members: readonly RedfishLink[]): string | null {
  return selectHostSystemPath(members.map(linkPath));
}

export function systemLinkPath(system: ComputerSystem, relation: 'ManagedBy' | 'Chassis'): string | null {
  return linkPath(system.Links?.[relation][0]) ?? linkPath(system.links?.[relation][0]);
}

export function oemKeys(oem: Record<string, unknown> | null): readonly string[] {
  return oem === null ? [] : Object.keys(oem);
}
