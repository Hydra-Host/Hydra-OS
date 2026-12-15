import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { getErrorMessage } from '@repo/utils';

import { logInfo, logWarning } from '../../logger';
import type { OwnedDevice, RenderConfig } from './telegraf-config-renderer.service';
import { internalNameOf, renderOwnedDevicesConf } from './telegraf-config-renderer.service';
import { writeConfAtomic } from './write-conf-atomic';

export const APP_CLASS_NAME = 'telegraf-config-writer';

const DEFAULT_DEBOUNCE_SECONDS = 30.0;
const DEFAULT_POLL_INTERVAL_SECONDS = 10.0;
// not world-readable: per-device v2c communities are inline, since telegraf takes no secret reference for one
const DEFAULT_FILE_MODE = 0o640;

export interface TelegrafConfigWriterConfig {
  readonly outputPath: string;
  readonly renderConfig: RenderConfig;
  readonly debounceSeconds?: number;
  readonly pollIntervalSeconds?: number;
  readonly fileMode?: number;
  readonly fileGid: number;
  // when present, called every tick so live zone settings reach the render without a restart.
  readonly resolveRenderConfig?: () => RenderConfig;
  // When present and false, tick() skips: the source isn't primed yet, so don't clobber a good conf.
  readonly isReady?: () => boolean;
  readonly beforeTick?: () => Promise<void>;
}

// The owned device set is fed by the zone controller push (TargetRegistry); this manager only renders + writes.
export type OwnedDevicesFetcher = () => Promise<OwnedDevice[]>;

@Injectable()
export class TelegrafConfigWriterService {
  private readonly debounceSeconds: number;
  private readonly pollIntervalSeconds: number;
  private readonly fileMode: number;

  private lastWrittenHash: string | null = null;
  private lastSeenHash: string | null = null;
  private lastUnnamed = '';
  private stableSince: number | null = null;
  private firstWriteDone = false;
  private running = false;

  constructor(
    private readonly fetchOwnedDevices: OwnedDevicesFetcher,
    private readonly config: TelegrafConfigWriterConfig,
    private readonly jobId: string = '',
  ) {
    this.debounceSeconds = config.debounceSeconds ?? DEFAULT_DEBOUNCE_SECONDS;
    this.pollIntervalSeconds = config.pollIntervalSeconds ?? DEFAULT_POLL_INTERVAL_SECONDS;
    this.fileMode = config.fileMode ?? DEFAULT_FILE_MODE;
  }

  async tick(now: number = monotonicSeconds()): Promise<boolean> {
    await this.config.beforeTick?.();
    if (this.config.isReady && !this.config.isReady()) return false;

    let devices: OwnedDevice[];
    try {
      devices = await this.fetchOwnedDevices();
    } catch (error) {
      logWarning(`fetch owned devices failed: ${getErrorMessage(error)}`, {
        appClassName: APP_CLASS_NAME,
        jobId: this.jobId,
      });
      return false;
    }

    // the renderer leaves these out, so their config never changes; warn when the set does
    const unnamed = devices
      .filter((device) => internalNameOf(device) === null)
      .map((device) => device.device_id)
      .sort()
      .join(', ');
    if (unnamed !== this.lastUnnamed) {
      this.lastUnnamed = unnamed;
      if (unnamed !== '') {
        logWarning(`not collecting devices without an internal name: ${unnamed}`, {
          appClassName: APP_CLASS_NAME,
          jobId: this.jobId,
        });
      }
    }

    const content = renderOwnedDevicesConf(devices, this.config.resolveRenderConfig?.() ?? this.config.renderConfig);
    const currentHash = createHash('sha256').update(content, 'utf8').digest('hex');

    if (!this.firstWriteDone) {
      await this.writeAndRecord(content, currentHash, now);
      this.firstWriteDone = true;
      logInfo(`wrote initial telegraf config: ${devices.length} owned devices, hash=${currentHash.slice(0, 8)}`, {
        appClassName: APP_CLASS_NAME,
        jobId: this.jobId,
      });
      return true;
    }

    if (currentHash !== this.lastSeenHash) {
      this.lastSeenHash = currentHash;
      this.stableSince = now;
    }

    if (
      currentHash !== this.lastWrittenHash &&
      this.stableSince !== null &&
      now - this.stableSince >= this.debounceSeconds
    ) {
      await this.writeAndRecord(content, currentHash, now);
      logInfo(`wrote updated telegraf config: ${devices.length} owned devices, hash=${currentHash.slice(0, 8)}`, {
        appClassName: APP_CLASS_NAME,
        jobId: this.jobId,
      });
      return true;
    }

    return false;
  }

  async start(): Promise<void> {
    this.running = true;
    logInfo(`TelegrafConfigWriter starting; output=${this.config.outputPath}`, {
      appClassName: APP_CLASS_NAME,
      jobId: this.jobId,
    });
    while (this.running) {
      try {
        await this.tick();
      } catch (error) {
        logWarning(`writer tick failed: ${getErrorMessage(error)}`, {
          appClassName: APP_CLASS_NAME,
          jobId: this.jobId,
        });
      }
      await sleep(this.pollIntervalSeconds * 1000);
    }
  }

  async stop(): Promise<void> {
    this.running = false;
  }

  private async writeAndRecord(content: string, contentHash: string, now: number): Promise<void> {
    await writeConfAtomic(this.config.outputPath, content, {
      mode: this.fileMode,
      gid: this.config.fileGid,
      context: { appClassName: APP_CLASS_NAME, jobId: this.jobId },
    });
    this.lastWrittenHash = contentHash;
    this.lastSeenHash = contentHash;
    this.stableSince = now;
  }
}

function monotonicSeconds(): number {
  return performance.now() / 1000;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
