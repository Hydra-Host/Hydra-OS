import { isDigitString, isRecord } from '@repo/utils';

import {
  type BiosStageOutcome,
  type BiosWriteFailure,
  type BiosWriteOutcome,
  type BiosWriteTarget,
  type BiosWriteValue,
  legacyBiosResult,
  refusedWrite,
} from '../../bios/write-outcome.js';
import { attributeRegistryEntrySchema } from '../../schemas/attribute-registry.js';
import { bmcMessages } from '../../transport/message.js';
import type { TransportFailureCause } from '../../transport/transport-error.js';
import {
  asRecord,
  biosValuesEqual,
  headerValue,
  isEmptyRecord,
  JsonRecord,
  logger,
  PropertyAccessError,
  RecordTypeError,
  sleep,
} from './base.js';
import { RedfishDiscoveryHandler } from './discovery.js';
import { vendorProfileFor } from './registry.js';

const APP_CLASS = 'adapters-redfish';

export type BiosParamValue = BiosWriteValue;

const READ_ONLY_DEPENDENT_MESSAGE =
  'Unable to modify the attribute because the attribute is read-only and depends on other attributes.';

const RETRY_RESOLUTIONS: ReadonlySet<string> = new Set([
  'Wait for the indicated retry duration and retry the operation.',
  'Wait for the data to be available and retry the operation. If the issue persists, contact your service provider.',
  'Wait for the current import or export operation to complete and retry the operation. If the issue persists, contact your service provider.',
  'Resubmit the request.  If the problem persists, consider resetting the service.',
]);

const TRUE_STRINGS = ['t', 'true', '1', 'y', 'yes', 'on'];
const FALSE_STRINGS = ['f', 'false', '0', 'n', 'no', 'off'];

interface BiosPatchFacts {
  readonly status: number | null;
  readonly transportFailure: TransportFailureCause | null;
  readonly messageIds: readonly string[];
}

export class RedfishBiosHandler extends RedfishDiscoveryHandler {
  async setBiosParam(key: string, value: BiosParamValue, parentKey: string | null = null): Promise<boolean | null> {
    return legacyBiosResult(await this.writeBiosParam(key, value, parentKey));
  }

