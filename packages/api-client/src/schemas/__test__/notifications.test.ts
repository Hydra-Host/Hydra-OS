// Verifies notification schemas, SSE envelopes, pagination queries, and NotificationEmailMode preferences.
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  ListNotificationsQuerySchema,
  NOTIFICATION_EMAIL_MODES,
  NOTIFICATION_READ_STATUSES,
  NOTIFICATION_SEVERITIES,
  NOTIFICATION_SSE_EVENT_TYPE,
  NotificationAlertSeveritySchema,
  NotificationDetailSchema,
  NotificationEmailModeSchema,
  NotificationListSchema,
  NotificationPingAlertSchema,
  NotificationPreferencesSchema,
  NotificationReadStatusSchema,
  NotificationSchema,
  NotificationSseEnvelopeSchema,
  NotificationSseEventSchema,
  NotificationThreadListSchema,
  type NotificationPingAlert,
} from '../notifications';

const BASE = {
  id: 'notif-1',
  userId: 'user-1',
  organizationId: null,
  type: 'provision.approval.requested',
  idempotencyKey: 'key-1',
  title: 'Approval needed',
  body: 'Please review',
  href: null,
  severity: null,
  details: null,
  readAt: null,
  createdAt: '2024-01-01T00:00:00.000Z',
};

describe('NotificationSchema', () => {
  it('coerces ISO strings to Dates', () => {
    const result = NotificationSchema.parse(BASE);
    expect(result.createdAt).toBeInstanceOf(Date);
  });

  it('accepts a null readAt', () => {
    expect(NotificationSchema.parse(BASE).readAt).toBeNull();
  });

  it('coerces a non-null readAt string', () => {
    const result = NotificationSchema.parse({ ...BASE, readAt: '2024-06-01T00:00:00.000Z' });
    expect(result.readAt).toBeInstanceOf(Date);
  });

  it('parses nullable severity and structured details', () => {
    expect(NOTIFICATION_SEVERITIES).toEqual(['error', 'warning']);
    const parsed = NotificationSchema.parse({
      ...BASE,
      severity: 'error',
      details: [{ label: 'Server', value: 'srv-01' }],
    });
    expect(parsed.severity).toBe('error');
    expect(parsed.details).toEqual([{ label: 'Server', value: 'srv-01' }]);
    expect(NotificationDetailSchema.safeParse({ label: 'Server' }).success).toBe(false);
    expect(NotificationSchema.safeParse({ ...BASE, severity: 'info' }).success).toBe(false);
  });

  it('accepts optional non-negative earlierCount', () => {
    expect(NotificationSchema.parse(BASE).earlierCount).toBeUndefined();
    expect(NotificationSchema.parse({ ...BASE, earlierCount: 2 }).earlierCount).toBe(2);
    expect(NotificationSchema.safeParse({ ...BASE, earlierCount: -1 }).success).toBe(false);
  });
});

describe('NotificationThreadListSchema', () => {
  it('parses an array of earlier thread items', () => {
    const parsed = NotificationThreadListSchema.parse([BASE]);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.createdAt).toBeInstanceOf(Date);
  });
});

describe('NotificationSseEventSchema', () => {
  it('parses a bare notifications.changed event and urgent error or warning alerts', () => {
    expect(NotificationSseEventSchema.parse({ type: NOTIFICATION_SSE_EVENT_TYPE })).toEqual({
      type: NOTIFICATION_SSE_EVENT_TYPE,
    });
    expect(
      NotificationSseEventSchema.parse({
        type: NOTIFICATION_SSE_EVENT_TYPE,
        alert: {
          id: 'notif-1',
          organizationId: 'org-1',
          type: 'provision.failed',
          title: 'Provisioning failed',
          body: 'Timed out',
          href: '/deployments/dep-1',
          severity: 'error',
        },
      }).alert,
    ).toMatchObject({ id: 'notif-1', severity: 'error' });
    expect(
      NotificationSseEventSchema.parse({
        type: NOTIFICATION_SSE_EVENT_TYPE,
        alert: {
          id: 'notif-2',
          organizationId: null,
          type: 'deployment.interruption.scheduled',
          title: 'Interruption notice',
          body: 'Scheduled soon',
          href: '/deployments/dep-1',
          severity: 'warning',
        },
      }).alert?.severity,
    ).toBe('warning');
  });

  it('rejects unknown event types and malformed alert payloads', () => {
    const validAlert: NotificationPingAlert = {
      id: 'notif-1',
      organizationId: null,
      type: 'provision.failed',
      title: 'Provisioning failed',
      body: 'Timed out',
      href: null,
      severity: 'error',
    };

    expect(NotificationAlertSeveritySchema.safeParse('info').success).toBe(false);
    expect(NotificationSseEventSchema.safeParse({}).success).toBe(false);
    expect(NotificationSseEventSchema.safeParse({ type: 'notifications.other' }).success).toBe(false);
    expect(
      NotificationSseEventSchema.safeParse({
        type: NOTIFICATION_SSE_EVENT_TYPE,
        alert: {
          id: 'notif-1',
          organizationId: null,
          type: 'provision.failed',
          title: 'Provisioning failed',
          body: 'Timed out',
          href: null,
        },
      }).success,
    ).toBe(false);
    expect(
      NotificationSseEventSchema.safeParse({
        type: NOTIFICATION_SSE_EVENT_TYPE,
        alert: { ...validAlert, severity: 'info' },
      }).success,
    ).toBe(false);
    expect(
      NotificationSseEventSchema.safeParse({
        type: NOTIFICATION_SSE_EVENT_TYPE,
        alert: { id: 'notif-1', organizationId: null, type: 'provision.failed', title: 'T' },
      }).success,
    ).toBe(false);
    expect(NotificationPingAlertSchema.safeParse({ ...validAlert, href: 123 }).success).toBe(false);
    expect(NotificationPingAlertSchema.safeParse({ ...validAlert, organizationId: undefined }).success).toBe(false);
  });
});

