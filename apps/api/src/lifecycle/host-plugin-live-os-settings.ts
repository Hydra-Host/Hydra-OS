import type {
  PluginLiveOsSettings,
  PluginPlatformLiveOs,
  PluginRepublishDeviceModelRequest,
  PluginSetPlatformLiveOsRequest,
  PluginSetZoneLiveOsRequest,
  PluginZoneLiveOs,
  PluginZoneLiveOsRequest,
} from '@hydrahost/plugin-sdk';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { isLiveOsSlug } from '@repo/utils';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { LiveOsRepublisher } from 'src/zctrl/device-record/live-os-republisher.service';
import { LiveOsReader, PLATFORM_SETTINGS_ID, requireLiveLayerId } from 'src/zctrl/device-record/live-os.reader';
import { ZoneLiveOsStore } from 'src/zctrl/device-record/zone-live-os.store';

// No authz here by design: plugins gate their own callers (operator-only) — the
// trust boundary is documented on the `PLUGIN_LIVE_OS_SETTINGS` SDK token.
@Injectable()
export class HostPluginLiveOsSettings implements PluginLiveOsSettings {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly liveOsReader: LiveOsReader,
    private readonly republisher: LiveOsRepublisher,
    private readonly zoneLiveOs: ZoneLiveOsStore,
    @Logger(HostPluginLiveOsSettings.name) private readonly logger: LoggerService,
  ) {}

  async getPlatformLiveOs(): Promise<PluginPlatformLiveOs> {
    const slug = await this.liveOsReader.platformSlug();
    return {
      defaultLiveOs: isLiveOsSlug(slug) ? slug : null,
      effective: await this.liveOsReader.platformDefault(),
      options: await this.liveOsReader.options(),
    };
  }

  async setPlatformLiveOs(input: PluginSetPlatformLiveOsRequest): Promise<PluginPlatformLiveOs> {
    const { liveOs } = input;
    let defaultLiveLayerId: string | null = null;
    if (liveOs !== null) {
      if (!isLiveOsSlug(liveOs)) {
        throw new BadRequestException(`'${liveOs}' is not a live OS layer`);
      }
      defaultLiveLayerId = await requireLiveLayerId(this.prisma, liveOs);
    }

    await this.prisma.platformSettings.upsert({
      where: { id: PLATFORM_SETTINGS_ID },
      create: { id: PLATFORM_SETTINGS_ID, defaultLiveLayerId },
      update: { defaultLiveLayerId },
    });
    this.logger.log(`Platform live OS set to ${liveOs ?? 'the built-in default'} | actor=${input.triggeredByEmail}`);
    await this.republisher.enqueue({ level: 'platform' });
    return this.getPlatformLiveOs();
  }

  async getZoneLiveOs({ zoneId }: PluginZoneLiveOsRequest): Promise<PluginZoneLiveOs> {
    const liveOs = await this.zoneLiveOs.get(zoneId);
    if (!liveOs) throw new NotFoundException('Zone not found');
    return liveOs;
  }

  async setZoneLiveOs({ zoneId, liveOs, triggeredByEmail }: PluginSetZoneLiveOsRequest): Promise<PluginZoneLiveOs> {
    const result = await this.zoneLiveOs.set(zoneId, liveOs);
    if (!result) throw new NotFoundException('Zone not found');
    this.logger.log(`Live OS for zone ${zoneId} set to ${liveOs ?? 'platform default'} | actor=${triggeredByEmail}`);
    return result;
  }

  async republishDeviceModel({ deviceModelId }: PluginRepublishDeviceModelRequest): Promise<void> {
    try {
      await this.republisher.enqueue({ level: 'device-model', deviceModelId });
    } catch (error) {
      this.logger.warn(
        `Boot record republish for device model ${deviceModelId} was not queued; its devices keep their records until their next lifecycle action: ${getErrorMessage(error)}`,
      );
    }
  }
}