  /** @internal Public so brand profiles (vendor/<brand>/) and the stage writer can read one key's outcome. */
  async writeBiosParam(key: string, value: BiosParamValue, parentKey: string | null = null): Promise<BiosWriteOutcome> {
    let newValue: BiosParamValue | null = null;
    let resolvedKey = key;
    const target = (): BiosWriteTarget => ({ key, resolvedKey, parentKey });

    if (!this.device.biosPatchEndpoint) {
      logger.error("can't apply new parameters, failed to determine the BIOS endpoint", {
        jobId: this.jobId,
        appClassName: APP_CLASS,
      });
      return refusedWrite(target(), 'notWritable', false);
    }

    let biosAttr: JsonRecord = {};
    const hasRegistry = !isEmptyRecord(this.device.registry);
    if (hasRegistry) {
      const exact = this.device.registry[key];
      if (exact !== undefined) {
        biosAttr = exact;
      } else {
        const similarKeys = Object.keys(this.device.registry).filter((registryKey) => registryKey.startsWith(key));
        const similarKey = similarKeys[0];
        if (similarKeys.length === 1 && similarKey !== undefined) {
          logger.warning(`bios parameter "${key}" not found in the registry, but found a similar key: ${similarKey}`, {
            jobId: this.jobId,
            appClassName: APP_CLASS,
          });
          resolvedKey = similarKey;
          biosAttr = this.device.registry[similarKey] ?? {};
        } else {
          logger.error(`bios parameter "${key}" not found in the registry`, {
            jobId: this.jobId,
            appClassName: APP_CLASS,
          });
          return { ...target(), status: similarKeys.length === 0 ? 'absent' : 'ambiguous', patchIssued: false };
        }
      }

      if (biosAttr['ReadOnly'] || ('Immutable' in biosAttr && biosAttr['Immutable'])) {
        logger.info(`bios parameter "${key}" is read-only`, { jobId: this.jobId, appClassName: APP_CLASS });
        return refusedWrite(target(), 'readOnly', false);
      }

      const bounds = attributeRegistryEntrySchema.parse(biosAttr);
      const attrType = biosAttr['Type'];
      if (attrType === 'Boolean') {
        if (typeof value === 'string') {
          if (TRUE_STRINGS.includes(value.toLowerCase())) {
            newValue = true;
          } else if (FALSE_STRINGS.includes(value.toLowerCase())) {
            newValue = false;
          }
        } else if (typeof value === 'boolean') {
          newValue = value;
        } else if (value === 1 || value === 0) {
          newValue = value === 1;
        }
        if (newValue === null) {
          logger.error(`${String(value)} is not a valid boolean for "${key}"`, {
            jobId: this.jobId,
            appClassName: APP_CLASS,
          });
          return refusedWrite(target(), 'valueRejected', false);
        }
      } else if (attrType === 'Integer') {
        if (typeof value === 'number' || typeof value === 'boolean') {
          newValue = value;
        } else if (typeof value === 'string' && isDigitString(value)) {
          newValue = Number.parseInt(value, 10);
        }
        if (newValue === null) {
          logger.error(`${value} is not a valid integer`, { jobId: this.jobId, appClassName: APP_CLASS });
          return refusedWrite(target(), 'valueRejected', false);
        }
        if (typeof newValue === 'number' || typeof newValue === 'boolean') {
          const numericValue = typeof newValue === 'boolean' ? (newValue ? 1 : 0) : newValue;
          if (!Number.isInteger(numericValue)) {
            logger.error(`${value} is not a valid integer`, { jobId: this.jobId, appClassName: APP_CLASS });
            return refusedWrite(target(), 'valueRejected', false);
          }
          const lowerBound = bounds.LowerBound;
          if (lowerBound !== null && numericValue < lowerBound) {
            logger.error(`${value} is less than the minimum value of ${lowerBound}`, {
              jobId: this.jobId,
              appClassName: APP_CLASS,
            });
            return refusedWrite(target(), 'valueRejected', false);
          }
          const upperBound = bounds.UpperBound;
          if (upperBound !== null && numericValue > upperBound) {
            logger.error(`${value} is greater than the maximum value of ${upperBound}`, {
              jobId: this.jobId,
              appClassName: APP_CLASS,
            });
            return refusedWrite(target(), 'valueRejected', false);
          }
          const scalarIncrement = bounds.ScalarIncrement;
          if (scalarIncrement !== null && scalarIncrement !== 0 && numericValue % scalarIncrement !== 0) {
            logger.error(`${value} is not a multiple of ${scalarIncrement}`, {
              jobId: this.jobId,
              appClassName: APP_CLASS,
            });
            return refusedWrite(target(), 'valueRejected', false);
          }
        }
      } else if (attrType === 'Enumeration') {
        const values = biosAttr['Value'];
        if (!Array.isArray(values)) {
          throw new RecordTypeError(`'${values === null ? 'null' : typeof values}' is not iterable`);
        }
        const permittedValues = vendorProfileFor(this.device).normalizeEnumValues(
          values.map((item) => (isRecord(item) ? item['ValueName'] : undefined)),
          values,
        );
        if (
          !permittedValues.some(
            (permitted) =>
              permitted === value ||
              (typeof permitted === 'boolean' && typeof value === 'number' && (permitted ? 1 : 0) === value) ||
              (typeof value === 'boolean' && typeof permitted === 'number' && (value ? 1 : 0) === permitted),
          )
        ) {
          logger.error(
            `${value} is not a valid value for ${key}, valid values are: ${permittedValues.map((item) => String(item)).join(', ')}`,
            {
              jobId: this.jobId,
              appClassName: APP_CLASS,
            },
          );
          return refusedWrite(target(), 'valueRejected', false);
        }
        newValue = value;
      } else if (attrType === 'String') {
        const valueExpression = biosAttr['ValueExpression'];
        if (valueExpression !== null && valueExpression !== undefined) {
          if (typeof valueExpression !== 'string') {
            throw new PropertyAccessError(`cannot read property 'match' of ${typeof valueExpression}`);
          }
          if (!new RegExp(`^(?:${valueExpression})`).test(String(value))) {
            logger.error(`${value} does not match the value expression for "${key}" (${valueExpression})`, {
              jobId: this.jobId,
              appClassName: APP_CLASS,
            });
            return refusedWrite(target(), 'valueRejected', false);
          }
        }

        const length = String(value).length;
        const maxLength = bounds.MaxLength;
        if (maxLength !== null && length > maxLength) {
          logger.error(`${value} is too long for "${key}", maximum length is ${maxLength}`, {
            jobId: this.jobId,
            appClassName: APP_CLASS,
          });
          return refusedWrite(target(), 'valueRejected', false);
        }
        const minLength = bounds.MinLength;
        if (minLength !== null && length < minLength) {
          logger.error(`${value} is too short for "${key}", minimum length is ${minLength}`, {
            jobId: this.jobId,
            appClassName: APP_CLASS,
          });
          return refusedWrite(target(), 'valueRejected', false);
        }

        newValue = value;
      } else {
        logger.error(`unable to match the new value for "${key}" to a valid type: ${String(attrType)}`, {
          jobId: this.jobId,
          appClassName: APP_CLASS,
        });
        return refusedWrite(target(), 'notWritable', false);
      }
    } else {
      newValue = value;
    }

    const keyPath = parentKey ? `${parentKey}&&&${resolvedKey}` : resolvedKey;
    const currentValue = this.extractNestedValue(this.device.biosParams, keyPath, '&&&');

    // some BMCs echo the live attribute map as pending, so only an equal pending value counts as scheduled
    const pendingValue = this.extractNestedValue(this.device.biosPendingParams, keyPath, '&&&');
    if (pendingValue !== null && biosValuesEqual(pendingValue, newValue)) {
      logger.warning(`bios parameter "${key}" is already scheduled to be set to "${value}" at the next reboot`, {
        jobId: this.jobId,
        appClassName: APP_CLASS,
      });
      return {
        ...target(),
        status: 'alreadyPending',
        patchIssued: false,
        current: currentValue,
        pending: pendingValue,
      };
    }
    if (biosValuesEqual(currentValue, newValue)) {
      logger.info(`bios parameter "${key}" is already set to "${value}"`, {
        jobId: this.jobId,
        appClassName: APP_CLASS,
      });
      return { ...target(), status: 'alreadySet', patchIssued: false, current: currentValue };
    }

    const payload: JsonRecord = parentKey
      ? { Attributes: { [parentKey]: { [resolvedKey]: newValue } } }
      : { Attributes: { [resolvedKey]: newValue } };

    const patchHeaders: Record<string, string> = {};
    if (vendorProfileFor(this.device).requiresEtag) {
      await this.fetch('GET', this.device.biosGetEndpoint, {});
      const etag = headerValue(this.lastResponseHeaders(), 'ETag');
      if (etag) {
        patchHeaders['If-Match'] = etag;
      }
    }

    let patch = await this.patchBios(payload, patchHeaders);
    let messages = this.lastResponseMessages();
    let resolutions = this.lastResponseResolutions();

    if (messages.includes(READ_ONLY_DEPENDENT_MESSAGE)) {
      logger.warning(`bios parameter ${key} could not be modified: ${JSON.stringify(messages)}`, {
        jobId: this.jobId,
        appClassName: APP_CLASS,
      });
      return refusedWrite(target(), 'dependent', true, patch.messageIds);
    }

    let retryAttempt = 0;
    while (
      retryAttempt < this.device.biosRetryAttempts &&
      resolutions.some((resolution) => typeof resolution === 'string' && RETRY_RESOLUTIONS.has(resolution))
    ) {
      retryAttempt += 1;
      // Upstream bug-for-bug: the dynamic-pause-duration extract always raised, so 15 is the effective value.
      const pauseDuration = 15;
      logger.info(`bios is not ready to accept the setting, retrying ${key} after ${pauseDuration} seconds`, {
        jobId: this.jobId,
        appClassName: APP_CLASS,
      });
      await sleep(pauseDuration * 1000);
      patch = await this.patchBios(payload, patchHeaders);
      resolutions = this.lastResponseResolutions();
    }

    messages = this.lastResponseMessages();

    if (messages.length === 0) {
      const failure = await this.confirmMessagelessPatch(key, keyPath, newValue, patch);
      if (failure !== null) {
        return { ...target(), status: 'failed', patchIssued: true, failure, messageIds: patch.messageIds };
      }
    } else {
      const firstMessage = messages[0];
      if (typeof firstMessage !== 'string') {
        throw new PropertyAccessError(`cannot read property 'toLowerCase' of ${typeof firstMessage}`);
      }
      const message = firstMessage.toLowerCase();
      if (!message.includes('successfully completed') && !message.includes('completed successfully')) {
        logger.error(`failed to set bios parameter ${key} to "${newValue}": ${message}`, {
          jobId: this.jobId,
          appClassName: APP_CLASS,
        });
        return {
          ...target(),
          status: 'failed',
          patchIssued: true,
          failure: { kind: 'bmcMessage', message: firstMessage },
          messageIds: patch.messageIds,
        };
      }
    }

    logger.warning(`bios parameter ${key} has been set to "${newValue}"`, {
      jobId: this.jobId,
      appClassName: APP_CLASS,
    });
    let settle: 'pendingReset' | 'live' = 'pendingReset';
    if (hasRegistry) {
      if (biosAttr['ResetRequired']) {
        logger.info(`bios parameter ${key} is set to "${newValue}" but requires a reset to take effect`, {
          jobId: this.jobId,
          appClassName: APP_CLASS,
        });
        this.device.rebootNeeded = true;

        if (parentKey) {
          if (!(parentKey in this.device.biosPendingParams)) {
            this.device.biosPendingParams[parentKey] = {};
          }
          asRecord(this.device.biosPendingParams[parentKey])[resolvedKey] = newValue;
        } else {
          this.device.biosPendingParams[resolvedKey] = newValue;
        }
      } else {
        settle = 'live';
        if (parentKey) {
          if (!(parentKey in this.device.biosParams)) {
            this.device.biosParams[parentKey] = {};
          }
          asRecord(this.device.biosParams[parentKey])[resolvedKey] = newValue;
        } else {
          this.device.biosParams[resolvedKey] = newValue;
        }
      }
    } else {
      logger.warning('no registry available, requesting a reboot to apply the setting', {
        jobId: this.jobId,
        appClassName: APP_CLASS,
      });
      this.device.rebootNeeded = true;
    }

    return {
      ...target(),
      status: 'written',
      patchIssued: true,
      before: currentValue,
      written: newValue,
      settle,
      messageIds: patch.messageIds,
    };
  }