describe('NotificationSseEnvelopeSchema', () => {
  it('keeps the strict event discriminator but accepts any alert so the bell can degrade it', () => {
    const malformedAlert = { id: 'n1', severity: 'info' };
    const parsed = NotificationSseEnvelopeSchema.safeParse({
      type: NOTIFICATION_SSE_EVENT_TYPE,
      alert: malformedAlert,
    });
    expect(parsed.success && parsed.data.alert).toEqual(malformedAlert);
    expect(NotificationSseEnvelopeSchema.safeParse({ type: NOTIFICATION_SSE_EVENT_TYPE }).success).toBe(true);
    expect(NotificationSseEnvelopeSchema.safeParse({ type: 'notifications.other' }).success).toBe(false);
  });
});

describe('NotificationListSchema', () => {
  const meta = { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 };

  it('parses the shared paginated envelope', () => {
    const result = NotificationListSchema.parse({ data: [BASE], meta });
    expect(result.data[0]?.createdAt).toBeInstanceOf(Date);
    expect(result.meta).toEqual(meta);
  });

  it('parses an empty page', () => {
    expect(NotificationListSchema.parse({ data: [], meta: { ...meta, totalItems: 0, totalPages: 0 } }).data).toEqual(
      [],
    );
  });

  it('rejects the old bare array', () => {
    expect(NotificationListSchema.safeParse([BASE]).success).toBe(false);
  });

  it('rejects an envelope without meta', () => {
    expect(NotificationListSchema.safeParse({ data: [BASE] }).success).toBe(false);
  });
});

describe('ListNotificationsQuerySchema', () => {
  it('defaults to the first page', () => {
    expect(ListNotificationsQuerySchema.parse({}).page).toBe(1);
  });

  it('coerces page and pageSize from the query string', () => {
    expect(ListNotificationsQuerySchema.parse({ page: '2', pageSize: '20' })).toMatchObject({ page: 2, pageSize: 20 });
  });

  it('rejects page 0 and a pageSize over 100', () => {
    expect(ListNotificationsQuerySchema.safeParse({ page: '0' }).success).toBe(false);
    expect(ListNotificationsQuerySchema.safeParse({ pageSize: '101' }).success).toBe(false);
  });

  it('keeps the organization filter', () => {
    expect(ListNotificationsQuerySchema.parse({ organizationId: 'org-1' }).organizationId).toBe('org-1');
  });

  it('parses unreadOnly query strings without coercing "false" to true', () => {
    expect(ListNotificationsQuerySchema.parse({ unreadOnly: 'true' }).unreadOnly).toBe(true);
    expect(ListNotificationsQuerySchema.parse({ unreadOnly: 'false' }).unreadOnly).toBe(false);
    expect(ListNotificationsQuerySchema.parse({ unreadOnly: true }).unreadOnly).toBe(true);
    expect(ListNotificationsQuerySchema.parse({}).unreadOnly).toBeUndefined();
    expect(ListNotificationsQuerySchema.safeParse({ unreadOnly: 'yes' }).success).toBe(false);
    expect(ListNotificationsQuerySchema.safeParse({ unreadOnly: 2 }).success).toBe(false);
  });

  it('drops the removed limit and cursor params', () => {
    const parsed = ListNotificationsQuerySchema.parse({ limit: '5', cursor: 'n1' });
    expect(parsed).not.toHaveProperty('limit');
    expect(parsed).not.toHaveProperty('cursor');
  });
});

describe('NotificationPreferencesSchema', () => {
  it('defaults new users to in-app and all emails enabled', () => {
    expect(NOTIFICATION_EMAIL_MODES).toEqual(['all', 'urgent_only', 'off']);
    expect(DEFAULT_NOTIFICATION_PREFERENCES).toEqual({
      inApp: true,
      emailMode: 'all',
    });
    expect(NotificationPreferencesSchema.parse(DEFAULT_NOTIFICATION_PREFERENCES)).toEqual(
      DEFAULT_NOTIFICATION_PREFERENCES,
    );
  });

  it('accepts every NotificationEmailMode value and rejects legacy boolean or unknown modes', () => {
    for (const emailMode of NOTIFICATION_EMAIL_MODES) {
      expect(NotificationEmailModeSchema.parse(emailMode)).toBe(emailMode);
      expect(NotificationPreferencesSchema.parse({ inApp: false, emailMode })).toEqual({
        inApp: false,
        emailMode,
      });
    }
    expect(NotificationPreferencesSchema.safeParse({ inApp: true }).success).toBe(false);
    expect(NotificationPreferencesSchema.safeParse({ inApp: true, email: true }).success).toBe(false);
    expect(
      NotificationPreferencesSchema.safeParse({ inApp: true, email: true, emailUrgentOnly: false }).success,
    ).toBe(false);
    expect(NotificationPreferencesSchema.safeParse({ inApp: true, emailMode: 'digest' }).success).toBe(false);
  });

  it('parses inbox read-status filter values', () => {
    expect(NOTIFICATION_READ_STATUSES).toEqual(['unread', 'read']);
    expect(NotificationReadStatusSchema.parse('unread')).toBe('unread');
    expect(NotificationReadStatusSchema.parse('read')).toBe('read');
    expect(NotificationReadStatusSchema.safeParse('archived').success).toBe(false);
  });
});
