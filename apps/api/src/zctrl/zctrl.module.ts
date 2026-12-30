import { BullModule } from '@nestjs/bullmq';
import { Module, forwardRef } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DeviceSecretModule } from 'src/device-secret/device-secret.module';
import { DeviceTestRunsModule } from 'src/device-test-runs/device-test-runs.module';
import { DeviceTokensModule } from 'src/device-tokens/device-tokens.module';
import { DevicesModule } from 'src/devices/devices.module';
import { InventoryModule } from 'src/inventory/inventory.module';
import { IpamModule } from 'src/ipam/ipam.module';
import { LifecycleModule } from 'src/lifecycle/lifecycle.module';
import { PrismaModule } from 'src/prisma/prisma.module';
import { SanitizationReportModule } from 'src/sanitization-reports/sanitization-report.module';
import { CommonModule } from '../common/common.module';
import { RedisModule } from '../common/redis';
import { SealedEnvelopeService } from '../crypto/sealed-envelope.service';
import { ZoneCryptoModule } from '../zone-crypto/zone-crypto.module';
import { AgentRevokeRequestService } from './agent-revoke/agent-revoke-request.service';
import { AgentRevokeController } from './agent-revoke/agent-revoke.controller';
import { AgentRevokeObserver } from './agent-revoke/agent-revoke.observer';
import { AgentRevokeService } from './agent-revoke/agent-revoke.service';
import { BenchmarksRepository } from './benchmarks/benchmarks.repository';
import { GpuValidationService } from './benchmarks/gpu-validation.service';
import { BootTrailController } from './boot-trail/boot-trail.controller';
import { BootTrailService } from './boot-trail/boot-trail.service';
import { DeviceBootReadinessService } from './boot-trail/device-boot-readiness.service';
import { RESULTS_PREFIX, RESULTS_QUEUE_NAME } from './constants/queue.constants';
import { DeviceContextModule } from './device-context/device-context.module';
import { DeviceRecordModule } from './device-record/device-record.module';
import { DeviceRecordDeletedListener } from './device-record/listeners/device-record-deleted.listener';
import { COLLECTOR_HANDLERS } from './discovery/collectors';
import { CollectorRegistry } from './discovery/collectors/collector.registry';
import type { CollectorHandler } from './discovery/collectors/collector.types';
import { COMPOSERS } from './discovery/composers';
import { ComposerRegistry } from './discovery/composers/composer.registry';
import type { Composer } from './discovery/composers/composer.types';
import { DiscoveryEventsService } from './discovery/discovery-events.service';
import { DiscoveryIngressService } from './discovery/discovery-ingress.service';
import { DiscoveryOrchestratorService } from './discovery/discovery-orchestrator.service';
import { DiscoveryRunIssueRecorder } from './discovery/discovery-run-issue.recorder';
import { DiscoveryRunsController } from './discovery/discovery-runs.controller';
import { DiscoveryRunsService } from './discovery/discovery-runs.service';
import { DiscoveryS3UploadService } from './discovery/discovery-s3-upload.service';
import { DISCOVERY_LISTENERS } from './discovery/listeners';
import { JobLogWriterModule } from './job-logs/job-log-writer.module';
import { ZctrlCommissioningService } from './lifecycle/commissioning.service';
import { ZctrlDeprovisionService } from './lifecycle/deprovision.service';
import { ZctrlEnrichmentService } from './lifecycle/enrichment.service';
import { ZctrlInventoryCollectionService } from './lifecycle/inventory-collection.service';
import { LifecyclePreparationService } from './lifecycle/lifecycle-preparation.service';
import { ZctrlNetworkScanService } from './lifecycle/network-scan.service';
import { OsLayersResolverService } from './lifecycle/os-layers-resolver.service';
import { ZctrlPowerControlService } from './lifecycle/power-control.service';
import { ZctrlProvisionService } from './lifecycle/provision.service';
import { QualifyOrchestrationService } from './lifecycle/qualify-orchestration.service';
import { QualifyPhoneHomeSweeper } from './lifecycle/qualify-phone-home.sweeper';
import { LiveAgentAlertModule } from './live-agent/live-agent-alert.module';
import { ZctrlMaintenanceReconcilerService } from './maintenance/zctrl-maintenance-reconciler.service';
import { NetplanModule } from './netplan/netplan.module';
import { PluginZctrlResultRouterModule } from './plugin-sagas/plugin-zctrl-result-router.module';
import { ZctrlQueueService } from './queue/zctrl-queue.service';
import { ZctrlResultsConsumer } from './queue/zctrl-results.consumer';
import { RenderRequestModule } from './render-request/render-request.module';
import { ServerTokenModule } from './server-token/server-token.module';
import { zoneResultSinkProvider } from './zone-results/zone-result-sink';
import { ZoneResultsWorkersService } from './zone-results/zone-results-workers.service';

