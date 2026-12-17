import { API_PREFIX } from '@hydrahost/plugin-sdk';
import { PublicRoute } from '@hydrahost/plugin-sdk/nest';
import { All, Controller, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

import { DeviceMonitoringService } from './device-monitoring.service';
import type { PrometheusQueryParams } from './device-monitoring.types';
import { MonitoringApiKeyGuard } from './monitoring-api-key.guard';

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

/** Catch-all Grafana proxy — ts-rest cannot express `{*path}` wildcard routing. */
@Controller(`${API_PREFIX.slice(1)}/device-monitoring`)
export class DeviceMonitoringProxyController {
  constructor(private readonly service: DeviceMonitoringService) {}

  // @PublicRoute() skips UnifiedIdentityGuard's uncached verifyApiKey (Better Auth 429s under Grafana load).
  @All(['prometheus', 'prometheus/{*path}'])
  @PublicRoute()
  @UseGuards(MonitoringApiKeyGuard)
  async proxyPrometheusQuery(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<unknown> {
    const finalParams = collectPrometheusParams(req);
    const body = await this.service.proxyPrometheusQuery(req.url, finalParams);
    res.set('Content-Type', 'application/json');
    return body;
  }
}

// Only these keys reach Thanos, so no other key can skip the tenant filter or the rental clamp.
const FORWARDED_PARAMS: ReadonlySet<string> = new Set([
  'query',
  'time',
  'timeout',
  'start',
  'end',
  'step',
  'match[]',
  'limit',
  'limit_per_metric',
  'metric',
  'stats',
]);

// The hub's extended parsers (qs) turn `match[]=` into the key `match`; Prometheus only reads `match[]`.
function paramKey(key: string): string {
  return key === 'match' ? 'match[]' : key;
}

function collectPrometheusParams(req: Request): PrometheusQueryParams {
  return Object.fromEntries(Object.entries(collectAllParams(req)).filter(([key]) => FORWARDED_PARAMS.has(key)));
}

function collectAllParams(req: Request): PrometheusQueryParams {
  const finalParams: PrometheusQueryParams = {};
  for (const [key, value] of Object.entries(req.query || {})) {
    if (typeof value === 'string' || isStringArray(value)) {
      finalParams[paramKey(key)] = value;
    }
  }

  if (req.method === 'POST' && req.body && typeof req.body === 'object') {
    for (const [key, value] of Object.entries(req.body)) {
      if (typeof value === 'string' || isStringArray(value)) {
        finalParams[paramKey(key)] = value;
      }
    }
  }

  if (Object.keys(finalParams).length === 0 && req.url?.includes('?')) {
    const queryString = req.url.split('?')[1] ?? '';
    for (const param of queryString.split('&')) {
      const eqIdx = param.indexOf('=');
      if (eqIdx === -1) continue;
      const key = decodeURIComponent(param.slice(0, eqIdx));
      const value = decodeURIComponent(param.slice(eqIdx + 1));
      const existing = finalParams[key];
      if (existing === undefined) {
        finalParams[key] = value;
      } else if (Array.isArray(existing)) {
        existing.push(value);
      } else {
        finalParams[key] = [existing, value];
      }
    }
  }

  return finalParams;
}
