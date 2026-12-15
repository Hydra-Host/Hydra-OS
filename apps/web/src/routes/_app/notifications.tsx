import { NOTIFICATION_READ_STATUSES, NOTIFICATION_SEVERITIES, type Notification } from '@repo/api-client';
import { ServerDataTable } from '@repo/domain-ui/components/server-data-table';
import { enumFilter } from '@repo/domain-ui/filter-fields';
import type { ServerColumnDef } from '@repo/domain-ui/hooks/use-server-table';
import { useServerTable } from '@repo/domain-ui/hooks/use-server-table';
import { Badge } from '@repo/ui/components/badge';
import { Button } from '@repo/ui/components/button';
import { ButtonLink } from '@repo/ui/components/button-link';
import { Card, CardContent } from '@repo/ui/components/card';
import { PageHeader } from '@repo/ui/components/page-header';
import { useDocumentTitle } from '@repo/ui/hooks/use-document-title';
import { keepPreviousData } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { Bell, CheckCheck, Settings } from 'lucide-react';
import { Fragment, useCallback, useMemo } from 'react';

import {
  NotificationDetailsList,
  NotificationMessage,
  NotificationRelativeTime,
  NotificationRowActions,
} from '~/components/notifications/notification-row';
import { NotificationSeverityBadge } from '~/components/notifications/notification-severity-badge';
import { NotificationThreadHistory } from '~/components/notifications/notification-thread-history';
import { useActiveOrganizationId } from '~/hooks/use-active-organization-id';
import { tsr } from '~/lib/api';
import { notificationKeys, useMarkAllNotificationsRead, useMarkNotificationRead } from '~/lib/notifications';

const filterFields = [
  enumFilter('status', 'Status', NOTIFICATION_READ_STATUSES),
  enumFilter('severity', 'Severity', NOTIFICATION_SEVERITIES),
];

export const Route = createFileRoute('/_app/notifications')({
  staticData: { breadcrumb: 'Notifications' },
  component: NotificationsPage,
});