@Module({
  imports: [
    BullModule.registerQueue({ name: RESULTS_QUEUE_NAME, prefix: RESULTS_PREFIX }),
    CommonModule,
    ConfigModule,
    DeviceContextModule,
    DeviceRecordModule,
    DeviceTokensModule,
    DeviceTestRunsModule,
    IpamModule,
    JobLogWriterModule,
    LiveAgentAlertModule,
    NetplanModule,
    PluginZctrlResultRouterModule,
    RedisModule,
    RenderRequestModule,
    SanitizationReportModule,
    ServerTokenModule,
    PrismaModule,
    ZoneCryptoModule,
    forwardRef(() => DeviceSecretModule),
    forwardRef(() => DevicesModule),
    forwardRef(() => InventoryModule),
    forwardRef(() => LifecycleModule),
  ],
  controllers: [AgentRevokeController, DiscoveryRunsController, BootTrailController],
  providers: [
    AgentRevokeObserver,
    AgentRevokeRequestService,
    AgentRevokeService,
    BenchmarksRepository,
    GpuValidationService,
    ZctrlDeprovisionService,
    ZctrlEnrichmentService,
    ZctrlInventoryCollectionService,
    ZctrlNetworkScanService,
    ZctrlCommissioningService,
    ZctrlPowerControlService,
    ZctrlProvisionService,
    LifecyclePreparationService,
    OsLayersResolverService,
    QualifyOrchestrationService,
    QualifyPhoneHomeSweeper,
    ZctrlQueueService,
    ZctrlMaintenanceReconcilerService,
    ZctrlResultsConsumer,
    zoneResultSinkProvider,
    ZoneResultsWorkersService,
    SealedEnvelopeService,
    DiscoveryIngressService,
    DiscoveryS3UploadService,
    ...COLLECTOR_HANDLERS,
    ...COMPOSERS,
    ...DISCOVERY_LISTENERS,
    DeviceRecordDeletedListener,
    DiscoveryEventsService,
    DiscoveryRunIssueRecorder,
    DiscoveryRunsService,
    BootTrailService,
    DeviceBootReadinessService,
    DiscoveryOrchestratorService,
    {
      provide: CollectorRegistry,
      useFactory: (...handlers: CollectorHandler<unknown>[]) => {
        const registry = new CollectorRegistry();
        for (const handler of handlers) registry.register(handler);
        return registry;
      },
      inject: COLLECTOR_HANDLERS,
    },
    {
      provide: ComposerRegistry,
      useFactory: (...composers: Composer[]) => {
        const registry = new ComposerRegistry();
        for (const composer of composers) registry.register(composer);
        return registry;
      },
      inject: COMPOSERS,
    },
  ],
  exports: [
    AgentRevokeService,
    GpuValidationService,
    ZctrlDeprovisionService,
    ZctrlEnrichmentService,
    ZctrlInventoryCollectionService,
    ZctrlNetworkScanService,
    ZctrlCommissioningService,
    ZctrlPowerControlService,
    ZctrlProvisionService,
    ZctrlQueueService,
    DeviceContextModule,
    DeviceRecordModule,
    LifecyclePreparationService,
    QualifyOrchestrationService,
    ServerTokenModule,
  ],
})
export class ZctrlModule {}
