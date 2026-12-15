import { ErrorResponseSchema } from '../schemas/responses';

/** Spread into every route behind UnifiedIdentityGuard; genuinely @Public() routes must NOT spread these. */
export const authedErrorResponses = {
  401: ErrorResponseSchema,
} as const;

export const authedRoleGatedErrorResponses = {
  401: ErrorResponseSchema,
  403: ErrorResponseSchema,
} as const;

/** Delete routes taking `?force=true`: 409 while the record is in use, 403 when a forced delete lacks a permission it needs. */
export const forceDeleteErrorResponses = {
  ...authedRoleGatedErrorResponses,
  404: ErrorResponseSchema,
  409: ErrorResponseSchema,
} as const;

export const MAINTENANCE_WINDOW_409_DESCRIPTION =
  'Conflict, including a device inside an active maintenance window (its own or its zone’s); the message carries the window’s customer-facing text.';

/** The 409 of the routes that rename a deployment: the per-organization active-nickname index rejected the name. */
export const DEPLOYMENT_NICKNAME_409_DESCRIPTION =
  'Conflict: the organization already has an active deployment with that name.';

/** The maintenance 409 of a route that also names a deployment, so it can hit the per-organization active-nickname index. */
export const MAINTENANCE_WINDOW_OR_NICKNAME_409_DESCRIPTION =
  'Conflict, including a device inside an active maintenance window (its own or its zone’s), where the message carries the window’s customer-facing text, or an organization that already has an active deployment with that name.';

/** Spread into routes whose handler reaches a `MaintenanceGatedAction` (./maintenance-gate) and writes no deployment name; replaces any route-local 409. */
export const maintenanceGatedErrorResponses = {
  409: ErrorResponseSchema.describe(MAINTENANCE_WINDOW_409_DESCRIPTION),
} as const;

/** `maintenanceGatedErrorResponses` for the gated routes that also write a deployment name (each package's `*_NAME_WRITING_ROUTES`). */
export const maintenanceGatedNamedDeploymentErrorResponses = {
  409: ErrorResponseSchema.describe(MAINTENANCE_WINDOW_OR_NICKNAME_409_DESCRIPTION),
} as const;
