import type {
  PluginDeviceSecretRevealStatusRequest,
  PluginRequestDeviceSecretRevealRequest,
  PluginSealedSecrets,
  PluginSecretActor,
  PluginSecretRevealStatus,
  PluginSecretVersion,
  PluginWithdrawDeletedZoneAtomsRequest,
  PluginWriteDeviceSecretRequest,
  PluginWriteZoneSecretRequest,
} from '@hydrahost/plugin-sdk';
import { BadRequestException, Injectable } from '@nestjs/common';
import {
  DeviceSecretKindSchema,
  deviceSecretWriteBodySchema,
  INT4_MAX,
  refineZoneSecretMaterial,
  SecretActorSchema,
  StoredDeviceSecretPurposeSchema,
  WithdrawDeletedZoneAtomsBodySchema,
  ZoneSecretPurposeSchema,
} from '@repo/api-client';
import { ZONE_SNMP_PURPOSES, ZoneSecretService } from 'src/zone-secret/zone-secret.service';
import { z } from 'zod';

import { DeviceSecretAccessService } from './device-secret-access.service';

// The plugin passes `version` in-process as a number, so this stays non-coercing unlike the `:version` path param.
const SecretVersionInputSchema = z.number().int().positive().max(INT4_MAX);

const DelegatedActorSchema = SecretActorSchema.extend({
  ip: z.string().max(64).nullable().optional(),
  userAgent: z.string().max(512).nullable().optional(),
  assertedBy: z
    .object({
      userId: z.string().min(1),
      apiKeyId: z.string().min(1).nullable(),
      ip: z.string().max(64).nullable(),
      verified: z.boolean(),
    })
    .optional(),
});

const WriteDeviceSecretInputSchema = deviceSecretWriteBodySchema(StoredDeviceSecretPurposeSchema, {
  deviceId: z.string().uuid(),
  actor: DelegatedActorSchema,
});

const RequestRevealInputSchema = z.object({
  deviceId: z.string().uuid(),
  purpose: StoredDeviceSecretPurposeSchema,
  version: SecretVersionInputSchema,
  actor: DelegatedActorSchema,
  grantId: z.string().uuid().optional(),
});

const RevealStatusInputSchema = z.object({
  deviceId: z.string().uuid(),
  requestId: z.string().uuid(),
  actor: DelegatedActorSchema,
});

const WriteZoneSecretInputSchema = z
  .object({
    zoneId: z.string().uuid(),
    purpose: ZoneSecretPurposeSchema,
    kind: DeviceSecretKindSchema,
    secret: z.record(z.string()),
    ifAbsent: z.boolean().optional(),
    actor: DelegatedActorSchema,
  })
  .superRefine(refineZoneSecretMaterial);

const ZoneRevealRequestInputSchema = z.object({
  zoneId: z.string().uuid(),
  purpose: ZoneSecretPurposeSchema,
  version: SecretVersionInputSchema,
  actor: DelegatedActorSchema,
});

const ZoneRevealStatusInputSchema = z.object({
  zoneId: z.string().uuid(),
  requestId: z.string().uuid(),
  actor: DelegatedActorSchema,
});

const WithdrawDeletedZoneAtomsInputSchema = WithdrawDeletedZoneAtomsBodySchema.extend({ zoneId: z.string().uuid() });

function assertValidInput(schema: z.ZodTypeAny, input: unknown): void {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new BadRequestException(
      parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
    );
  }
}

// No authz here by design: the trust boundary is documented on the `PLUGIN_SEALED_SECRETS` SDK token.
@Injectable()
export class HostPluginSealedSecrets implements PluginSealedSecrets {
  constructor(
    private readonly access: DeviceSecretAccessService,
    private readonly zoneSecrets: ZoneSecretService,
  ) {}

  async writeDeviceSecret(input: PluginWriteDeviceSecretRequest): Promise<PluginSecretVersion> {
    assertValidInput(WriteDeviceSecretInputSchema, input);
    return this.access.writeFor(input.actor, input.deviceId, {
      purpose: StoredDeviceSecretPurposeSchema.parse(input.purpose),
      kind: DeviceSecretKindSchema.parse(input.kind),
      secret: input.secret,
    });
  }

