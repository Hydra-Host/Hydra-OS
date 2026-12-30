import { Inject, Injectable, Optional } from '@nestjs/common';

import { getErrorMessage } from '../common/error-utils';
import {
  DEFAULT_TIMEOUT_S,
  FORWARDING_LOGGER,
  getAtom,
  readAtom,
  type AtomCache,
  type AtomFetcherLogger,
  type EnqueueRenderRequest,
} from '../device-record/atom/atom-fetcher';
import { deviceSecret } from '../wire';
import { getActiveZoneCryptoSnapshot } from './zone-crypto.service';

import { zoneSnmpDefaultKey, type DeviceSnmpCredentials, type SnmpV3Credentials } from '@repo/monitoring-common';

import {
  forwardedSecretSchema,
  openBmcSecret,
  openSnmpV2cSecret,
  openSnmpV3Secret,
  type ForwardedSecret,
  type OpenedBmcSecret,
} from './device-secret-open';

export { DEFAULT_TIMEOUT_S };

export const DEVICE_SECRET_ATOM_CACHE = Symbol('DeviceSecretAtomCache');
export const DEVICE_SECRET_ATOM_RENDER_ENQUEUER = Symbol('DeviceSecretAtomRenderEnqueuer');
export const DEVICE_SECRET_ATOM_ZCTRL_ID = Symbol('DeviceSecretAtomZctrlId');
export const DEVICE_SECRET_ATOM_LOGGER = Symbol('DeviceSecretAtomLogger');

export interface GetBmcSecretOptions {
  jobId?: string;
  timeoutS?: number;
  onUnanswered?: 'null' | 'throw';
}

@Injectable()
export class DeviceSecretAtomFetcher {
  constructor(
    @Inject(DEVICE_SECRET_ATOM_CACHE) private readonly cache: AtomCache,
    @Inject(DEVICE_SECRET_ATOM_RENDER_ENQUEUER)
    private readonly enqueueRenderRequest: EnqueueRenderRequest,
    @Inject(DEVICE_SECRET_ATOM_ZCTRL_ID) private readonly zctrlId: string,
    @Optional() @Inject(DEVICE_SECRET_ATOM_LOGGER) private readonly logger?: AtomFetcherLogger,
  ) {}

  async getBmcSecret(
    deviceId: string,
    purpose: string,
    kind: string,
    options: GetBmcSecretOptions = {},
  ): Promise<OpenedBmcSecret | null> {
    return this.getOpened(deviceId, purpose, kind, openBmcSecret, options);
  }

  async getSnmpV3Secret(deviceId: string, options: GetBmcSecretOptions = {}): Promise<SnmpV3Credentials | null> {
    return this.getOpened(deviceId, 'SNMP', 'SNMP_V3', openSnmpV3Secret, options);
  }

  async getSnmpV2cCommunity(deviceId: string, options: GetBmcSecretOptions = {}): Promise<string | null> {
    return this.getOpened(deviceId, 'SNMP', 'SNMP_V2C', openSnmpV2cSecret, options);
  }

  /** The zone-wide default for one SNMP purpose, for every device without its own SNMP secret. The hub publishes and
   * reconciles this atom: a miss means no default, nothing is requested, an unreadable atom is left for the hub. */
  async getZoneSnmpDefault(purpose: string, options: GetBmcSecretOptions = {}): Promise<DeviceSnmpCredentials | null> {
    const { jobId = '' } = options;
    const logger = this.logger ?? FORWARDING_LOGGER;
    const blob = await readAtom(this.cache, zoneSnmpDefaultKey(purpose), forwardedSecretSchema, { jobId, logger });
    if (blob === null) return null;
    try {
      return blob.kind === 'SNMP_V3'
        ? { version: '3', v3: openSnmpV3Secret(blob) }
        : { version: '2c', community: openSnmpV2cSecret(blob) };
    } catch (error) {
      logger.warn(`zone SNMP default ${purpose} present but unreadable: ${getErrorMessage(error)}`, jobId);
      return null;
    }
  }

  private async getOpened<T>(
    deviceId: string,
    purpose: string,
    kind: string,
    open: (blob: ForwardedSecret) => T,
    options: GetBmcSecretOptions,
  ): Promise<T | null> {
    const { jobId = '', timeoutS = DEFAULT_TIMEOUT_S, onUnanswered } = options;
    const logger = this.logger ?? FORWARDING_LOGGER;
    const atomKey = deviceSecret(deviceId, purpose, kind);
    const blob = await getAtom({
      cache: this.cache,
      enqueueRenderRequest: this.enqueueRenderRequest,
      zctrlId: this.zctrlId,
      domain: 'device_secret',
      entityId: deviceId,
      atomKey,
      valueSchema: forwardedSecretSchema,
      params: { purpose, kind },
      timeoutS,
      onUnanswered,
      jobId,
      logger,
    });
    if (blob === null) return null;
    try {
      return open(blob);
    } catch (error) {
      // Degrade to null so one bad device never aborts a batch sweep; crypto-not-loaded means the SAME blob opens later (keep cached), otherwise it's stale/tampered (delete so the next lookup re-renders a fresh seal).
      const cryptoLoaded = getActiveZoneCryptoSnapshot() !== null;
      logger.warn(
        `device-secret atom for ${deviceId} (${purpose}/${kind}) present but unreadable` +
          `${cryptoLoaded ? ' — deleting to force re-render' : ' (zone crypto not loaded; keeping cached)'}: ` +
          getErrorMessage(error),
        jobId,
      );
      if (cryptoLoaded) {
        try {
          await this.cache.delete(atomKey, jobId);
        } catch (deleteError) {
          logger.warn(
            `device-secret atom for ${deviceId} (${purpose}/${kind}) re-render delete failed: ${getErrorMessage(deleteError)}`,
            jobId,
          );
        }
      }
      return null;
    }
  }
}
