import { networkInterfaces } from 'node:os';

import { BadRequestException, Body, Controller, Delete, HttpCode, Param, Put } from '@nestjs/common';
import {
  targetDeviceSchema,
  targetsSnapshotEnvelopeSchema,
  type TargetDevice,
  validateTelegrafAddendum,
  zoneTelegrafConfigSchema,
} from '@repo/monitoring-common';
import { echoForLog, isRecord } from '@repo/utils';
import type { ZodIssue } from 'zod';

import { logInfo, logWarning } from '../../logger';

import { TargetRegistry } from './target-registry';
import { TelegrafConfigCheck } from './telegraf-config-check';

const APP_CLASS_NAME = 'targets-controller';

@Controller()
export class TargetsController {
  constructor(
    private readonly registry: TargetRegistry,
    private readonly configCheck: TelegrafConfigCheck,
  ) {}

  @Put('api/targets')
  @HttpCode(204)
  async snapshot(@Body() body: unknown): Promise<void> {
    const envelope = targetsSnapshotEnvelopeSchema.safeParse(body);
    if (!envelope.success) throw invalid(envelope.error.issues);
    const { devices: pushed, zone_config } = envelope.data;
    const devices: TargetDevice[] = [];
    for (const [index, candidate] of pushed.entries()) {
      const parsed = targetDeviceSchema.safeParse(candidate);
      if (parsed.success) devices.push(parsed.data);
      else {
        const id = isRecord(candidate) && typeof candidate.device_id === 'string' ? candidate.device_id : null;
        logWarning(
          `dropping invalid target ${id === null ? '(no device id)' : echoForLog(id)} at index ${index}: ${parsed.error.issues.map((i) => i.path.map((segment) => echoForLog(String(segment))).join('.')).join(', ')}`,
          { appClassName: APP_CLASS_NAME },
        );
      }
    }
    if (zone_config !== undefined) await this.applyZoneConfig(zone_config);
    this.registry.replaceAll(devices);
    logInfo(`targets snapshot: ${devices.length} of ${pushed.length} devices`, { appClassName: APP_CLASS_NAME });
  }

  @Put('api/targets/:deviceId')
  @HttpCode(204)
  upsert(@Param('deviceId') deviceId: string, @Body() body: unknown): void {
    if (!isRecord(body)) throw new BadRequestException({ error: 'target body must be an object' });
    const parsed = targetDeviceSchema.safeParse({ ...body, device_id: deviceId });
    if (!parsed.success) throw invalid(parsed.error.issues);
    this.registry.upsert(parsed.data);
  }

  @Delete('api/targets/:deviceId')
  @HttpCode(204)
  remove(@Param('deviceId') deviceId: string): void {
    this.registry.remove(deviceId);
  }

  // re-validated here, with this host's addresses the hub can't know, then loaded by telegraf itself; a
  // rejected addendum is dropped and the generated config keeps rendering.
  private async applyZoneConfig(raw: unknown): Promise<void> {
    const parsed = zoneTelegrafConfigSchema.safeParse(raw);
    if (!parsed.success) {
      logWarning(`ignoring malformed zone config: ${parsed.error.message}`, { appClassName: APP_CLASS_NAME });
      return;
    }
    const config = parsed.data;
    const result =
      config.addendum === null ? null : validateTelegrafAddendum(config.addendum, { localAddresses: localAddresses() });
    const validated = result !== null && 'toml' in result ? result.toml : null;
    // the validator checks structure and safety; only telegraf knows its plugins' option names and types
    const refusal = validated === null ? null : await this.configCheck.check(validated);
    const addendum = refusal === null ? validated : null;
    if (!this.registry.setZoneConfig({ config, addendum })) return;

    if (refusal !== null) {
      logWarning(`zone addendum refused by telegraf, rendering without it: ${refusal}`, {
        appClassName: APP_CLASS_NAME,
      });
    }

    if (result !== null && 'errors' in result) {
      logWarning(`zone addendum rejected, rendering without it: ${result.errors.join('; ')}`, {
        appClassName: APP_CLASS_NAME,
      });
    }
    logInfo(
      `zone config applied: intervals=${JSON.stringify(config.intervalsSeconds)} paused=${config.pausedDeviceIds.length} addendum=${addendum !== null}`,
      { appClassName: APP_CLASS_NAME },
    );
  }
}

function invalid(issues: readonly ZodIssue[]): BadRequestException {
  return new BadRequestException({
    error: issues.map((i) => `${i.path.join('.') || '(body)'}: ${i.message}`).join('; '),
  });
}

function localAddresses(): Set<string> {
  const out = new Set<string>();
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) out.add(entry.address.split('%')[0]?.toLowerCase() ?? entry.address);
  }
  return out;
}
