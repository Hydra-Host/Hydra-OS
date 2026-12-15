import type { Notification } from '@repo/api-client';
import { Badge } from '@repo/ui/components/badge';
import { Button } from '@repo/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@repo/ui/components/dropdown-menu';
import { Input } from '@repo/ui/components/input';
import { safeInternalPath } from '@repo/ui/lib/nav';
import { Link } from '@tanstack/react-router';
import { Bell, Settings } from 'lucide-react';
import { Fragment, useCallback, useEffect, useState } from 'react';

import {
  NotificationDetailsList,
  NotificationMessage,
  NotificationRelativeTime,
} from '~/components/notifications/notification-row';
import { NotificationSeverityBadge } from '~/components/notifications/notification-severity-badge';
import { NotificationThreadHistory } from '~/components/notifications/notification-thread-history';
import { useNotificationStream } from '~/hooks/use-notification-stream';
import { tsr } from '~/lib/api';
import { notificationKeys, useMarkAllNotificationsRead, useMarkNotificationRead } from '~/lib/notifications';

function NotificationsBell({ organizationId }: { organizationId?: string }) {
  const [open, setOpen] = useState(false);
  const orgQuery = organizationId ? { organizationId } : {};
  const [page, setPage] = useState(1);
  const [older, setOlder] = useState<Notification[]>([]);
  const [search, setSearch] = useState('');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const trimmedSearch = search.trim();

  const resetPages = useCallback(() => {
    setPage(1);
    setOlder([]);
  }, []);

  useEffect(() => {
    resetPages();
  }, [organizationId, resetPages]);

  useNotificationStream({ organizationId, onInboxChanged: resetPages });

  const unreadQuery = tsr.getNotificationUnreadCount.useQuery({
    queryKey: notificationKeys.unreadCount(organizationId),
    queryData: { query: orgQuery },
  });

  const listQuery = tsr.listNotifications.useQuery({
    queryKey: notificationKeys.bellList(organizationId, page, trimmedSearch, unreadOnly),
    queryData: {
      query: {
        ...orgQuery,
        page,
        pageSize: 20,
        ...(trimmedSearch ? { search: trimmedSearch } : {}),
        ...(unreadOnly ? { unreadOnly: true } : {}),
      },
    },
    enabled: open,
  });

  const markRead = useMarkNotificationRead();
  const markAllRead = useMarkAllNotificationsRead();

  const unreadCount = unreadQuery.data?.status === 200 ? unreadQuery.data.body.count : 0;
  const pageRows = listQuery.data?.status === 200 ? listQuery.data.body.data : [];
  const totalPages = listQuery.data?.status === 200 ? listQuery.data.body.meta.totalPages : 0;
  const hasMore = page < totalPages;
  const notifications = page > 1 ? [...older, ...pageRows] : pageRows;
  const hasUnread = unreadCount > 0;
  const canMarkAll = hasUnread || notifications.some((notification) => !notification.readAt);
  const badgeLabel = unreadCount > 9 ? '9+' : String(unreadCount);
  const emptyCopy = trimmedSearch
    ? 'No matching notifications'
    : unreadOnly
      ? 'No unread notifications'
      : 'No notifications yet';

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) {
      resetPages();
    }
  };

  const handleSearchChange = (next: string) => {
    setSearch(next);
    resetPages();
  };

  const handleFilterChange = (nextUnreadOnly: boolean) => {
    setUnreadOnly(nextUnreadOnly);
    resetPages();
  };

  const loadMore = () => {
    if (!hasMore) return;
    setOlder(notifications);
    setPage(page + 1);
  };

  const handleClick = (notification: Notification) => {
    if (!notification.readAt) {
      markRead.mutate({ params: { id: notification.id }, body: {} });
    }
  };

  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button
          variant={hasUnread ? 'default' : 'ghost'}
          size="icon"
          className={
            hasUnread
              ? 'bg-primary text-primary-foreground hover:bg-primary/90 relative h-9 w-9 shrink-0 overflow-visible'
              : 'relative h-8 w-8 shrink-0'
          }
          aria-label={hasUnread ? `Notifications, ${unreadCount} unread` : 'Notifications'}
        >
          <Bell className="h-4 w-4" />
          {hasUnread ? (
            <Badge
              variant="destructive"
              size="sm"
              className="bg-destructive absolute -top-1 -right-1 z-10 min-w-5 justify-center border-0 px-1.5 py-0 text-[11px] leading-4 text-white shadow-sm"
            >
              {badgeLabel}
            </Badge>
          ) : null}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={8} className="w-[min(22rem,calc(100vw-1rem))] sm:w-96">
        <div className="flex items-center justify-between gap-1 pr-1">
          <DropdownMenuLabel className="font-mono text-xs">Notifications</DropdownMenuLabel>
          <div className="flex items-center gap-0.5">
            {canMarkAll ? (
              // A menu item, not a Button, so arrow keys reach it; closeOnClick keeps the list open after it runs.
              <DropdownMenuItem
                closeOnClick={false}
                className="h-7 px-2 text-xs font-normal"
                disabled={markAllRead.isPending}
                onClick={() => markAllRead.mutate({ query: orgQuery, body: {} })}
              >
                Mark all as read
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem className="h-7 w-7 cursor-pointer justify-center p-0" asChild>
              <Link to="/account/notifications" aria-label="Notification settings">
                <Settings className="h-3.5 w-3.5" />
              </Link>
            </DropdownMenuItem>
          </div>
        </div>
        <div className="flex items-center gap-1.5 px-2 pb-1.5">
          <div className="min-w-0 flex-1">
            <Input
              hideCorners
              type="search"
              aria-label="Search notifications"
              placeholder="Search notifications…"
              value={search}
              className="h-7 px-2 text-xs"
              onChange={(event) => handleSearchChange(event.target.value)}
              onKeyDown={(event) => {
                // Keep BaseMenu typeahead and item activation from stealing keystrokes while typing.
                if (event.key !== 'Escape') event.stopPropagation();
              }}
            />
          </div>
          <div className="border-border flex shrink-0 items-center rounded-sm border p-0.5" role="group">
            <Button
              variant={!unreadOnly ? 'default' : 'ghost'}
              size="sm"
              aria-pressed={!unreadOnly}
              className="h-6 px-2 text-[11px]"
              onClick={() => handleFilterChange(false)}
            >
              All
            </Button>
            <Button
              variant={unreadOnly ? 'default' : 'ghost'}
              size="sm"
              aria-pressed={unreadOnly}
              className="h-6 px-2 text-[11px]"
              onClick={() => handleFilterChange(true)}
            >
              Unread
            </Button>
          </div>
        </div>
        <DropdownMenuSeparator />
        {listQuery.isPending && notifications.length === 0 ? (
          <div className="text-muted-foreground px-2 py-6 text-center text-sm">Loading…</div>
        ) : notifications.length === 0 ? (
          <div className="text-muted-foreground px-2 py-6 text-center text-sm">{emptyCopy}</div>
        ) : (
          <div className="max-h-[min(360px,calc(100svh-12rem))] overflow-y-auto">
            {notifications.map((notification, index) => {
              const earlierCount = notification.earlierCount ?? 0;
              const safeHref = notification.href ? safeInternalPath(notification.href) : undefined;
              const content = (
                <div className="flex w-full min-w-0 flex-1 flex-col gap-0.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 leading-5 break-words whitespace-normal">
                      <span className={notification.readAt ? 'font-medium' : 'font-semibold'}>
                        {notification.title}
                      </span>
                      {notification.severity ? (
                        <>
                          {' '}
                          <NotificationSeverityBadge severity={notification.severity} />
                        </>
                      ) : null}
                    </div>
                    {!notification.readAt ? (
                      <span data-unread-indicator="" aria-hidden="true" className="flex h-5 shrink-0 items-center">
                        <span className="bg-accent size-1.5 rounded-full" />
                      </span>
                    ) : null}
                  </div>
                  <NotificationMessage body={notification.body} variant="menu" />
                  <NotificationDetailsList details={notification.details} variant="menu" />
                  <NotificationRelativeTime createdAt={notification.createdAt} variant="menu" />
                </div>
              );

              const item = safeHref ? (
                <DropdownMenuItem className="cursor-pointer items-start rounded-none p-2" asChild>
                  <Link to={safeHref} onClick={() => handleClick(notification)}>
                    {content}
                  </Link>
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem
                  className="cursor-pointer items-start rounded-none p-2"
                  onClick={() => handleClick(notification)}
                >
                  {content}
                </DropdownMenuItem>
              );

              return (
                <Fragment key={notification.id}>
                  {index > 0 ? <DropdownMenuSeparator className="my-0" /> : null}
                  {item}
                  {earlierCount > 0 ? (
                    <NotificationThreadHistory notificationId={notification.id} earlierCount={earlierCount} inMenu />
                  ) : null}
                </Fragment>
              );
            })}
            {hasMore ? (
              <DropdownMenuItem
                closeOnClick={false}
                className="text-muted-foreground justify-center text-xs"
                disabled={listQuery.isFetching}
                onClick={loadMore}
              >
                Load more
              </DropdownMenuItem>
            ) : null}
          </div>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem className="cursor-pointer justify-center text-xs font-medium" asChild>
          <Link to="/notifications">View all notifications</Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export { NotificationsBell };
