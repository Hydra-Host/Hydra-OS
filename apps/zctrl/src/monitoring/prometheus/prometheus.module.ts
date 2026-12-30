import { Module } from '@nestjs/common';

import { JobIdModule } from '../../common/job-id.module';
import { getTelegrafCacheOrThrow } from '../../composition/telegraf-cache-holder';
import { ContextLogger } from '../../logger/logger.service';

import { createHttpPrometheusFetcher } from './prometheus-fetch.adapter';
import { createSnappyJsCompressor } from './prometheus-snappy.adapter';
import {
  PROMETHEUS_TARGET_POLICY,
  ZoneDeviceTargetPolicy,
  type PrometheusTargetPolicy,
} from './prometheus-target-policy';
import { PrometheusController } from './prometheus.controller';
import { PROMETHEUS_SERVICE_FACTORY, type PrometheusServiceFactory } from './prometheus.factory';
import {
  PROMETHEUS_DNS_LOOKUP,
  PROMETHEUS_FETCH,
  PROMETHEUS_SELF_ADDRESSES,
  PROMETHEUS_SNAPPY,
  createPrometheusMonitoringService,
  type DnsLookup,
  type PrometheusFetcher,
  type SelfAddressSource,
  type SnappyCompressor,
} from './prometheus.service';

@Module({
  imports: [JobIdModule],
  controllers: [PrometheusController],
  providers: [
    {
      provide: PROMETHEUS_FETCH,
      useFactory: (): PrometheusFetcher => createHttpPrometheusFetcher(),
    },
    {
      provide: PROMETHEUS_SNAPPY,
      useFactory: (): SnappyCompressor => createSnappyJsCompressor(),
    },
    {
      provide: PROMETHEUS_TARGET_POLICY,
      useFactory: (): PrometheusTargetPolicy => new ZoneDeviceTargetPolicy(() => getTelegrafCacheOrThrow()),
    },
    {
      provide: PROMETHEUS_SERVICE_FACTORY,
      useFactory: (
        fetcher: PrometheusFetcher,
        snappy: SnappyCompressor,
        logger: ContextLogger,
        targetPolicy: PrometheusTargetPolicy,
        dnsLookupOverride?: DnsLookup,
        selfAddresses?: SelfAddressSource,
      ): PrometheusServiceFactory => ({
        create: (jobId: string) =>
          createPrometheusMonitoringService(
            jobId,
            logger,
            fetcher,
            snappy,
            dnsLookupOverride,
            targetPolicy,
            selfAddresses,
          ),
      }),
      inject: [
        PROMETHEUS_FETCH,
        PROMETHEUS_SNAPPY,
        ContextLogger,
        PROMETHEUS_TARGET_POLICY,
        { token: PROMETHEUS_DNS_LOOKUP, optional: true },
        { token: PROMETHEUS_SELF_ADDRESSES, optional: true },
      ],
    },
  ],
  exports: [PROMETHEUS_SERVICE_FACTORY, PROMETHEUS_FETCH, PROMETHEUS_SNAPPY, PROMETHEUS_TARGET_POLICY],
})
export class MonitoringPrometheusModule {}
