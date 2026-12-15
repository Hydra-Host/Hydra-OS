// Pins notification severity and email-mode unions across plugin-sdk, api-client, and database enums so drift fails tsc/tests.
import type { PluginNotificationAlertSeverity } from '@hydrahost/plugin-sdk';
import {
  NOTIFICATION_EMAIL_MODES,
  NOTIFICATION_SEVERITIES,
  type NotificationAlertSeverity,
  type NotificationEmailMode,
} from '@repo/api-client';
import {
  NotificationEmailMode as PrismaNotificationEmailMode,
  NotificationSeverity as PrismaNotificationSeverity,
} from '@repo/database';
import { expect, expectTypeOf, it } from 'vitest';

it('keeps notification severity and email-mode enums aligned across plugin-sdk, api-client, and database', () => {
  expectTypeOf<PluginNotificationAlertSeverity>().toEqualTypeOf<NotificationAlertSeverity>();
  expectTypeOf<PrismaNotificationSeverity>().toEqualTypeOf<NotificationAlertSeverity>();
  expectTypeOf<PrismaNotificationEmailMode>().toEqualTypeOf<NotificationEmailMode>();

  expect(Object.values(PrismaNotificationSeverity)).toEqual(NOTIFICATION_SEVERITIES);
  expect(Object.values(PrismaNotificationEmailMode)).toEqual(NOTIFICATION_EMAIL_MODES);
});
