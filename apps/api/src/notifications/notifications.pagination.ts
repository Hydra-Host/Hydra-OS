import { NOTIFICATION_READ_STATUSES, NOTIFICATION_SEVERITIES } from '@repo/api-client';
import type { Notification } from '@repo/database';
import { createPaginationConfig, enumPill, type ModelFieldPaths } from '@repo/database/pagination';

type NotificationField = ModelFieldPaths<Notification>;

export const NOTIFICATION_STATUS_PILL = enumPill('status', NOTIFICATION_READ_STATUSES);

// Newest first, with id as the unique tie-breaker so offset pages never skip or repeat a row.
export const notificationsPaginationConfig = createPaginationConfig<NotificationField>({
  searchableFields: ['title', 'body'],
  sortableFields: {
    createdAt: 'createdAt',
    title: 'title',
    type: 'type',
  },
  defaultSort: [
    { field: 'createdAt', direction: 'desc' },
    { field: 'id', direction: 'desc' },
  ],
  defaultPageSize: 20,
  advancedFilterFields: {
    severity: {
      prismaField: 'severity',
      type: 'enum',
      allowedValues: [...NOTIFICATION_SEVERITIES],
      nullable: true,
    },
  },
  callerFilterFields: {
    ...NOTIFICATION_STATUS_PILL.fields,
  },
});