  async listDeviceSecretVersions(input: { deviceId: string }): Promise<PluginSecretVersion[]> {
    assertValidInput(z.object({ deviceId: z.string().uuid() }), input);
    return this.access.listVersionsFor(input.deviceId);
  }

  async requestDeviceSecretReveal(
    input: PluginRequestDeviceSecretRevealRequest,
  ): Promise<{ requestId: string; status: 'pending' }> {
    assertValidInput(RequestRevealInputSchema, input);
    return this.access.requestRevealFor(
      input.actor,
      input.deviceId,
      StoredDeviceSecretPurposeSchema.parse(input.purpose),
      input.version,
      { grantId: input.grantId },
    );
  }

  async getDeviceSecretRevealStatus(input: PluginDeviceSecretRevealStatusRequest): Promise<PluginSecretRevealStatus> {
    assertValidInput(RevealStatusInputSchema, input);
    return this.access.getRevealStatusFor(input.actor, input.deviceId, input.requestId);
  }

  async writeZoneSecret(
    input: PluginWriteZoneSecretRequest,
  ): Promise<{ created: boolean; version: PluginSecretVersion }> {
    assertValidInput(WriteZoneSecretInputSchema, input);
    const purpose = ZoneSecretPurposeSchema.parse(input.purpose);
    const kind = DeviceSecretKindSchema.parse(input.kind);
    const written = await this.zoneSecrets.writeFor(input.actor, input.zoneId, {
      purpose,
      kind,
      secret: input.secret,
      ifAbsent: input.ifAbsent === true,
    });
    // A host writer stores zone SNMP defaults through this seam; the zone controllers read the default from its zone atom.
    if (written.created && Object.values(ZONE_SNMP_PURPOSES).includes(purpose)) {
      await this.access.applyZoneSnmpDefault(input.zoneId, purpose, input.actor.userId);
    }
    return written;
  }

  async listZoneSecretVersions(input: { zoneId: string }): Promise<PluginSecretVersion[]> {
    assertValidInput(z.object({ zoneId: z.string().uuid() }), input);
    return this.zoneSecrets.listVersionsFor(input.zoneId);
  }

  async requestZoneSecretReveal(input: {
    zoneId: string;
    purpose: string;
    version: number;
    actor: PluginSecretActor;
  }): Promise<{ requestId: string; status: 'pending' }> {
    assertValidInput(ZoneRevealRequestInputSchema, input);
    return this.zoneSecrets.requestRevealFor(
      input.actor,
      input.zoneId,
      ZoneSecretPurposeSchema.parse(input.purpose),
      input.version,
    );
  }

  async getZoneSecretRevealStatus(input: {
    zoneId: string;
    requestId: string;
    actor: PluginSecretActor;
  }): Promise<PluginSecretRevealStatus> {
    assertValidInput(ZoneRevealStatusInputSchema, input);
    return this.zoneSecrets.getRevealStatusFor(input.actor, input.zoneId, input.requestId);
  }

  async withdrawDeletedZoneAtoms(input: PluginWithdrawDeletedZoneAtomsRequest): Promise<{ withdrawn: number }> {
    assertValidInput(WithdrawDeletedZoneAtomsInputSchema, input);
    return this.access.withdrawDeletedZoneAtomsFor(input.zoneId, {
      deviceSecrets: input.deviceSecrets.map(({ deviceId, purpose, kind }) => ({
        deviceId,
        purpose: StoredDeviceSecretPurposeSchema.parse(purpose),
        kind: DeviceSecretKindSchema.parse(kind),
      })),
      zoneSecretPurposes: input.zoneSecretPurposes.map((purpose) => ZoneSecretPurposeSchema.parse(purpose)),
      serverTokenDeviceIds: input.serverTokenDeviceIds,
    });
  }
}
