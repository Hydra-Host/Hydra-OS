import type { OrganizationMembershipRole } from './shared-types';

export const PLUGIN_REQUEST_CONTEXT = Symbol.for('@hydrahost/plugin-sdk/PLUGIN_REQUEST_CONTEXT');

export type PluginAuthType = 'session' | 'api-key';

/** Policy for `requireOperator`. Omit or pass an empty `adminOrganizationId` to accept only the operator audience. */
export type PluginOperatorPolicy = {
  /** @deprecated ignored for a session when a staff policy is bound; the operator audience applies */
  adminOrganizationId?: string;
};

/** @experimental */
export interface PluginAuditPayload {
  readonly triggeredBy: string;
  readonly triggeredByEmail: string;
  readonly organizationId: string;
  readonly requestId: string | null;
  readonly isStaff: boolean;
  readonly extra: Readonly<Record<string, unknown>>;
}

/** @experimental */
export type PluginRequestEvidence = {
  method?: string | null;
  path?: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  apiKeyId: string | null;
  apiKeyLabel: string | null;
};

/** @experimental */
export function formatAuditActor(audit: PluginAuditPayload): string {
  return `actor=${audit.triggeredByEmail} (${audit.triggeredBy})`;
}

export interface PluginRequestContext {
  readonly userId: string;

  readonly email: string;

  readonly firstName: string;

  readonly lastName: string;

  readonly organizationId: string;

  readonly role: OrganizationMembershipRole;

  readonly isInstanceOperator: boolean;

  readonly authType: PluginAuthType;

  /** @experimental */
  readonly requestId: string | null;

  /** @experimental */
  readonly isStaff: boolean;

  /** Instance operator, or staff. @experimental */
  readonly isOperatorAudience: boolean;

  /** Keys are `resource:action`, as `hasPermission` composes them. @experimental */
  readonly permissions: ReadonlySet<string>;

  requirePermission(resource: string, action: string): void;

  /** @experimental */
  hasPermission(resource: string, action: string): boolean;

  requireInstanceOperator(): void;

  /** The operator audience always; a matching non-empty adminOrganizationId also, for an API key or while no staff policy is bound. */
  requireOperator(policy?: PluginOperatorPolicy): void;

  /** @experimental */
  requireStaff(): void;

  requireSessionAuth(): void;

  /** Caller data goes under `extra`, so it cannot replace the actor fields. @experimental */
  buildAuditPayload(extra?: Readonly<Record<string, unknown>>): PluginAuditPayload;

  /** The HTTP method and path, caller IP, user agent and acting API key of the request. @experimental */
  requestEvidence?(): PluginRequestEvidence;
}