  // the entry fetch() pushes for this PATCH carries its status and transport cause, also under test stubs of fetch()
  private async patchBios(payload: JsonRecord, headers: Record<string, string>): Promise<BiosPatchFacts> {
    const entryIndex = this.device.callStack.length;
    const record = await this.fetch('PATCH', this.device.biosPatchEndpoint, payload, headers);
    const entry = this.device.callStack[entryIndex];
    return {
      status: entry?.status ?? null,
      transportFailure: entry?.transportFailure ?? null,
      messageIds: bmcMessages(record).map((message) => message.MessageId),
    };
  }

  // some BMCs answer a successful PATCH with a bare 2xx, so the pending object is the only evidence of the write
  private async confirmMessagelessPatch(
    key: string,
    keyPath: string,
    desired: BiosParamValue | null,
    patch: BiosPatchFacts,
  ): Promise<BiosWriteFailure | null> {
    const patchStatus = patch.status;
    if (patchStatus === null || patchStatus < 200 || patchStatus >= 300) {
      logger.error(`failed to set bios parameter ${key}: HTTP ${patchStatus ?? 'unknown'} with no message body`, {
        jobId: this.jobId,
        appClassName: APP_CLASS,
      });
      return patchStatus === null
        ? { kind: 'unreachable', cause: patch.transportFailure }
        : { kind: 'httpStatus', status: patchStatus };
    }

    const readback = await this.fetch('GET', this.device.biosPatchEndpoint, {});
    const readbackValue = this.extractNestedValue(readback['Attributes'], keyPath, '&&&');
    if (readbackValue === null || !biosValuesEqual(readbackValue, desired)) {
      logger.error(
        `failed to set bios parameter ${key} to "${desired}": pending object reads back ${JSON.stringify(readbackValue)}`,
        { jobId: this.jobId, appClassName: APP_CLASS },
      );
      return { kind: 'readbackMismatch', readback: readbackValue };
    }

    logger.info(`bios parameter ${key} write confirmed by reading back the pending object`, {
      jobId: this.jobId,
      appClassName: APP_CLASS,
    });
    return null;
  }

  /** @internal Public so brand TEE profiles (vendor/<brand>/) can read one outcome per key of a stage. */
  async writeBiosStage(settings: Readonly<Record<string, number | string>>): Promise<BiosStageOutcome> {
    const outcomes: BiosWriteOutcome[] = [];
    for (const [key, value] of Object.entries(settings)) {
      const outcome = await this.writeBiosParam(key, value);
      outcomes.push(outcome);
      if (legacyBiosResult(outcome) === null) {
        logger.error(`failed to set ${key}`, { jobId: this.jobId, appClassName: APP_CLASS });
        return { ok: false, outcomes };
      }
    }
    return { ok: true, outcomes };
  }

  /** @internal Public so brand TEE profiles (vendor/<brand>/) can drive multi-attr apply. */
  async applySequentialBiosSettings(settings: Record<string, number | string>): Promise<boolean> {
    return (await this.writeBiosStage(settings)).ok;
  }
}
