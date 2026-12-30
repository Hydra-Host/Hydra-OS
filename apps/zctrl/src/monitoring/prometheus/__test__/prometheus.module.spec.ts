import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';

import { PROMETHEUS_SERVICE_FACTORY, type PrometheusServiceFactory } from '../prometheus.factory';
import { MonitoringPrometheusModule } from '../prometheus.module';
import { PROMETHEUS_TARGET_POLICY, type PrometheusTargetPolicy } from '../prometheus-target-policy';
import {
  PROMETHEUS_FETCH,
  PROMETHEUS_SELF_ADDRESSES,
  PROMETHEUS_SNAPPY,
  PrometheusMonitoringError,
  type PrometheusFetcher,
  type SnappyCompressor,
} from '../prometheus.service';
import { LoggerStubModule } from './logger-stub.module';

describe('MonitoringPrometheusModule', () => {
  it('binds PROMETHEUS_FETCH to a real fetcher with get + post methods', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [LoggerStubModule, MonitoringPrometheusModule],
    }).compile();
    try {
      const fetcher = moduleRef.get<PrometheusFetcher>(PROMETHEUS_FETCH);
      expect(fetcher).toBeDefined();
      expect(typeof fetcher.get).toBe('function');
      expect(typeof fetcher.post).toBe('function');
    } finally {
      await moduleRef.close();
    }
  });

  it('binds PROMETHEUS_SNAPPY to a compressor that returns a Uint8Array', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [LoggerStubModule, MonitoringPrometheusModule],
    }).compile();
    try {
      const snappy = moduleRef.get<SnappyCompressor>(PROMETHEUS_SNAPPY);
      expect(snappy).toBeDefined();
      expect(typeof snappy.compress).toBe('function');
      const compressed = snappy.compress(new Uint8Array([1, 2, 3, 4]));
      expect(compressed).toBeInstanceOf(Uint8Array);
      expect(compressed.length).toBeGreaterThan(0);
    } finally {
      await moduleRef.close();
    }
  });

  it('exposes a PROMETHEUS_SERVICE_FACTORY that constructs services with fetcher + snappy bound', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [LoggerStubModule, MonitoringPrometheusModule],
    }).compile();
    try {
      const factory = moduleRef.get<PrometheusServiceFactory>(PROMETHEUS_SERVICE_FACTORY);
      const service = factory.create('job-xyz');
      expect(service.jobId).toBe('job-xyz');
      const other = factory.create('job-abc');
      expect(other.jobId).toBe('job-abc');
      expect(service).not.toBe(other);
    } finally {
      await moduleRef.close();
    }
  });

  it('passes a bound self-address source through to the services it creates', async () => {
    @Global()
    @Module({
      providers: [{ provide: PROMETHEUS_SELF_ADDRESSES, useValue: () => ['10.9.9.9'] }],
      exports: [PROMETHEUS_SELF_ADDRESSES],
    })
    class SelfAddressesModule {}

    const moduleRef = await Test.createTestingModule({
      imports: [LoggerStubModule, SelfAddressesModule, MonitoringPrometheusModule],
    }).compile();
    try {
      const factory = moduleRef.get<PrometheusServiceFactory>(PROMETHEUS_SERVICE_FACTORY);
      const error = await factory
        .create('job')
        .scrapeMetrics({ targetIp: '10.9.9.9', port: 9100, metricsPath: '/metrics' })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PrometheusMonitoringError);
      expect(error).toHaveProperty('message', 'target_ip is not an allowed scrape target');
    } finally {
      await moduleRef.close();
    }
  });

  it('builds services that honour the bound target policy', async () => {
    const get = vi.fn(async () => ({ status: 200, text: async () => 'up 1\n' }));
    const isAllowed = vi.fn(async (targetIp: string) => targetIp === '10.0.0.1');
    const policy: PrometheusTargetPolicy = { isAllowed };
    const moduleRef = await Test.createTestingModule({
      imports: [LoggerStubModule, MonitoringPrometheusModule],
    })
      .overrideProvider(PROMETHEUS_FETCH)
      .useValue({ get, post: vi.fn() })
      .overrideProvider(PROMETHEUS_TARGET_POLICY)
      .useValue(policy)
      .compile();
    try {
      const service = moduleRef.get<PrometheusServiceFactory>(PROMETHEUS_SERVICE_FACTORY).create('job-1');
      await expect(service.scrapeMetrics({ targetIp: '10.0.0.1', port: 9100, metricsPath: '/metrics' })).resolves.toBe(
        'up 1\n',
      );
      await expect(service.scrapeMetrics({ targetIp: '10.0.0.2', port: 9100, metricsPath: '/metrics' })).rejects.toThrow(
        'target_ip is not a device address of this zone',
      );
      expect(get).toHaveBeenCalledTimes(1);
      expect(isAllowed).toHaveBeenCalledWith('10.0.0.2', 'job-1');
    } finally {
      await moduleRef.close();
    }
  });

  it('reports the address list unavailable by default while the zone cache is not bound', async () => {
    const get = vi.fn(async () => ({ status: 200, text: async () => 'up 1\n' }));
    const moduleRef = await Test.createTestingModule({
      imports: [LoggerStubModule, MonitoringPrometheusModule],
    })
      .overrideProvider(PROMETHEUS_FETCH)
      .useValue({ get, post: vi.fn() })
      .compile();
    try {
      const service = moduleRef.get<PrometheusServiceFactory>(PROMETHEUS_SERVICE_FACTORY).create('job-2');
      await expect(service.scrapeMetrics({ targetIp: '10.0.0.1', port: 9100, metricsPath: '/metrics' })).rejects.toThrow(
        'device address list unavailable',
      );
      expect(get).not.toHaveBeenCalled();
    } finally {
      await moduleRef.close();
    }
  });
});