function NotificationsPage() {
  useDocumentTitle('Notifications');
  const activeOrgId = useActiveOrganizationId();
  const orgQuery = activeOrgId ? { organizationId: activeOrgId } : {};

  const markRead = useMarkNotificationRead();
  const markAllRead = useMarkAllNotificationsRead();

  const handleMarkRead = useCallback(
    (notification: Notification) => {
      if (!notification.readAt) {
        markRead.mutate({ params: { id: notification.id }, body: {} });
      }
    },
    [markRead],
  );

  const columns = useMemo<ServerColumnDef<Notification>[]>(
    () => [
      {
        id: 'status',
        header: 'Status',
        size: 84,
        breakpoint: 'desktop',
        noTruncate: true,
        cell: ({ row }) =>
          row.original.readAt ? <Badge variant="secondary">Read</Badge> : <Badge variant="default">Unread</Badge>,
      },
      {
        id: 'title',
        accessorKey: 'title',
        header: 'Notification',
        sortField: 'title',
        size: 204,
        enableHiding: false,
        noTruncate: true,
        cell: ({ row, table }) => {
          const earlierCount = row.original.earlierCount ?? 0;
          const hiddenInline = table
            .getAllLeafColumns()
            .filter((column) => !column.getIsVisible() && column.columnDef.inlineCell);
          const stacked = hiddenInline.filter((column) => column.columnDef.inlineGroup !== 'footer');
          const footer = hiddenInline.filter((column) => column.columnDef.inlineGroup === 'footer');

          return (
            <div className="flex min-w-0 items-start gap-2 py-2 lg:py-0.5">
              {!row.original.readAt ? (
                <span data-unread-indicator="" aria-hidden="true" className="flex h-5 shrink-0 items-center">
                  <span className="bg-accent size-1.5 rounded-full" />
                </span>
              ) : null}
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="min-w-0 leading-5 [overflow-wrap:anywhere] whitespace-normal">
                  <span
                    className={
                      row.original.readAt ? 'text-text-primary/85 font-medium' : 'text-text-primary font-semibold'
                    }
                  >
                    {row.original.title}
                  </span>
                  {row.original.severity ? (
                    <>
                      {' '}
                      <NotificationSeverityBadge severity={row.original.severity} />
                    </>
                  ) : null}
                </div>
                {stacked.map((column) => (
                  <Fragment key={column.id}>{column.columnDef.inlineCell?.({ row })}</Fragment>
                ))}
                {earlierCount > 0 ? (
                  <NotificationThreadHistory notificationId={row.original.id} earlierCount={earlierCount} />
                ) : null}
                {footer.length > 0 ? (
                  <div className="mt-0.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                    {footer.map((column) => (
                      <Fragment key={column.id}>{column.columnDef.inlineCell?.({ row })}</Fragment>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
          );
        },
      },
      {
        id: 'body',
        accessorKey: 'body',
        header: 'Message',
        size: 180,
        breakpoint: 'desktop',
        noTruncate: true,
        cell: ({ row }) => (
          <div className="flex min-w-0 flex-col gap-1 py-0.5">
            <NotificationMessage body={row.original.body} variant="column" />
            <NotificationDetailsList details={row.original.details} variant="column" />
          </div>
        ),
        inlineCell: ({ row }) => (
          <>
            <NotificationMessage body={row.original.body} variant="inline" />
            <NotificationDetailsList details={row.original.details} variant="inline" />
          </>
        ),
      },
      {
        id: 'type',
        accessorKey: 'type',
        header: 'Type',
        sortField: 'type',
        size: 220,
        breakpoint: 'desktop',
        defaultHidden: true,
        cell: ({ row }) => <span className="font-mono text-xs">{row.original.type}</span>,
      },
      {
        id: 'createdAt',
        accessorKey: 'createdAt',
        header: 'Received',
        sortField: 'createdAt',
        size: 160,
        breakpoint: 'desktop',
        noTruncate: true,
        cell: ({ row }) => <NotificationRelativeTime createdAt={row.original.createdAt} variant="column" />,
        inlineCell: ({ row }) => <NotificationRelativeTime createdAt={row.original.createdAt} variant="inline" />,
        inlineGroup: 'footer',
      },
      {
        id: 'actions',
        header: () => <span className="sr-only">Actions</span>,
        enableHiding: false,
        size: 140,
        breakpoint: 'desktop',
        noTruncate: true,
        cell: ({ row }) => (
          <NotificationRowActions
            href={row.original.href}
            readAt={row.original.readAt}
            isPending={markRead.isPending}
            onMarkRead={() => handleMarkRead(row.original)}
            variant="column"
          />
        ),
        inlineCell: ({ row }) => (
          <NotificationRowActions
            href={row.original.href}
            readAt={row.original.readAt}
            isPending={markRead.isPending}
            onMarkRead={() => handleMarkRead(row.original)}
            variant="inline"
          />
        ),
        inlineGroup: 'footer',
      },
    ],
    [handleMarkRead, markRead.isPending],
  );

  const table = useServerTable<Notification>({ name: 'notifications', columns, filterFields });

  const listQuery = tsr.listNotifications.useQuery({
    queryKey: notificationKeys.pageList(activeOrgId, table.query),
    queryData: { query: { ...orgQuery, ...table.query } },
    placeholderData: keepPreviousData,
  });

  const unreadQuery = tsr.getNotificationUnreadCount.useQuery({
    queryKey: notificationKeys.unreadCount(activeOrgId),
    queryData: { query: orgQuery },
  });

  const rows = listQuery.data?.status === 200 ? listQuery.data.body.data : [];
  const meta = listQuery.data?.status === 200 ? listQuery.data.body.meta : undefined;
  const unreadCount = unreadQuery.data?.status === 200 ? unreadQuery.data.body.count : 0;
  const canMarkAll = unreadCount > 0 || rows.some((row) => !row.readAt);
  const isBlankSlate =
    !listQuery.isLoading &&
    !listQuery.isFetching &&
    meta?.totalItems === 0 &&
    !table.search &&
    table.activeFilters.length === 0;

  const headerActions = (
    <>
      <Button
        variant="outline"
        size="sm"
        disabled={!canMarkAll || markAllRead.isPending}
        onClick={() => markAllRead.mutate({ query: orgQuery, body: {} })}
      >
        <CheckCheck className="h-4 w-4 shrink-0" />
        Mark all as read
      </Button>
      <ButtonLink variant="outline" size="sm" to="/account/notifications" aria-label="Notification settings">
        <Settings className="h-4 w-4 shrink-0" />
        <span className="sm:hidden">Settings</span>
        <span className="hidden sm:inline">Notification settings</span>
      </ButtonLink>
    </>
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title="Notifications"
        description="Provisioning updates, scheduled interruptions, and infrastructure alerts across your account."
        actions={headerActions}
      />
      {isBlankSlate ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-12">
            <Bell className="text-text-muted mb-4 h-12 w-12" />
            <h3 className="mb-2 text-lg font-semibold">No notifications yet</h3>
            <p className="text-text-muted mb-6 max-w-sm text-center text-sm">
              Provisioning updates, scheduled interruptions, and infrastructure alerts will appear here.
            </p>
            <ButtonLink variant="outline" size="sm" to="/account/notifications">
              <Settings className="h-4 w-4 shrink-0" />
              Notification settings
            </ButtonLink>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent>
            <ServerDataTable
              className="[&_tbody_tr:not(:last-child)]:border-border-dim [&_tbody_td]:max-sm:px-3 [&_tbody_tr:not(:last-child)]:max-lg:border-b [&_thead_th]:max-sm:px-3"
              table={table}
              data={rows}
              meta={meta}
              isPending={listQuery.isPending}
              isFetching={listQuery.isFetching && !listQuery.isLoading}
              searchPlaceholder="Search notifications..."
              searchLabel="Search notifications"
              searchableFields={['Title', 'Message']}
              emptyMessage="No notifications found"
            />
          </CardContent>
        </Card>
      )}
    </div>
  );
}
