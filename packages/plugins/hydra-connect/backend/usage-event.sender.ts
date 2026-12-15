import { randomUUID } from 'node:crypto';

import {
  PLUGIN_DEVICE_FACTS,
  PLUGIN_EVENT_BUS,
  type HydraOsEventMap,
  type PluginDeviceFacts,
  type PluginEventBus,
} from '@hydrahost/plugin-sdk';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import {
  DeviceSummarySchema,
  hubEventSource,
  USAGE_EVENT_PROPERTIES,
  type DeviceSummary,
  type HydraConnectEvent,
} from '@repo/hydra-connect-client';
import { getErrorMessage } from '@repo/utils';

import type { HydraConnectConfig } from '../schemas';
import { HYDRA_CONNECT_CONFIG } from './config.token';
import { ConnectClient } from './connect.client';
import './device-facts.types';
import { InstanceRepository, type InstanceStore } from './instance.repository';
import {
  USAGE_EVENT_NAMES,
  usageProperties,
  type UsageEvent,
  type UsageProperties,
  type UsageProperty,
} from './usage-events';

const PLUGIN_ID = 'hydra-connect';

export function toHydraConnectEvent(
  event: UsageEvent,
  data: UsageProperties,
  instanceId: string,
  now: Date,
  id: string = randomUUID(),
): HydraConnectEvent {
  return {
    specversion: '1.0',
    id,
    source: hubEventSource(instanceId),
    // The bus event name as is: source already says which hub sent it.
    type: event,
    time: now.toISOString(),
    datacontenttype: 'application/json',
    data,
  };
}

/** Sends each hub bus event to Hydra Connect as its hand-picked usage properties, one per request, as it fires. */
@Injectable()
export class UsageEventSender implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(UsageEventSender.name);
  private readonly unsubscribers: Array<() => void> = [];

  constructor(
    @Inject(PLUGIN_EVENT_BUS) private readonly eventBus: PluginEventBus,
    private readonly client: ConnectClient,
    @Inject(InstanceRepository) private readonly instances: InstanceStore,
    @Inject(HYDRA_CONNECT_CONFIG) private readonly config: HydraConnectConfig,
    @Inject(PLUGIN_DEVICE_FACTS) private readonly deviceFacts: PluginDeviceFacts,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.enabled) return;
    for (const event of USAGE_EVENT_NAMES) {
      this.unsubscribers.push(this.eventBus.on(event, (payload) => this.send(event, payload), { pluginId: PLUGIN_ID }));
    }
  }

  onApplicationShutdown(): void {
    for (const off of this.unsubscribers) off();
    this.unsubscribers.length = 0;
  }

  // No outbox and no retry: an event Hydra Connect refuses or never receives is dropped and logged.
  async send<E extends UsageEvent>(event: E, payload: HydraOsEventMap[E], now = new Date()): Promise<void> {
    try {
      const instance = await this.instances.find();
      if (!instance) return;
      const data = usageProperties(event, payload, now);
      if ('device' in USAGE_EVENT_PROPERTIES[event]) data.device = await this.readDevice(event, data.deviceId);
      const body = { events: [toHydraConnectEvent(event, data, instance.instanceId, now)] };
      const reply = await this.client.post('/events', body, instance.apiKey);
      if (reply.status !== 200) {
        this.logger.warn(`Hydra Connect dropped ${event}: HTTP ${reply.status}`);
        return;
      }
      await this.instances.recordEventsSent();
    } catch (error) {
      this.logger.warn(`Hydra Connect did not get ${event}: ${getErrorMessage(error)}`);
    }
  }

  private async readDevice(event: UsageEvent, deviceId: UsageProperty | undefined): Promise<DeviceSummary | null> {
    if (typeof deviceId !== 'string') return null;
    try {
      const facts = await this.deviceFacts.read(deviceId);
      // Parsing drops any field core adds to DeviceFacts until Hydra Connect lists it.
      return facts && DeviceSummarySchema.parse(facts);
    } catch (error) {
      this.logger.warn(`Hydra Connect sends ${event} without its device: ${getErrorMessage(error)}`);
      return null;
    }
  }
}
