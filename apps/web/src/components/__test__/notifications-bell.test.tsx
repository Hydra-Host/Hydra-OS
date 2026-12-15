// Verifies NotificationsBell dropdown controls, severity/details display, thread expansion, and SSE stream hook behavior.
import { NOTIFICATION_SSE_EVENT_TYPE, type Notification } from '@repo/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  close = vi.fn();
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
}

const latestSource = (): FakeEventSource => {
  const source = FakeEventSource.instances.at(-1);
  if (!source) throw new Error('NotificationsBell opened no EventSource');
  return source;
};

const {
  useUnreadQuery,
  useListQuery,
  useThreadQuery,
  useMarkRead,
  useMarkAll,
  toastError,
  toastWarning,
  navigateMock,
} = vi.hoisted(() => ({
  useUnreadQuery: vi.fn(),
  useListQuery: vi.fn(),
  useThreadQuery: vi.fn(),
  useMarkRead: vi.fn(),
  useMarkAll: vi.fn(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  navigateMock: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: {
    error: toastError,
    warning: toastWarning,
  },
}));

vi.mock('~/lib/api', () => ({
  tsr: {
    getNotificationUnreadCount: { useQuery: useUnreadQuery },
    listNotifications: { useQuery: useListQuery },
    listNotificationThread: { useQuery: useThreadQuery },
    markNotificationRead: { useMutation: useMarkRead },
    markAllNotificationsRead: { useMutation: useMarkAll },
  },
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...props }: { children: ReactNode; to: string; 'aria-label'?: string }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
  useNavigate: () => navigateMock,
}));

import { MAX_SEEN_ALERT_IDS } from '~/hooks/use-notification-stream';
import { notificationKeys } from '~/lib/notifications';
import { NotificationsBell } from '../notifications-bell';

const unreadNotification: Notification = {
  id: 'n1',
  userId: 'user-1',
  organizationId: 'org-1',
  type: 'provision.completed',
  idempotencyKey: 'provision-completed:dep-1',
  title: 'Provisioning complete',
  body: 'Provisioning of box completed.',
  href: '/deployments/dep-1',
  severity: null,
  details: null,
  readAt: null,
  createdAt: new Date('2026-11-25T12:00:00.000Z'),
  earlierCount: 0,
};

const meta = (totalPages: number) => ({ page: 1, pageSize: 20, totalItems: totalPages * 20, totalPages });

function renderBell(client = new QueryClient(), organizationId = 'org-1') {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return render(<NotificationsBell organizationId={organizationId} />, { wrapper });
}

const lastListQuery = () => useListQuery.mock.lastCall?.[0].queryData.query;
const lastListQueryPage = (): number | undefined => lastListQuery()?.page;

