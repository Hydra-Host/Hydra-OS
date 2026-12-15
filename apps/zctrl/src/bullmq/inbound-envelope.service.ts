import { Injectable } from '@nestjs/common';
import { isRecord } from '@repo/utils';
import { getErrorMessage } from '../common/error-utils';

import { SealKeyUnknownError, SealOpenError } from '../zone-crypto/auth-dh.types';
import { SealedEnvelopeService } from '../zone-crypto/sealed-envelope.service';
import { REASON_KEY_UNKNOWN, REASON_TAMPER, type ExpectedRouting } from '../zone-crypto/sealed-envelope.types';
import { ZoneCryptoService, isZoneCryptoBlocked } from '../zone-crypto/zone-crypto.service';

import {
  JOB_NAME,
  JobNotAllowedOnQueueError,
  PlaintextAfterActivationError,
  ZoneCryptoNotLoadedError,
} from './bullmq.types';
import type { InboundEnvelopeOpener, ProcessableJob } from './handlers.service';
import { openZctrlLocalJob } from './zctrl-local-sig';

export interface ZoneIdProvider {
  getZoneId(): string;
}

export interface InboundEnvelopeLogger {
  error(message: string): Promise<void>;
}

@Injectable()
export class InboundEnvelopeOpenerService implements InboundEnvelopeOpener {
  constructor(
    private readonly sealedEnvelope: SealedEnvelopeService,
    private readonly zoneCrypto: ZoneCryptoService,
    private readonly zoneIdProvider: ZoneIdProvider,
    private readonly logger: InboundEnvelopeLogger,
    private readonly intraZctrlQueueName: string,
  ) {}

  async open(job: ProcessableJob<unknown>): Promise<{ payload: unknown; createdAtMs: number; isZctrlLocal: boolean }> {
    const envelope = isRecord(job.data) && 'envelope_v' in job.data ? job.data : null;
    const isZctrlLocal = isRecord(job.data) && job.data.__bridge_local === true;

    // only collection.run is accepted on the collection queue, whatever the envelope type
    if (job.queue.name === this.intraZctrlQueueName && job.name !== JOB_NAME.COLLECTION_RUN) {
      await this.logger.error(
        `job rejected (reason=job_not_allowed_on_queue): name '${job.name}' is not accepted on queue '${job.queue.name}'`,
      );
      throw new JobNotAllowedOnQueueError(`job_not_allowed_on_queue: queue=${job.queue.name}, name=${job.name}`);
    }

    if (envelope !== null) {
      const expectedRouting: ExpectedRouting = {
        zoneId: this.zoneIdProvider.getZoneId(),
        queueName: job.queue.name,
      };
      let plaintext: Buffer;
      try {
        plaintext = this.sealedEnvelope.openHubToZctrl(envelope, expectedRouting);
      } catch (exc) {
        if (exc instanceof SealKeyUnknownError) {
          const reason = exc.reason || REASON_KEY_UNKNOWN;
          await this.logger.error(`zone_crypto envelope rejected (reason=${reason}): ${getErrorMessage(exc)}`);
          throw exc;
        }
        if (exc instanceof SealOpenError) {
          const reason = exc.reason || REASON_TAMPER;
          await this.logger.error(`zone_crypto envelope rejected (reason=${reason}): ${getErrorMessage(exc)}`);
          throw exc;
        }
        throw exc;
      }
      const aad = envelope.aad;
      const createdAtMs = isRecord(aad) ? aad.created_at : null;
      if (typeof createdAtMs !== 'number' || !Number.isInteger(createdAtMs)) {
        throw new TypeError('Opened envelope has an invalid AAD created_at');
      }

      try {
        const decoder = new TextDecoder('utf-8', { fatal: true });
        const decoded = decoder.decode(plaintext);
        return { payload: JSON.parse(decoded) as unknown, createdAtMs, isZctrlLocal: false };
      } catch (exc) {
        await this.logger.error(
          `zone_crypto envelope plaintext invalid (reason=malformed_payload): ${getErrorMessage(exc)}`,
        );
        throw exc;
      }
    }

    const zone = this.zoneCrypto.get();
    // The worker gate normally keeps jobs out until zone crypto loads; this keeps the opener fail-closed without it.
    if (isZoneCryptoBlocked(zone) && (isZctrlLocal || job.queue.name !== this.intraZctrlQueueName)) {
      await this.logger.error(
        'zone_crypto plaintext rejected (reason=zone_crypto_not_loaded): ' +
          `zone crypto is required but not loaded, so the payload on queue '${job.queue.name}' cannot be verified`,
      );
      throw new ZoneCryptoNotLoadedError(`zone_crypto_not_loaded: queue=${job.queue.name}, name=${job.name}`);
    }
    // the queue job carries the hub's add time; a local clock would make every redelivery look newer than the plan it settled
    let createdAtMs = typeof job.timestamp === 'number' ? job.timestamp : Date.now();
    if (isZctrlLocal && zone !== null && isRecord(job.data)) {
      try {
        const payload = openZctrlLocalJob(zone.zctrlLocalRoot, job.data, {
          job_id: job.id ?? '',
          job_name: job.name,
          queue_name: job.queue.name,
        });
        createdAtMs = Number(job.data.__bridge_local_ts) * 1_000;
        return { payload, createdAtMs, isZctrlLocal: true };
      } catch (error) {
        await this.logger.error(`zone-controller-local envelope rejected: ${getErrorMessage(error)}`);
        throw error;
      }
    }

    if (zone !== null && job.queue.name !== this.intraZctrlQueueName && !isZctrlLocal) {
      await this.logger.error(
        'zone_crypto plaintext rejected (reason=plaintext_after_activation): ' +
          `zone is activated but inbound payload on queue '${job.queue.name}' is plaintext`,
      );
      throw new PlaintextAfterActivationError(`plaintext_after_activation: queue=${job.queue.name}, name=${job.name}`);
    }

    // No dict coercion — non-dict payloads propagate so downstream access crashes rather than seeing `{}`.
    return { payload: job.data, createdAtMs, isZctrlLocal };
  }
}
