import { JobType } from '@repo/database/enums';
import type { AppRoute } from '@ts-rest/core';
import { z } from 'zod';
import { MAINTENANCE_WINDOW_409_DESCRIPTION, MAINTENANCE_WINDOW_OR_NICKNAME_409_DESCRIPTION } from './responses';

// Deprovision stays out so customer end-rental is open.
const GATED_JOB_TYPES = [
  JobType.Provision,
  JobType.Reprovision,
  JobType.Reboot,
  JobType.PowerOn,
  JobType.PowerOff,
] as const;

export type MaintenanceGatedJobType = (typeof GATED_JOB_TYPES)[number];

/** Job types the hub's `LifecycleService.run()` refuses with 409 inside a device or zone maintenance window. */
export const MAINTENANCE_GATED_JOB_TYPES: ReadonlySet<JobType> = new Set<JobType>(GATED_JOB_TYPES);

/** Rescue reboots outside the lifecycle engine, so it is not a `JobType`; the customer rescue service gates it. */
export const RESCUE_MODE_MAINTENANCE_GATE = 'RescueMode';

export type MaintenanceGatedAction = MaintenanceGatedJobType | typeof RESCUE_MODE_MAINTENANCE_GATE;

/** Maps each maintenance-gated route (spreading `maintenanceGatedErrorResponses`, or its named-deployment variant) to the gated actions its handler can reach. */
export type MaintenanceGatedRouteMap<RouteKey extends PropertyKey> = {
  readonly [K in RouteKey]?: readonly [MaintenanceGatedAction, ...MaintenanceGatedAction[]];
};

export function maintenanceGatedActions(routes: MaintenanceGatedRouteMap<string>): ReadonlySet<MaintenanceGatedAction> {
  return new Set(Object.values(routes).flatMap((actions) => actions ?? []));
}

/** True for the 409 description a maintenance-gated route declares, with or without the deployment-name clause. */
export function isMaintenance409Description(description: string | undefined): boolean {
  return (
    description === MAINTENANCE_WINDOW_409_DESCRIPTION || description === MAINTENANCE_WINDOW_OR_NICKNAME_409_DESCRIPTION
  );
}

/** The 409 description a gated route declares: the name clause only when the route also writes a deployment name. */
export function maintenance409DescriptionFor(writesDeploymentName: boolean): string {
  return writesDeploymentName ? MAINTENANCE_WINDOW_OR_NICKNAME_409_DESCRIPTION : MAINTENANCE_WINDOW_409_DESCRIPTION;
}

/** The 409 response schema a route declares, if any. */
export function conflictSchemaOf(route: AppRoute): z.ZodTypeAny | undefined {
  const responses: Record<number, unknown> = route.responses;
  const schema = responses[409];
  return schema instanceof z.ZodType ? schema : undefined;
}
