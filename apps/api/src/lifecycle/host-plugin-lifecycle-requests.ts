import type {
  PluginDeprovisionRequest,
  PluginLifecycleDeprovisionRequest,
  PluginLifecycleJobRef,
  PluginLifecycleRequests,
  PluginPowerControlRequest,
  PluginProvisionRequest,
  PluginRebootRequest,
  PluginReprovisionRequest,
} from '@hydrahost/plugin-sdk';
import { Injectable } from '@nestjs/common';
import { OperatingSystemSlugSchema, ReprovisionDiskLayoutSchema } from '@repo/api-client';
import { RequestSource } from '@repo/database';
import type { LifecycleJobRecord } from '@repo/lifecycle';
import { z } from 'zod';

import { LifecycleService, type LifecycleJobAudit, type LifecycleRequestOptions } from './lifecycle.service';
import { ProvisionRequestSchema } from './operations/provision.operation';

// The SDK's structural types are looser than the engine's (plain-string OS slug,
// unhardened disk layouts), so every plugin request re-parses through the engine's schemas.
const PluginReprovisionRequestSchema = z.object({
  deviceId: z.string(),
  userId: z.string(),
  organizationId: z.string(),
  deploymentName: z.string(),
  operatingSystemSlug: OperatingSystemSlugSchema,
  sshKeyIds: z.array(z.string()),
  diskLayouts: z.array(ReprovisionDiskLayoutSchema),
  cloudInit: z.string().nullable(),
  ipxeUrl: z.string().nullable(),
  customizations: z.array(z.string()).nullable(),
  tee: z.boolean().optional(),
  passwordHash: z.string().nullable().optional(),
  source: z.nativeEnum(RequestSource),
});

export const RequestSourceSchema = z.nativeEnum(RequestSource);

// Parsed, so a value of the wrong kind fails here and never reads as "omitted".
const ExpectedDeploymentIdSchema = z.string().min(1).optional();
const ExpectedNoDeploymentSchema = z.null().optional();

const OPERATOR_OPTIONS: LifecycleRequestOptions = { bypassMaintenanceGate: true };

function toJobRef(job: LifecycleJobRecord): PluginLifecycleJobRef {
  return { jobId: job.data.id, jobType: job.data.jobType, phase: job.data.phase };
}

function takeAudit(input: {
  retriedFromJobId?: string;
  retriedBy?: string;
  retryReason?: string;
  triggeredByEmail?: string;
}): LifecycleJobAudit | undefined {
  const audit: LifecycleJobAudit = {};
  if (input.triggeredByEmail) audit.triggeredByEmail = input.triggeredByEmail;
  if (input.retriedFromJobId && input.retriedBy) {
    audit.retriedFromJobId = input.retriedFromJobId;
    audit.retriedBy = input.retriedBy;
    if (input.retryReason) audit.retryReason = input.retryReason;
  }
  if (!audit.triggeredByEmail && !audit.retriedFromJobId) return undefined;
  return audit;
}

// No authz and no maintenance gate by design: this is the operator surface, and plugins gate their own
// callers. The trust boundary is documented on the `PLUGIN_LIFECYCLE_REQUESTS` SDK token.
@Injectable()
export class HostPluginLifecycleRequests implements PluginLifecycleRequests {
  constructor(private readonly lifecycle: LifecycleService) {}

  async requestProvision(input: PluginProvisionRequest): Promise<PluginLifecycleJobRef> {
    const audit = takeAudit(input);
    const request = ProvisionRequestSchema.parse(input);
    return toJobRef(await this.lifecycle.requestProvisionAsOperator(request, audit, OPERATOR_OPTIONS));
  }

  async requestReprovision(input: PluginReprovisionRequest): Promise<PluginLifecycleJobRef> {
    // Rebuilt field-by-field: with strictNullChecks off the Zod-inferred shape is
    // all-optional and not assignable to the required-field ReprovisionRequest.
    const audit = takeAudit(input);
    const parsed = PluginReprovisionRequestSchema.parse(input);
    return toJobRef(
      await this.lifecycle.requestReprovision(
        {
          deviceId: parsed.deviceId,
          userId: parsed.userId,
          organizationId: parsed.organizationId,
          deploymentName: parsed.deploymentName,
          operatingSystemSlug: parsed.operatingSystemSlug,
          sshKeyIds: parsed.sshKeyIds,
          diskLayouts: parsed.diskLayouts,
          cloudInit: parsed.cloudInit,
          ipxeUrl: parsed.ipxeUrl,
          customizations: parsed.customizations,
          tee: parsed.tee,
          passwordHash: parsed.passwordHash,
          source: parsed.source,
        },
        audit,
        OPERATOR_OPTIONS,
      ),
    );
  }

  async requestDeprovision(input: PluginDeprovisionRequest): Promise<PluginLifecycleJobRef> {
    return toJobRef(
      await this.lifecycle.requestDeprovision({
        deviceId: input.deviceId,
        userId: input.userId,
        organizationId: input.organizationId,
        source: RequestSourceSchema.parse(input.source),
        triggeredByEmail: input.triggeredByEmail,
        gateOverride: input.gateOverride,
        expectedDeploymentId: ExpectedDeploymentIdSchema.parse(input.expectedDeploymentId),
      }),
    );
  }

  async requestLifecycleDeprovision(input: PluginLifecycleDeprovisionRequest): Promise<PluginLifecycleJobRef> {
    return toJobRef(
      await this.lifecycle.requestDeprovisionWithoutDeployment({
        deviceId: input.deviceId,
        userId: input.userId,
        source: RequestSourceSchema.parse(input.source),
        triggeredByEmail: input.triggeredByEmail,
        expectedDeploymentId: ExpectedNoDeploymentSchema.parse(input.expectedDeploymentId),
      }),
    );
  }

  async requestReboot(input: PluginRebootRequest): Promise<PluginLifecycleJobRef> {
    return toJobRef(
      await this.lifecycle.requestReboot(
        {
          deviceId: input.deviceId,
          userId: input.userId,
          organizationId: input.organizationId,
          source: RequestSourceSchema.parse(input.source),
          triggeredByEmail: input.triggeredByEmail,
        },
        OPERATOR_OPTIONS,
      ),
    );
  }

  async requestPowerControl(input: PluginPowerControlRequest): Promise<PluginLifecycleJobRef> {
    return toJobRef(
      await this.lifecycle.requestPowerControl(
        {
          operation: input.operation,
          deviceId: input.deviceId,
          userId: input.userId,
          organizationId: input.organizationId,
          source: RequestSourceSchema.parse(input.source),
          triggeredByEmail: input.triggeredByEmail,
        },
        OPERATOR_OPTIONS,
      ),
    );
  }
}
