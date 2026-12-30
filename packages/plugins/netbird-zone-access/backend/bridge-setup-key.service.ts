import { getPluginConfigToken } from '@hydrahost/plugin-sdk';
import { BadRequestException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { getTelemetryMeter } from '@repo/telemetry';
import { getErrorMessage } from '@repo/utils';

import {
  ZoneControllerSetupKeyResponseSchema,
  type BridgeSetupKeyRow,
  type NetbirdZoneAccessConfig,
  type ZoneControllerSetupKeyRequest,
  type ZoneControllerSetupKeyResponse,
} from '../schemas';

import { ZctrlSetupKeyRepository } from './bridge-setup-key.repository';
import { HydraOsStateReader } from './hydraos-state.reader';
import { NetbirdApiClient } from './netbird-api.client';
import { LedgerRepository } from './netbird-ledger.repository';
import { isPlanMode, NetbirdPlanModeException } from './netbird-mode';
import { zctrlSetupKeyName } from './netbird-names';
import { findSharedGroupId, ignoreMissing } from './netbird-utils';

const NETBIRD_CONFIG_TOKEN = getPluginConfigToken('netbird-zone-access');

export const ZCTRL_SETUP_KEY_EXPIRES_SECONDS = 3_600;

export const ZCTRL_SETUP_KEY_USAGE_LIMIT = 1;

@Injectable()
export class ZctrlSetupKeyService {
  private readonly logger = new Logger(ZctrlSetupKeyService.name);

  private readonly keysMinted = getTelemetryMeter('brokkr-hub').createCounter(
    'brokkr.netbird.bridge_setup_keys_minted',
    { description: 'NetBird setup keys minted for one zone controller each' },
  );

  constructor(
    @Inject(NetbirdApiClient)
    private readonly netbird: Pick<NetbirdApiClient, 'listGroups' | 'createSetupKey' | 'deleteSetupKey'>,
    @Inject(LedgerRepository) private readonly ledger: Pick<LedgerRepository, 'get'>,
    @Inject(ZctrlSetupKeyRepository)
    private readonly keys: Pick<ZctrlSetupKeyRepository, 'insert' | 'listOlder' | 'delete'>,
    @Inject(HydraOsStateReader) private readonly state: Pick<HydraOsStateReader, 'getZoneById' | 'getZoneZctrl'>,
    @Inject(NETBIRD_CONFIG_TOKEN) private readonly config: NetbirdZoneAccessConfig,
  ) {}

  async mint(zoneId: string, request: ZoneControllerSetupKeyRequest): Promise<ZoneControllerSetupKeyResponse> {
    if (isPlanMode(this.config)) throw new NetbirdPlanModeException('A zone controller setup key');
    const zone = await this.state.getZoneById(zoneId);
    if (!zone) throw new NotFoundException('Zone not found');
    const zctrl = await this.state.getZoneZctrl(zone.id, request.bridgeId);
    if (!zctrl) throw new NotFoundException('Zone controller not found in the zone');

    const zoneGroupId = (await this.ledger.get(zone.id, 'zoneGroup'))?.externalId;
    if (!zoneGroupId) {
      throw new BadRequestException('Zone NetBird group is not provisioned yet — reconcile the zone first');
    }

    const sharedBridgesId = findSharedGroupId(await this.netbird.listGroups(), this.config.sharedGroupBridges);

    const setupKey = await this.netbird.createSetupKey({
      name: zctrlSetupKeyName(zone, zctrl.name),
      expiresSeconds: ZCTRL_SETUP_KEY_EXPIRES_SECONDS,
      usageLimit: ZCTRL_SETUP_KEY_USAGE_LIMIT,
      // a zone controller in maintenance must not rejoin the routing group by enrolling again
      autoGroups: zctrl.inMaintenance ? [sharedBridgesId] : [zoneGroupId, sharedBridgesId],
      ephemeral: false,
      allowExtraDnsLabels: true,
    });

    try {
      await this.keys.insert(zone.id, zctrl.id, setupKey.id);
    } catch (error) {
      await this.deleteKeyQuietly(setupKey.id, zctrl.id);
      throw error;
    }

    await this.deleteOlderKeys(zone.id, zctrl.id, setupKey.id);

    this.keysMinted.add(1);
    return ZoneControllerSetupKeyResponseSchema.parse({
      zoneId: zone.id,
      bridgeId: zctrl.id,
      setupKey: setupKey.key,
      managementUrl: this.config.apiBaseUrl,
      expiresAt: new Date(Date.now() + ZCTRL_SETUP_KEY_EXPIRES_SECONDS * 1000),
    });
  }

  private async deleteOlderKeys(zoneId: string, zctrlId: string, currentKeyId: string): Promise<void> {
    let older: BridgeSetupKeyRow[];
    try {
      older = await this.keys.listOlder(zoneId, zctrlId, currentKeyId);
    } catch (error) {
      this.logger.warn(
        `Failed to list the older NetBird setup keys of zone controller ${zctrlId}: ${getErrorMessage(error)}`,
      );
      return;
    }
    for (const key of older) {
      try {
        await ignoreMissing(this.netbird.deleteSetupKey(key.externalId));
        await this.keys.delete(key.externalId);
      } catch (error) {
        this.logger.warn(
          `Failed to delete the older NetBird setup key ${key.externalId} of zone controller ${zctrlId}: ${getErrorMessage(error)}`,
        );
      }
    }
  }

  private async deleteKeyQuietly(setupKeyId: string, zctrlId: string): Promise<void> {
    try {
      await ignoreMissing(this.netbird.deleteSetupKey(setupKeyId));
    } catch (error) {
      this.logger.warn(
        `Failed to delete the unrecorded NetBird setup key ${setupKeyId} of zone controller ${zctrlId}: ${getErrorMessage(error)}`,
      );
    }
  }
}
