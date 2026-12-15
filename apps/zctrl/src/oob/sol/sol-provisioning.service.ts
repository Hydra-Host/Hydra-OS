import { Injectable } from '@nestjs/common';

import { deviceLanChannel } from '../../common/redis/redis-keys';
import { getLogger } from '../../logger/logger.service';
import { getIpmiConfig } from '../ipmi/ipmi.config.js';
import { validateIp, validateUsername } from '../ipmi/validation.js';
import { discoverChannel } from './sol-channel-discovery';
import { resultError } from './sol-ipmi-output';
import { SolPrerequisiteError } from './sol-prerequisite.error';
import type {
  EnsureSolEnabledParams,
  EnsureSolEnabledResult,
  SolCommandContext,
  SolProvisioningCache,
  SolProvisioningCipherFn,
  SolProvisioningDeps,
  SolProvisioningHandlers,
  SolProvisioningLogger,
  SolProvisioningTransportFn,
} from './sol-provisioning.types';
import { findUserId, privilegeMeets, readUserPrivilege } from './sol-user-access';

import type { IPMIDevice, IPMIResult } from '@repo/ipmi';

export type {
  EnsureSolEnabledParams,
  EnsureSolEnabledResult,
  SolProvisioningCache,
  SolProvisioningCipherFn,
  SolProvisioningDeps,
  SolProvisioningHandlers,
  SolProvisioningLogger,
  SolProvisioningTransportFn,
} from './sol-provisioning.types';
export { privilegeMeets, SolPrerequisiteError };
export type { IPMIDevice, IPMIResult };

interface SolInfoState {
  enabled: boolean;
  privilegeLevel: string;
}

const FORWARDING_LOGGER: SolProvisioningLogger = {
  info: (msg, ctx) => void getLogger().info(msg, ctx),
  warning: (msg, ctx) => void getLogger().warning(msg, ctx),
  debug: (msg, ctx) => void getLogger().debug(msg, ctx),
};

@Injectable()
export class SolProvisioningService {
  static readonly CACHE_TTL_SECONDS = 86400;

  readonly jobId: string;
  private readonly timeout: number;
  private readonly cache: SolProvisioningCache;
  private readonly getCipher: SolProvisioningCipherFn;
  private readonly transport: SolProvisioningTransportFn;
  private readonly handlers: SolProvisioningHandlers;
  private readonly buildBaseCommand: (device: IPMIDevice) => readonly string[];
  private readonly logger: SolProvisioningLogger;
  private readonly commands: SolCommandContext;

  constructor(jobId: string, deps: SolProvisioningDeps) {
    this.jobId = jobId;
    this.timeout = getIpmiConfig().commandTimeout;
    this.cache = deps.cache;
    this.getCipher = deps.getCipher;
    this.transport = deps.transport;
    this.handlers = deps.handlers;
    this.buildBaseCommand = deps.buildBaseCommand;
    this.logger = deps.logger ?? FORWARDING_LOGGER;
    this.commands = {
      jobId,
      logger: this.logger,
      runRaw: (device, extraArgv) => this.runRaw(device, extraArgv),
    };
  }

  async ensureSolEnabled(params: EnsureSolEnabledParams): Promise<EnsureSolEnabledResult> {
    const { deviceId, password } = params;
    const bmcIp = validateIp(params.bmcIp);
    const username = validateUsername(params.username);
    const portRaw = params.port === undefined ? 623 : params.port;
    const port = Math.trunc(Number(portRaw));
    if (!Number.isFinite(port)) {
      throw new TypeError(`port must be a finite number, received: ${String(portRaw)}`);
    }

    const baseDevice: IPMIDevice = {
      ip: bmcIp,
      username,
      password,
      port,
      cipher: null,
      jobId: this.jobId,
    };
    const cipher = await this.getCipher(baseDevice, deviceId);
    const device: IPMIDevice = { ...baseDevice, cipher };

    try {
      return await this.run(device, deviceId, username);
    } catch (exc) {
      if (exc instanceof SolPrerequisiteError) {
        const errLower = exc.message.toLowerCase();
        if (errLower.includes('invalid channel') || errLower.includes('parameter out of range')) {
          await this.logger.warning(
            `SOL prerequisite error may be stale channel cache; clearing and retrying: ${exc.message}`,
            { jobId: this.jobId },
          );
          if (deviceId) await this.cache.delete(deviceLanChannel(deviceId), this.jobId);
          return this.run(device, deviceId, username);
        }
      }
      throw exc;
    }
  }

