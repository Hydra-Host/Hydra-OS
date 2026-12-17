import type { Type } from '@nestjs/common';
import type { AppRouter } from '@ts-rest/core';
import type { z } from 'zod';

import type { ContractDeclarations } from './contracts';
import type { HydraOsGateName } from './gates';
import type { PluginPathAlias } from './path-alias';
import type { PluginCspContribution } from './plugin-csp';
import type { PluginDocument } from './plugin-document';
import type { PluginPermissionDefinition, PluginRoleGrants } from './plugin-permissions';
import type { PluginRoutePolicy } from './route-policy';

export interface PluginManifest<
  TConfigSchema extends z.ZodTypeAny | undefined = z.ZodTypeAny | undefined,
> extends ContractDeclarations {
  id: string;

  version: string;

  /** mirrors `PluginFrontendManifest.operatorOnly` so that `GET /plugins/enabled` can report it; it gates no backend route, so use `PluginOperatorGuard`.
   * @experimental */
  operatorOnly?: boolean;

  schemaName?: string;

  migrationsDir?: string;

  /** Lazy import, e.g. `() => import('./backend')` — a thunk so backend code never enters the apps/web bundle and gets its own chunk on the api side. */
  backendModule?: () => Promise<{ default: Type<unknown> } | Type<unknown>>;

  /** @experimental */
  contract?: AppRouter;

  configSchema?: TConfigSchema;

  allowedGates?: readonly HydraOsGateName[];

  /** Catalog keys this plugin owns. Merged for every loaded plugin, including disabled ones. */
  permissions?: readonly PluginPermissionDefinition[];

  /** System role slug to the keys of this plugin's own `permissions` that role receives. Owner and Admin always receive every key. */
  roleGrants?: PluginRoleGrants;

  bridgeModule?: () => Promise<{ default: Type<unknown> } | Type<unknown>>;

  /** CSP sources the host adds, while this plugin is enabled, to the app policy: the policy of every response that no plugin document claims. */
  csp?: PluginCspContribution;

  /** CSP sources the host adds, while this plugin is enabled, to the policy of the staff hostname. A source of `csp` or of a document never applies there.
   * @experimental */
  staffCsp?: PluginCspContribution;

  /** Pages with their own headers and CSP, while this plugin is enabled.
   * @experimental */
  documents?: readonly PluginDocument[];

  /** Full host client access. Without it the plugin gets PLUGIN_SCHEMA_DB only. @experimental */
  dataAccess?: 'full';

  /** The audience of each backend route. Without it the host warns at boot, and it does not boot when the plugin declares an operator-scope permission. @experimental */
  routePolicy?: PluginRoutePolicy;

  /** Old paths that the host rewrites to routes of this plugin until an end date. @experimental */
  pathAliases?: readonly PluginPathAlias[];
}

/** the fields that both manifests of a plugin spread from one `manifest.ts`, so the two halves cannot disagree on them.
 * @experimental */
export interface PluginManifestBase extends ContractDeclarations {
  id: string;
  version: string;
  /** @deprecated use `audience: 'operator'` on the frontend manifest */
  operatorOnly?: boolean;
}
