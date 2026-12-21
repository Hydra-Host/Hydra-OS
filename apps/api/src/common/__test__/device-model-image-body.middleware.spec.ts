// Proves plugin device-model image uploads accept >1 MB JSON payloads while other routes keep the 1 MB limit.
import pluginsConfig from '@hydrahost/plugins-config';
import { isRecord } from '@repo/utils';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { mergedContract } from '../../plugin-host/merged-contract';
import { deviceModelImageBodyParser } from '../device-model-image-body.middleware';

const TWO_MIB_BODY = JSON.stringify({ data: 'x'.repeat(2 * 1024 * 1024) });
const OVER_LIMIT_BODY = JSON.stringify({ contentBase64: 'A'.repeat(16 * 1024 * 1024) });

const hydraInfraEnabled = pluginsConfig.some((entry) => entry.enabled && entry.plugin.id === 'hydra-infra');

function servedDeviceModelImageUploadPath(): string {
  for (const route of Object.values(mergedContract)) {
    if (!isRecord(route) || route.method !== 'POST' || typeof route.path !== 'string') continue;
    if (!route.path.endsWith('/device-models/:id/image')) continue;
    return route.path.replace(':id', 'model-1');
  }
  throw new Error('Served contract has no device-model image upload route');
}

describe('deviceModelImageBodyParser', () => {
  let server: ReturnType<express.Express['listen']>;
  let baseUrl: string;

  beforeAll(async () => {
    const app = express();
    app.use(deviceModelImageBodyParser);
    app.use(express.json({ limit: '1mb' }));
    app.post(/.*/, (req, res) => {
      res.status(200).json({
        size: typeof req.body?.data === 'string' ? req.body.data.length : 0,
      });
    });
    server = await new Promise((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP server address');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  it('parses a >1 MB JSON body on a plugin device-model image upload path', async () => {
    const payload = JSON.stringify({ data: 'a'.repeat(1_500_000) });

    const response = await fetch(`${baseUrl}/api/v1/plugins/test-plugin/device-models/model-1/image`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ size: 1_500_000 });
  });

  it('keeps the 1 MB cap on unrelated paths', async () => {
    const payload = JSON.stringify({ data: 'a'.repeat(1_500_000) });

    const response = await fetch(`${baseUrl}/api/v1/plugins/test-plugin/device-models/model-1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    });

    expect(response.status).toBe(413);
  });

  it.skipIf(!hydraInfraEnabled)('raises the limit for the upload route the served contract declares', async () => {
    const uploadPath = servedDeviceModelImageUploadPath();
    const payload = JSON.stringify({ data: 'a'.repeat(1_500_000) });

    const allowed = await fetch(`${baseUrl}${uploadPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    });
    const capped = await fetch(`${baseUrl}${uploadPath.replace(/\/image$/, '')}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    });

    expect(allowed.status).toBe(200);
    expect(capped.status).toBe(413);
  });

  it('answers a body over 16 MiB on the upload path with 413', async () => {
    const response = await fetch(`${baseUrl}/api/v1/plugins/test-plugin/device-models/model-1/image`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: OVER_LIMIT_BODY,
    });

    expect(response.status).toBe(413);
  });

  it.each(['PUT', 'PATCH', 'DELETE'])('keeps the 1 MB cap on %s of the upload path', async (method) => {
    const response = await fetch(`${baseUrl}/api/v1/plugins/test-plugin/device-models/model-1/image`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: TWO_MIB_BODY,
    });

    expect(response.status).toBe(413);
  });

  it('keeps the 1 MB cap on the binary image sub-path', async () => {
    const response = await fetch(`${baseUrl}/api/v1/plugins/test-plugin/device-models/model-1/image/front`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: TWO_MIB_BODY,
    });

    expect(response.status).toBe(413);
  });

  it.each(['/', '?x=1'])('gives the upload path 16 MB with %s after it', async (suffix) => {
    const payload = JSON.stringify({ data: 'a'.repeat(1_500_000) });
    const response = await fetch(
      `${baseUrl}/api/v1/plugins/test-plugin/device-models/model-1/image${suffix}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
      },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ size: 1_500_000 });
  });
});
