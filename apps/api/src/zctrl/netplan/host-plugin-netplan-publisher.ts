import type { PluginNetplanAtomWrite, PluginNetplanPublisher, PluginNetplanRefreshResult } from '@hydrahost/plugin-sdk';
import { Injectable } from '@nestjs/common';
import type { AtomWriteResult } from 'src/common/redis';
import { NetplanPublisherService } from './netplan-publisher.service';

// the plugin contract names only the stale refusal, so a suspended-zone refusal reaches a plugin as a bare `written: false`
function toPluginWrite(result: AtomWriteResult): PluginNetplanAtomWrite {
  return result.reason === 'stale' ? { written: result.written, reason: 'stale' } : { written: result.written };
}

@Injectable()
export class HostPluginNetplanPublisher implements PluginNetplanPublisher {
  constructor(private readonly netplanPublisher: NetplanPublisherService) {}

  async refreshForDevice(input: { deviceId: string }): Promise<PluginNetplanRefreshResult> {
    const { live, deploy } = await this.netplanPublisher.refreshForDevice(input.deviceId);
    return { live: toPluginWrite(live), deploy: deploy && toPluginWrite(deploy) };
  }
}
