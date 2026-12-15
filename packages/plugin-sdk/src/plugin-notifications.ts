export const PLUGIN_NOTIFICATIONS = Symbol.for('@hydrahost/plugin-sdk/PLUGIN_NOTIFICATIONS');

export interface PluginNotificationChannels {
  inApp: boolean;
  email: boolean;
}

export interface PluginNotificationDetail {
  readonly label: string;
  readonly value: string;
}

export type PluginNotificationAlertSeverity = 'error' | 'warning';

export interface PluginNotificationPublishInput {
  type: string;
  idempotencyKey: string;
  userIds: string[];
  organizationId?: string;
  title: string;
  body: string;
  href?: string;
  readonly details?: readonly PluginNotificationDetail[];
  readonly alertSeverity?: PluginNotificationAlertSeverity;
  // Collapses later events for the same server action into one inbox row.
  threadKey?: string;
  channels: PluginNotificationChannels;
}

/** Thread key for a deployment's provisioning events, shared by the hub and plugins so their rows collapse together. */
export function provisionThreadKey(deploymentId: string): string {
  return `provision:${deploymentId}`;
}

export interface PluginNotifications {
  publish(input: PluginNotificationPublishInput): Promise<void>;
}
