import type { Server } from 'node:http';

import { PLUGIN_CONTRACTS, PLUGIN_PRISMA_CLIENT, PLUGIN_REQUEST_CONTEXT } from '@hydrahost/plugin-sdk';
import { createManagedTestRequestContext } from '@hydrahost/plugin-sdk/nest';
import { HttpException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import express, { type NextFunction, type Request, type Response } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { DeviceMonitoringProxyController } from '../device-monitoring-proxy.controller';
import { DEVICE_MONITORING_ADAPTER, DeviceMonitoringService } from '../device-monitoring.service';

const SERIES_PATH = '/api/v1/device-monitoring/prometheus/api/v1/series';
const OWN_DEVICE_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_DEVICE_ID = '22222222-2222-4222-8222-222222222222';
const OWN_SELECTOR = `up{hostname="${OWN_DEVICE_ID}"}`;
const OTHER_SELECTOR = `up{hostname="${OTHER_DEVICE_ID}"}`;
const DENIED_MESSAGE = `You do not have access to device "${OTHER_DEVICE_ID}".`;

function matchParams(selectors: string[]): string {
  const params = new URLSearchParams();
  for (const selector of selectors) params.append('match[]', selector);
  return params.toString();
}

// Same parser settings as the hub (main.ts, common/query-parser.ts): qs parses `match[]=` to the key `match`.
describe('DeviceMonitoringProxyController match[] selectors through the hub parsers', () => {
  const prisma = {
    device: { findUnique: vi.fn(), findMany: vi.fn() },
    $queryRaw: vi.fn(),
  };
  const adapter = {
    isConfigured: vi.fn(),
    proxyPrometheusQuery: vi.fn(),
    getAvailableMetricsForDevice: vi.fn(),
  };
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    const contracts = { all: () => [], get: () => undefined };
    const moduleRef = await Test.createTestingModule({
      providers: [
        DeviceMonitoringService,
        { provide: DEVICE_MONITORING_ADAPTER, useValue: adapter },
        { provide: PLUGIN_PRISMA_CLIENT, useValue: prisma },
        {
          provide: PLUGIN_REQUEST_CONTEXT,
          useValue: createManagedTestRequestContext({
            organizationId: 'org-caller-1',
            permissions: new Set(['device:read']),
          }),
        },
        { provide: PLUGIN_CONTRACTS, useValue: contracts },
      ],
    }).compile();
    const service = moduleRef.get(DeviceMonitoringService);
    const controller = new DeviceMonitoringProxyController(service);
    const app = express();
    app.set('query parser', 'extended');
    app.use(express.urlencoded({ extended: true }));
    app.all('/api/v1/device-monitoring/prometheus/{*path}', async (req, res) => {
      res.json(await controller.proxyPrometheusQuery(req, res));
    });
    app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (err instanceof HttpException) {
        res.status(err.getStatus()).json({ message: err.message });
        return;
      }
      res.status(500).json({ message: String(err) });
    });
    server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('server has no port');
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    prisma.device.findMany.mockReset().mockResolvedValue([{ id: OWN_DEVICE_ID }]);
    prisma.$queryRaw.mockReset().mockResolvedValue([]);
    adapter.proxyPrometheusQuery.mockReset().mockResolvedValue({ status: 'success', data: [] });
  });

  it.each([
    ['[own, other]', [OWN_SELECTOR, OTHER_SELECTOR]],
    ['[other, own]', [OTHER_SELECTOR, OWN_SELECTOR]],
  ])('rejects a GET with repeated match[] %s naming an inaccessible device', async (_order, selectors) => {
    const res = await fetch(`${baseUrl}${SERIES_PATH}?${matchParams(selectors)}`);

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ message: DENIED_MESSAGE });
    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
  });

  it('rejects a form-encoded POST with repeated match[] naming an inaccessible device', async () => {
    const res = await fetch(`${baseUrl}${SERIES_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: matchParams([OWN_SELECTOR, OTHER_SELECTOR]),
    });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ message: DENIED_MESSAGE });
    expect(adapter.proxyPrometheusQuery).not.toHaveBeenCalled();
  });

  it('drops a key with a leading space so it cannot carry a selector past the tenant filter', async () => {
    const res = await fetch(
      `${baseUrl}${SERIES_PATH}?%20match[]=${encodeURIComponent(OTHER_SELECTOR)}&match[]=${encodeURIComponent(OWN_SELECTOR)}`,
    );

    expect(res.status).toBe(200);
    expect(adapter.proxyPrometheusQuery).toHaveBeenCalledWith('/series', { 'match[]': [OWN_SELECTOR] });
  });

  it('forwards accessible repeated match[] selectors upstream under the match[] key', async () => {
    const res = await fetch(`${baseUrl}${SERIES_PATH}?${matchParams([OWN_SELECTOR, OWN_SELECTOR])}&start=1&end=2`);

    expect(res.status).toBe(200);
    expect(adapter.proxyPrometheusQuery).toHaveBeenCalledWith('/series', {
      'match[]': [OWN_SELECTOR, OWN_SELECTOR],
      start: '1',
      end: '2',
    });
  });
});
