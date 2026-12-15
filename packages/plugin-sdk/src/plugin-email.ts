import type { EmailMessage } from './email-transport';

export const PLUGIN_EMAIL = Symbol.for('@hydrahost/plugin-sdk/PLUGIN_EMAIL');

export interface PluginEmail {
  /** Resolves when the message is queued for delivery, not when the transport has delivered it. */
  send(message: EmailMessage): Promise<void>;
}