describe('NotificationsBell', () => {
  const markAll = vi.fn();
  const markOne = vi.fn();

  beforeEach(() => {
    markAll.mockClear();
    markOne.mockClear();
    navigateMock.mockClear();
    useListQuery.mockClear();
    useThreadQuery.mockClear();
    useMarkRead.mockClear();
    useMarkAll.mockClear();
    toastError.mockClear();
    toastWarning.mockClear();
    FakeEventSource.instances = [];
    vi.stubGlobal('EventSource', FakeEventSource);
    useUnreadQuery.mockReturnValue({ data: { status: 200, body: { count: 2 } } });
    useListQuery.mockReturnValue({
      data: { status: 200, body: { data: [unreadNotification], meta: meta(1) } },
      isPending: false,
      isFetching: false,
    });
    useThreadQuery.mockReturnValue({
      data: { status: 200, body: [] },
      isPending: false,
    });
    useMarkRead.mockReturnValue({ mutate: markOne, isPending: false });
    useMarkAll.mockReturnValue({ mutate: markAll, isPending: false });
  });

  it('marks every unread notification read for the current organization and scopes invalidations to inboxRoot', async () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    renderBell(client);

    fireEvent.click(screen.getByRole('button', { name: 'Notifications, 2 unread' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Mark all as read' }));

    expect(markAll).toHaveBeenCalledWith({ query: { organizationId: 'org-1' }, body: {} });
    await useMarkRead.mock.calls[0]?.[0]?.onSuccess?.();
    await useMarkAll.mock.calls[0]?.[0]?.onSuccess?.();
    expect(invalidate).toHaveBeenNthCalledWith(1, { queryKey: notificationKeys.inboxRoot });
    expect(invalidate).toHaveBeenNthCalledWith(2, { queryKey: notificationKeys.inboxRoot });
  });

  it('renders severity badge and compact structured details inside bell items', () => {
    useListQuery.mockReturnValue({
      data: {
        status: 200,
        body: {
          data: [
            {
              ...unreadNotification,
              title: 'Device failed',
              severity: 'error',
              details: [
                { label: 'Server', value: 'cpu-2' },
                { label: 'Error', value: 'BMC unreachable' },
              ],
            },
          ],
          meta: meta(1),
        },
      },
      isPending: false,
      isFetching: false,
    });
    renderBell();

    fireEvent.click(screen.getByRole('button', { name: 'Notifications, 2 unread' }));

    expect(screen.getByText('Error')).toBeInTheDocument();
    expect(document.querySelector('[data-unread-indicator]')?.parentElement).not.toHaveClass('flex-wrap');
    expect(screen.getByRole('menu')).toHaveClass('w-[min(22rem,calc(100vw-1rem))]');
    expect(screen.getByText('Server:')).toBeInTheDocument();
    expect(screen.getByText('cpu-2')).toBeInTheDocument();
    expect(screen.getByText('BMC unreachable')).toBeInTheDocument();
  });

  it('exposes quick links to notification settings and the full notifications page', () => {
    renderBell();

    fireEvent.click(screen.getByRole('button', { name: 'Notifications, 2 unread' }));

    expect(screen.getByRole('menuitem', { name: 'Notification settings' })).toHaveAttribute(
      'href',
      '/account/notifications',
    );
    expect(screen.getByRole('menuitem', { name: 'View all notifications' })).toHaveAttribute('href', '/notifications');
  });

  it('gives mark all as read its own failure toast', () => {
    renderBell();

    expect(useMarkAll).toHaveBeenCalledWith(
      expect.objectContaining({ meta: { errorMessage: 'Failed to mark notifications as read. Please try again.' } }),
    );
  });

  it('makes mark all as read a menu item, so arrow keys reach it, and disables it while pending', () => {
    useMarkAll.mockReturnValue({ mutate: markAll, isPending: true });
    renderBell();

    fireEvent.click(screen.getByRole('button', { name: 'Notifications, 2 unread' }));

    expect(screen.queryByRole('button', { name: 'Mark all as read' })).not.toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Mark all as read' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('ignores a click on mark all as read while the request is pending', () => {
    useMarkAll.mockReturnValue({ mutate: markAll, isPending: true });
    renderBell();

    fireEvent.click(screen.getByRole('button', { name: 'Notifications, 2 unread' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Mark all as read' }));

    expect(markAll).not.toHaveBeenCalled();
  });

  it('hides the action when nothing is unread', () => {
    useUnreadQuery.mockReturnValue({ data: { status: 200, body: { count: 0 } } });
    useListQuery.mockReturnValue({
      data: {
        status: 200,
        body: { data: [{ ...unreadNotification, readAt: new Date('2026-11-25T12:05:00.000Z') }], meta: meta(1) },
      },
      isPending: false,
      isFetching: false,
    });
    renderBell();

    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));

    expect(screen.queryByRole('menuitem', { name: 'Mark all as read' })).not.toBeInTheDocument();
  });

  it('offers another page while more pages remain', () => {
    useListQuery.mockReturnValue({
      data: { status: 200, body: { data: [unreadNotification], meta: meta(2) } },
      isPending: false,
      isFetching: false,
    });
    renderBell();

    fireEvent.click(screen.getByRole('button', { name: 'Notifications, 2 unread' }));

    expect(screen.getByRole('menuitem', { name: 'Load more' })).toBeInTheDocument();
  });

  describe('search and unread filter', () => {
    it('passes search and unreadOnly query params and resets pagination to page 1', () => {
      useListQuery.mockReturnValue({
        data: { status: 200, body: { data: [unreadNotification], meta: meta(2) } },
        isPending: false,
        isFetching: false,
      });
      renderBell();

      fireEvent.click(screen.getByRole('button', { name: 'Notifications, 2 unread' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Load more' }));
      expect(lastListQueryPage()).toBe(2);

      const input = screen.getByRole('searchbox', { name: 'Search notifications' });
      fireEvent.change(input, { target: { value: 'failed' } });
      expect(lastListQuery()).toMatchObject({ page: 1, search: 'failed' });

      fireEvent.click(screen.getByRole('button', { name: 'Unread' }));
      expect(lastListQuery()).toMatchObject({ page: 1, search: 'failed', unreadOnly: true });
    });

    it('renders context-specific empty state messages', () => {
      useListQuery.mockReturnValue({
        data: { status: 200, body: { data: [], meta: meta(0) } },
        isPending: false,
        isFetching: false,
      });
      renderBell();

      fireEvent.click(screen.getByRole('button', { name: 'Notifications, 2 unread' }));
      expect(screen.getByText('No notifications yet')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Unread' }));
      expect(screen.getByText('No unread notifications')).toBeInTheDocument();

      fireEvent.change(screen.getByRole('searchbox', { name: 'Search notifications' }), {
        target: { value: 'nonexistent' },
      });
      expect(screen.getByText('No matching notifications')).toBeInTheDocument();
    });
  });

  describe('collapsed thread history', () => {
    it('lazily loads and expands earlier thread updates inline without closing the menu', () => {
      useListQuery.mockReturnValue({
        data: {
          status: 200,
          body: { data: [{ ...unreadNotification, earlierCount: 1 }], meta: meta(1) },
        },
        isPending: false,
        isFetching: false,
      });
      useThreadQuery.mockReturnValue({
        data: {
          status: 200,
          body: [
            {
              id: 'n0',
              userId: 'user-1',
              organizationId: 'org-1',
              type: 'provision.started',
              idempotencyKey: 'provision-started:dep-1',
              title: 'Provisioning started',
              body: 'Provisioning of box has started.',
              href: '/deployments/dep-1',
              severity: null,
              details: null,
              readAt: new Date('2026-11-25T11:55:00.000Z'),
              createdAt: new Date('2026-11-25T11:50:00.000Z'),
            },
          ],
        },
        isPending: false,
      });
      renderBell();

      fireEvent.click(screen.getByRole('button', { name: 'Notifications, 2 unread' }));
      expect(useThreadQuery.mock.lastCall?.[0].enabled).toBe(false);

      const toggle = screen.getByRole('menuitem', { name: '1 earlier update' });
      fireEvent.click(toggle);

      expect(useThreadQuery.mock.lastCall?.[0].enabled).toBe(true);
      expect(screen.getByText('Provisioning started')).toBeInTheDocument();
      expect(screen.getByText('Provisioning of box has started.')).toBeInTheDocument();
    });
  });

  describe('inbox change stream', () => {
    beforeEach(() => {
      useListQuery.mockReturnValue({
        data: { status: 200, body: { data: [unreadNotification], meta: meta(2) } },
        isPending: false,
        isFetching: false,
      });
    });

    it('listens on the notification event stream', () => {
      renderBell();

      expect(FakeEventSource.instances).toHaveLength(1);
      expect(latestSource().url).toBe('/api/events/notifications');
    });

    it('invalidates only notificationKeys.inboxRoot when the server pings', () => {
      const client = new QueryClient();
      const invalidate = vi.spyOn(client, 'invalidateQueries');
      renderBell(client);

      act(() =>
        latestSource().onmessage?.(
          new MessageEvent('message', { data: JSON.stringify({ type: NOTIFICATION_SSE_EVENT_TYPE }) }),
        ),
      );

      expect(invalidate).toHaveBeenCalledExactlyOnceWith({ queryKey: notificationKeys.inboxRoot });
      expect(toastError).not.toHaveBeenCalled();
      expect(toastWarning).not.toHaveBeenCalled();
    });

    it.each([
      ['malformed JSON', 'not json'],
      ['an unknown event type', JSON.stringify({ type: 'some.other.event' })],
    ])('ignores %s without refetching, resetting pages, or toasting', (_label, data) => {
      const client = new QueryClient();
      const invalidate = vi.spyOn(client, 'invalidateQueries');
      renderBell(client);
      fireEvent.click(screen.getByRole('button', { name: 'Notifications, 2 unread' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Load more' }));
      expect(lastListQueryPage()).toBe(2);

      act(() => latestSource().onmessage?.(new MessageEvent('message', { data })));

      expect(invalidate).not.toHaveBeenCalled();
      expect(lastListQueryPage()).toBe(2);
      expect(toastError).not.toHaveBeenCalled();
      expect(toastWarning).not.toHaveBeenCalled();
    });

    it.each([
      [
        'an unrecognized alert severity',
        JSON.stringify({
          type: NOTIFICATION_SSE_EVENT_TYPE,
          alert: {
            id: 'a-info',
            organizationId: 'org-1',
            type: 'provision.completed',
            title: 'Info notice',
            body: 'Completed cleanly',
            href: '/deployments/dep-1',
            severity: 'info',
          },
        }),
      ],
      [
        'an alert without severity',
        JSON.stringify({
          type: NOTIFICATION_SSE_EVENT_TYPE,
          alert: { id: 'a1', organizationId: null, type: 'provision.failed', title: 'T', body: 'B', href: null },
        }),
      ],
    ])('refreshes the inbox and resets pages without toasting for %s', (_label, data) => {
      const client = new QueryClient();
      const invalidate = vi.spyOn(client, 'invalidateQueries');
      renderBell(client);
      fireEvent.click(screen.getByRole('button', { name: 'Notifications, 2 unread' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Load more' }));
      expect(lastListQueryPage()).toBe(2);

      act(() => latestSource().onmessage?.(new MessageEvent('message', { data })));

      expect(invalidate).toHaveBeenCalledExactlyOnceWith({ queryKey: notificationKeys.inboxRoot });
      expect(lastListQueryPage()).toBe(1);
      expect(toastError).not.toHaveBeenCalled();
      expect(toastWarning).not.toHaveBeenCalled();
    });

    it('routes deduplicated live toasts with an Open action that marks read and navigates to safe internal hrefs', () => {
      renderBell(new QueryClient(), 'org-1');

      const failureFrame = JSON.stringify({
        type: NOTIFICATION_SSE_EVENT_TYPE,
        alert: {
          id: 'alert-1',
          organizationId: 'org-1',
          type: 'provision.failed',
          title: 'Provisioning failed',
          body: 'Zone controller timed out',
          href: '/deployments/dep-1',
          severity: 'error',
        },
      });
      act(() => latestSource().onmessage?.(new MessageEvent('message', { data: failureFrame })));
      act(() => latestSource().onmessage?.(new MessageEvent('message', { data: failureFrame })));

      expect(toastError).toHaveBeenCalledExactlyOnceWith('Provisioning failed', {
        id: 'alert-1',
        description: 'Zone controller timed out',
        action: {
          label: 'Open',
          onClick: expect.any(Function),
        },
      });

      const openAction = toastError.mock.calls[0]?.[1]?.action;
      openAction.onClick();
      expect(markOne).toHaveBeenCalledWith({ params: { id: 'alert-1' }, body: {} });
      expect(navigateMock).toHaveBeenCalledWith({ to: '/deployments/dep-1' });

      const warningNoHrefFrame = JSON.stringify({
        type: NOTIFICATION_SSE_EVENT_TYPE,
        alert: {
          id: 'alert-2',
          organizationId: null,
          type: 'plugin.quota.warning',
          title: 'Quota warning',
          body: '80% of quota used',
          href: '//evil.example.com/phish',
          severity: 'warning',
        },
      });
      act(() => latestSource().onmessage?.(new MessageEvent('message', { data: warningNoHrefFrame })));

      expect(toastWarning).toHaveBeenCalledExactlyOnceWith('Quota warning', {
        id: 'alert-2',
        description: '80% of quota used',
      });

      const foreignOrgFrame = JSON.stringify({
        type: NOTIFICATION_SSE_EVENT_TYPE,
        alert: {
          id: 'alert-3',
          organizationId: 'org-other',
          type: 'provision.failed',
          title: 'Other org failed',
          body: 'Should not toast',
          href: '/deployments/dep-9',
          severity: 'error',
        },
      });
      act(() => latestSource().onmessage?.(new MessageEvent('message', { data: foreignOrgFrame })));

      expect(toastError).toHaveBeenCalledTimes(1);
    });

    it('evicts the oldest seen alert IDs once MAX_SEEN_ALERT_IDS is reached', () => {
      renderBell(new QueryClient(), 'org-1');
      const sendAlert = (id: string) =>
        act(() =>
          latestSource().onmessage?.(
            new MessageEvent('message', {
              data: JSON.stringify({
                type: NOTIFICATION_SSE_EVENT_TYPE,
                alert: {
                  id,
                  organizationId: 'org-1',
                  type: 'provision.failed',
                  title: `Alert ${id}`,
                  body: 'Body',
                  href: null,
                  severity: 'error',
                },
              }),
            }),
          ),
        );

      for (let i = 0; i < MAX_SEEN_ALERT_IDS; i += 1) {
        sendAlert(`id-${i}`);
      }
      expect(toastError).toHaveBeenCalledTimes(MAX_SEEN_ALERT_IDS);

      sendAlert('id-0');
      expect(toastError).toHaveBeenCalledTimes(MAX_SEEN_ALERT_IDS);

      sendAlert(`id-${MAX_SEEN_ALERT_IDS}`);
      expect(toastError).toHaveBeenCalledTimes(MAX_SEEN_ALERT_IDS + 1);

      sendAlert('id-1');
      expect(toastError).toHaveBeenCalledTimes(MAX_SEEN_ALERT_IDS + 1);

      sendAlert('id-0');
      expect(toastError).toHaveBeenCalledTimes(MAX_SEEN_ALERT_IDS + 2);
    });

    it('drops loaded pages and goes back to the first page on a ping', () => {
      renderBell();
      expect(lastListQueryPage()).toBe(1);
      fireEvent.click(screen.getByRole('button', { name: 'Notifications, 2 unread' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Load more' }));
      expect(lastListQueryPage()).toBe(2);

      act(() =>
        latestSource().onmessage?.(
          new MessageEvent('message', { data: JSON.stringify({ type: NOTIFICATION_SSE_EVENT_TYPE }) }),
        ),
      );

      expect(lastListQueryPage()).toBe(1);
    });

    it('closes the stream on unmount', () => {
      const { unmount } = renderBell();
      const source = latestSource();

      unmount();

      expect(source.close).toHaveBeenCalledOnce();
    });
  });
});
