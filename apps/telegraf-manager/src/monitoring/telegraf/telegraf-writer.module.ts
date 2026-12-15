import type { OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { Controller, Get, Injectable, Module, Req, Res } from '@nestjs/common';
import { isCredentialsCaller } from '@repo/monitoring-common';
import { getErrorMessage } from '@repo/utils';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { loadTelegrafManagerConfig } from '../../config/telegraf-manager.config';
import { logWarning } from '../../logger';
import { ZctrlProxyClient, undiciTransport } from '../../zctrl/zctrl-proxy.client';

import { BaseConfWriter } from './base-conf';
import { SnmpSecretStore } from './snmp-secret-store';
import { TargetRegistry } from './target-registry';
import { TargetsModule } from './targets.module';
import { buildWriterConfig, withZoneConfig } from './telegraf-config';
import { TelegrafConfigWriterService } from './telegraf-config-writer.service';

@Injectable()
class TelegrafWriterRuntime implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly writer: TelegrafConfigWriterService;
  private readonly baseConf: BaseConfWriter | null;

  constructor(registry: TargetRegistry, secrets: SnmpSecretStore) {
    const base = buildWriterConfig();
    const settings = loadTelegrafManagerConfig();
    const baseConf =
      settings.base === null
        ? null
        : new BaseConfWriter(settings.base, settings.confGid, () => registry.zoneConfig()?.config ?? null);
    this.baseConf = baseConf;
    // passphrases are fetched before each render so readiness and revision match the rendered file
    const fetchDevices = async () => {
      const devices = registry.listMonitored();
      await secrets.refresh(devices);
      return devices;
    };
    this.writer = new TelegrafConfigWriterService(fetchDevices, {
      ...base,
      resolveRenderConfig: () => ({
        ...withZoneConfig(base.renderConfig, registry.zoneConfig()),
        snmp_v3_ready: secrets.readyDeviceIds(),
        snmp_secrets_revision: secrets.revision(),
      }),
      isReady: () => registry.isPrimed(),
      beforeTick: baseConf === null ? undefined : async () => void (await baseConf.sync()),
    });
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.baseConf?.sync();
    // Fire-and-forget the render loop; never await it or AppModule boot would hang for its lifetime.
    void this.writer.start().catch((error) => logWarning(`telegraf writer loop crashed: ${getErrorMessage(error)}`));
  }

  async onApplicationShutdown(): Promise<void> {
    await this.writer.stop();
  }
}

// telegraf's [[secretstores.http]] reads this when it loads owned.conf; plaintext, so it sits behind the same
// gate as the zone controller's credential routes
@Controller()
class SnmpSecretsController {
  private readonly token = loadTelegrafManagerConfig().credentialsToken;

  constructor(private readonly secrets: SnmpSecretStore) {}

  @Get('api/telegraf/secrets')
  async secretsForTelegraf(@Req() req: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    if (!isCredentialsCaller(req, this.token)) {
      await reply.status(403).send({ error: 'loopback and credentials token only' });
      return;
    }
    await reply.status(200).send(this.secrets.secrets());
  }
}

@Module({
  imports: [TargetsModule],
  controllers: [SnmpSecretsController],
  providers: [
    TelegrafWriterRuntime,
    {
      provide: SnmpSecretStore,
      useFactory: () => {
        const { zctrlApiUrl, credentialsToken } = loadTelegrafManagerConfig();
        return new SnmpSecretStore(new ZctrlProxyClient(undiciTransport(zctrlApiUrl, credentialsToken)));
      },
    },
  ],
})
export class TelegrafWriterModule {}
