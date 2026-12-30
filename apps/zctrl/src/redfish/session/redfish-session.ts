import type { IdentityWarning } from '@repo/redfish-identity';
import type { BmcStackId } from '@repo/utils';

import { RedfishIdentityProbe } from '../identity/identity-probe.js';
import type { BmcStackTable } from '../stacks/bmc-stack-definition.types.js';
import { routeIdentity, type RoutedIdentity, type StackDivergence } from '../stacks/routing.js';
import { defaultRedfishRequester, logger, type RedfishDevice, type RedfishRequester } from '../vendor/base/base.js';
import { RedfishBootHandler } from '../vendor/base/boot.js';
import { pinRoutingStack } from '../vendor/base/device-pin.js';
import { RedfishDiscoveryHandler } from '../vendor/base/discovery.js';
import { RedfishTeeHandler } from '../vendor/base/tee.js';
import { SessionReadCache } from './session-read-cache.js';

const APP_CLASS = 'adapters-redfish';

export const STACK_DIVERGENCE_LOG = 'redfish stack divergence';
export const IDENTITY_UNRESOLVED_LOG = 'redfish identity unresolved';

export type RedfishSessionWarning = {
  readonly jobId: string;
  readonly deviceId: string;
  readonly resolvedStack: BmcStackId;
  readonly routingStack: BmcStackId;
  readonly tag: string;
  readonly identityWarning: IdentityWarning | null;
  readonly divergence: StackDivergence | null;
};

export type RedfishSessionDeps = {
  readonly stacks: BmcStackTable;
  readonly isPlaceholder: (value: string) => boolean;
  readonly onWarning: (warning: RedfishSessionWarning) => void;
  readonly requester?: RedfishRequester;
};

export class RedfishSession {
  private readonly cache: SessionReadCache;
  private readonly requester: RedfishRequester;
  private loading: Promise<RoutedIdentity> | null = null;

  constructor(
    readonly device: RedfishDevice,
    readonly jobId: string,
    private readonly deps: RedfishSessionDeps,
  ) {
    this.cache = new SessionReadCache(deps.requester ?? defaultRedfishRequester);
    this.requester = (params) => this.cache.request(params);
  }

  load(): Promise<RoutedIdentity> {
    this.loading ??= this.resolve();
    return this.loading;
  }

  async discoveryHandler(): Promise<RedfishDiscoveryHandler> {
    await this.load();
    return new RedfishDiscoveryHandler(this.device, this.jobId, this.requester);
  }

  async bootHandler(): Promise<RedfishBootHandler> {
    await this.load();
    return new RedfishBootHandler(this.device, this.jobId, this.requester);
  }

  async teeHandler(): Promise<RedfishTeeHandler> {
    await this.load();
    return new RedfishTeeHandler(this.device, this.jobId, this.requester);
  }

  private async resolve(): Promise<RoutedIdentity> {
    try {
      await new RedfishDiscoveryHandler(this.device, this.jobId, this.requester).discover();
      const probe = new RedfishIdentityProbe(
        new RedfishBootHandler(this.device, this.jobId, this.requester),
        this.device.redfishEndpoint === '' ? null : this.device.redfishEndpoint,
        { rules: (stack) => this.deps.stacks[stack].identityRule, isPlaceholder: this.deps.isPlaceholder },
      );
      const routed = routeIdentity(this.deps.stacks, await probe.resolve(), this.device.tag());
      pinRoutingStack(this.device, this.deps.stacks, routed.routingStack);
      this.report(routed);
      return routed;
    } finally {
      this.cache.seal();
    }
  }

  private report(routed: RoutedIdentity): void {
    const context = { jobId: this.jobId, appClassName: APP_CLASS };
    const summary = {
      resolvedStack: routed.resolvedStack,
      routingStack: routed.routingStack,
      platformGeneration: routed.platformGeneration.value,
      ruleVia: routed.ruleVia,
    };
    logger.info(`redfish identity ${JSON.stringify(summary)}`, context);
    if (routed.divergence !== null)
      logger.warning(`${STACK_DIVERGENCE_LOG} ${JSON.stringify(routed.divergence)}`, context);
    if (routed.warning !== null)
      logger.warning(`${IDENTITY_UNRESOLVED_LOG} ${JSON.stringify(routed.warning)}`, context);
    if (routed.divergence === null && routed.warning === null) return;
    this.deps.onWarning({
      jobId: this.jobId,
      deviceId: this.device.deviceId,
      resolvedStack: routed.resolvedStack,
      routingStack: routed.routingStack,
      tag: routed.legacyTag,
      identityWarning: routed.warning,
      divergence: routed.divergence,
    });
  }
}

export class RedfishSessionFactory {
  private readonly sessions = new WeakMap<RedfishDevice, RedfishSession>();

  constructor(private readonly deps: RedfishSessionDeps) {}

  // every operation builds its own RedfishDevice, so one session per device resolves identity once per operation
  open(device: RedfishDevice, jobId: string): RedfishSession {
    const existing = this.sessions.get(device);
    if (existing !== undefined) return existing;
    const session = new RedfishSession(device, jobId, this.deps);
    this.sessions.set(device, session);
    return session;
  }
}