  private async run(device: IPMIDevice, deviceId: string | null, username: string): Promise<EnsureSolEnabledResult> {
    const actions: string[] = [];

    const channel = await discoverChannel(
      this.commands,
      this.cache,
      SolProvisioningService.CACHE_TTL_SECONDS,
      device,
      deviceId,
    );
    await this.logger.info(`LAN channel for ${device.ip}: ${channel}`, { jobId: this.jobId });

    const solInfo = await this.readSolInfo(device, channel);
    const channelSolWasEnabled = solInfo.enabled;

    if (!channelSolWasEnabled) {
      await this.enableChannelSol(device, channel);
      actions.push(`Enabled SOL on channel ${channel}`);
    } else {
      await this.logger.info('Channel SOL already enabled, skipping', { jobId: this.jobId });
    }

    const userId = await findUserId(this.commands, device, channel, username);
    await this.logger.info(`IPMI user '${username}' has user ID ${userId}`, { jobId: this.jobId });

    const payloadStatus = await this.readUserPayloadStatus(device, channel, userId);
    let userPayloadWasEnabled: boolean;
    if (payloadStatus === null) {
      await this.logger.warning('sol payload status not supported; enabling unconditionally', { jobId: this.jobId });
      await this.enableUserPayload(device, channel, userId);
      userPayloadWasEnabled = false;
      actions.push(`Enabled SOL payload for user ${userId} on channel ${channel} (firmware fallback)`);
    } else if (!payloadStatus) {
      await this.enableUserPayload(device, channel, userId);
      userPayloadWasEnabled = false;
      actions.push(`Enabled SOL payload for user ${userId} on channel ${channel}`);
    } else {
      userPayloadWasEnabled = true;
      await this.logger.info('User SOL payload already enabled, skipping', { jobId: this.jobId });
    }

    const userPriv = await readUserPrivilege(this.commands, device, channel, userId);
    const solMinPriv = solInfo.privilegeLevel;
    if (!privilegeMeets(userPriv, solMinPriv)) {
      throw new SolPrerequisiteError(
        `User '${username}' privilege ${userPriv} is below the channel SOL minimum ` +
          `${solMinPriv}. Elevate the user's privilege manually before retrying.`,
      );
    }
    await this.logger.info(`User privilege ${userPriv} meets SOL minimum ${solMinPriv}`, { jobId: this.jobId });

    if (actions.length > 0) {
      await this.logger.info(`SOL prerequisites configured: ${JSON.stringify(actions)}`, {
        jobId: this.jobId,
      });
    } else {
      await this.logger.info('All SOL prerequisites already satisfied, no changes made', {
        jobId: this.jobId,
      });
    }

    return {
      channel,
      user_id: userId,
      privilege: userPriv,
      channel_sol_was_enabled: channelSolWasEnabled,
      user_payload_was_enabled: userPayloadWasEnabled,
      actions,
    };
  }

  private async runRaw(device: IPMIDevice, extraArgv: readonly string[]): Promise<IPMIResult> {
    const command = [...this.buildBaseCommand(device), ...extraArgv];
    return this.transport(command, device.password, this.timeout, {
      cipherUsed: device.cipher,
      jobId: this.jobId,
    });
  }

  private async readSolInfo(device: IPMIDevice, channel: number): Promise<SolInfoState> {
    const result = await this.handlers.solInfo(device, channel, { timeout: this.timeout });
    if (!result.ok) {
      throw new SolPrerequisiteError(`Failed to read SOL info on channel ${channel}: ${resultError(result)}`);
    }

    await this.logger.debug(`sol info output:\n${result.stdout}`, { jobId: this.jobId });

    const enabledMatch = /^Enabled\s*:\s*(true|false)\s*$/im.exec(result.stdout);
    if (enabledMatch === null || enabledMatch[1] === undefined) {
      throw new SolPrerequisiteError(`Could not parse SOL enabled state from sol info output on channel ${channel}`);
    }

    const privMatch = /^Privilege Level\s*:\s*(\w+)\s*$/m.exec(result.stdout);
    if (privMatch === null || privMatch[1] === undefined) {
      throw new SolPrerequisiteError(`Could not parse SOL privilege level from sol info output on channel ${channel}`);
    }

    return {
      enabled: enabledMatch[1].toLowerCase() === 'true',
      privilegeLevel: privMatch[1].toUpperCase(),
    };
  }

  private async enableChannelSol(device: IPMIDevice, channel: number): Promise<void> {
    const result = await this.handlers.solSetEnabled(device, true, channel, {
      timeout: this.timeout,
    });
    if (!result.ok) {
      throw new SolPrerequisiteError(`Failed to enable SOL on channel ${channel}: ${resultError(result)}`);
    }
    await this.logger.info(`Enabled SOL on channel ${channel}`, { jobId: this.jobId });
  }

  private async readUserPayloadStatus(device: IPMIDevice, channel: number, userId: number): Promise<boolean | null> {
    const result = await this.handlers.solPayloadStatus(device, channel, userId, {
      timeout: this.timeout,
    });

    if (!result.ok) {
      const errLower = (result.stderr || result.stdout).toLowerCase();
      if (errLower.includes('invalid command') || errLower.includes('not supported') || errLower.includes('unknown')) {
        await this.logger.debug(`sol payload status not supported on this firmware: ${resultError(result)}`, {
          jobId: this.jobId,
        });
        return null;
      }
      throw new SolPrerequisiteError(
        `Failed to read SOL payload status for user ${userId} on channel ${channel}: ${resultError(result)}`,
      );
    }

    await this.logger.debug(`sol payload status output: ${result.stdout}`, { jobId: this.jobId });

    const match = /^User \d+ on channel \d+ is (enabled|disabled)\s*$/im.exec(result.stdout);
    if (match !== null && match[1] !== undefined) {
      return match[1].toLowerCase() === 'enabled';
    }

    await this.logger.warning(`Could not parse sol payload status output; treating as unknown: ${result.stdout}`, {
      jobId: this.jobId,
    });
    return null;
  }

  private async enableUserPayload(device: IPMIDevice, channel: number, userId: number): Promise<void> {
    const result = await this.handlers.solPayloadEnable(device, channel, userId, {
      timeout: this.timeout,
    });
    if (!result.ok) {
      throw new SolPrerequisiteError(
        `Failed to enable SOL payload for user ${userId} on channel ${channel}: ${resultError(result)}`,
      );
    }
    await this.logger.info(`Enabled SOL payload for user ${userId} on channel ${channel}`, {
      jobId: this.jobId,
    });
  }
}
