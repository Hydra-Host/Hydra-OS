import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ContextLogger } from '../../../logger/logger.service';
import { PROMETHEUS_SERVICE_FACTORY, type PrometheusServiceFactory } from '../prometheus.factory';
import { MonitoringPrometheusModule } from '../prometheus.module';
import { PrometheusTargetsUnavailableError, type PrometheusTargetPolicy } from '../prometheus-target-policy';
import { createPrometheusMonitoringService, type PrometheusFetcher } from '../prometheus.service';
import { LoggerStubModule } from './logger-stub.module';

const METRICS_URL = '/api/monitoring/prometheus/metrics';
const OWN_ADDRESS = '10.0.0.5';
const EXPOSITION = '# HELP up x\nup{job="x"} 1\n';

describe('PrometheusController on the real Fastify adapter (e2e)', () => {
  let app: NestFastifyApplication;
  const get = vi.fn<PrometheusFetcher['get']>();
  const post = vi.fn<PrometheusFetcher['post']>();
  const compress = vi.fn((input: Uint8Array) => input);
  const zoneAddresses = new Set(['10.0.0.1', OWN_ADDRESS]);
  const targetPolicy: PrometheusTargetPolicy = {
    isAllowed: async (ip) => {
      if (ip === '10.0.0.99') throw new PrometheusTargetsUnavailableError();
      return zoneAddresses.has(ip);
    },
  };

  beforeAll(async () => {
    const factory: PrometheusServiceFactory = {
      create: (jobId) =>
        createPrometheusMonitoringService(
          jobId,
          new ContextLogger(),
          { get, post },
          { compress },
          async () => [{ address: '8.8.8.8', family: 4 }],
          targetPolicy,
          () => [OWN_ADDRESS],
        ),
    };
    const moduleRef = await Test.createTestingModule({ imports: [LoggerStubModule, MonitoringPrometheusModule] })
      .overrideProvider(PROMETHEUS_SERVICE_FACTORY)
      .useValue(factory)
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    get.mockReset();
    post.mockReset();
    compress.mockImplementation((input: Uint8Array) => input);
  });

  it('answers a target outside the zone with a 400 json error and makes no request', async () => {
    const res = await app.inject({
      method: 'POST',
      url: METRICS_URL,
      payload: { target_ip: '10.0.0.2', port: 3000 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toBe('application/json');
    expect(JSON.parse(res.body)).toEqual({ error: 'target_ip is not a device address of this zone' });
    expect(get).not.toHaveBeenCalled();
  });

  it('answers a 503 json error and makes no request while the device address list is unavailable', async () => {
    const res = await app.inject({
      method: 'POST',
      url: METRICS_URL,
      payload: { target_ip: '10.0.0.99', port: 3000 },
    });
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: 'device address list unavailable' });
    expect(get).not.toHaveBeenCalled();
  });

  it('answers a refused target of a remote write request with a 400 and pushes nothing', async () => {
    const res = await app.inject({
      method: 'POST',
      url: METRICS_URL,
      payload: { target_ip: '10.9.9.9', remote_write_url: 'https://thanos.example.com/api/v1/receive' },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: 'target_ip is not a device address of this zone' });
    expect(get).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('answers an invalid drop param with a 400 json error instead of crashing into a 500', async () => {
    const res = await app.inject({
      method: 'POST',
      url: METRICS_URL,
      payload: { target_ip: '10.0.0.1', drop_labels: ['__name__'] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toBe('application/json');
    expect(res.body).toContain('__name__ cannot be dropped');
    expect(get).not.toHaveBeenCalled();
  });

  it('returns raw exposition text with the exact text/plain content type Python sends', async () => {
    get.mockResolvedValueOnce({ status: 200, text: async () => EXPOSITION });
    const res = await app.inject({ method: 'POST', url: METRICS_URL, payload: { target_ip: '10.0.0.1' } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/plain');
    expect(res.body).toBe(EXPOSITION);
  });

  it('returns the remote-write result as 200 application/json with a result field', async () => {
    get.mockResolvedValueOnce({ status: 200, text: async () => EXPOSITION });
    post.mockResolvedValueOnce({ status: 204, text: async () => '' });
    const res = await app.inject({
      method: 'POST',
      url: METRICS_URL,
      payload: { target_ip: '10.0.0.1', remote_write_url: 'https://thanos.example.com/api/v1/receive' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/json');
    expect(JSON.parse(res.body)).toEqual({ result: 'success', metrics_pushed: 1, host_name: '' });
  });

  it('answers a failure while reading the scrape body with a 400 json diagnostic instead of a 500', async () => {
    get.mockResolvedValueOnce({ status: 200, text: () => Promise.reject(new Error('kaboom')) });
    const res = await app.inject({ method: 'POST', url: METRICS_URL, payload: { target_ip: '10.0.0.1' } });
    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toBe('application/json');
    expect(JSON.parse(res.body)).toEqual({ error: 'Unexpected error scraping http://10.0.0.1:9100/metrics: kaboom' });
  });

  it('maps an unexpected error to the generic 500 json body', async () => {
    get.mockResolvedValueOnce({ status: 200, text: async () => EXPOSITION });
    compress.mockImplementation(() => {
      throw new TypeError('internal detail');
    });
    const res = await app.inject({
      method: 'POST',
      url: METRICS_URL,
      payload: { target_ip: '10.0.0.1', remote_write_url: 'https://thanos.example.com/api/v1/receive' },
    });
    expect(res.statusCode).toBe(500);
    expect(res.headers['content-type']).toBe('application/json');
    expect(JSON.parse(res.body)).toEqual({ error: 'Internal server error' });
  });

  it('answers 400 and fetches nothing for a loopback target', async () => {
    const res = await app.inject({ method: 'POST', url: METRICS_URL, payload: { target_ip: '127.0.0.1' } });
    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toBe('application/json');
    expect(JSON.parse(res.body)).toHaveProperty('error');
    expect(get).not.toHaveBeenCalled();
  });

  it('answers 400 and fetches nothing for an address of this host', async () => {
    const res = await app.inject({ method: 'POST', url: METRICS_URL, payload: { target_ip: OWN_ADDRESS } });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: 'target_ip is not an allowed scrape target' });
    expect(get).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });
});
