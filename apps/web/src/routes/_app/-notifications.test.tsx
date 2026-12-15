// Verifies NotificationsPage inline unread indicator, severity badges, details, filters, thread disclosure, and blank slate.
import type { Notification } from '@repo/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { useListQuery, useUnreadQuery, useThreadQuery, useMarkRead, useMarkAll, useActiveOrg, locationState } =
  vi.hoisted(() => {
    const locationState: { search: Record<string, unknown>; searchStr: string } = { search: {}, searchStr: '' };
    return {
      useListQuery: vi.fn(),
      useUnreadQuery: vi.fn(),
      useThreadQuery: vi.fn(),
      useMarkRead: vi.fn(),
      useMarkAll: vi.fn(),
      useActiveOrg: vi.fn(),
      locationState,
    };
  });

vi.mock('~/hooks/use-active-organization-id', () => ({
  useActiveOrganizationId: useActiveOrg,
}));

vi.mock('~/lib/api', () => ({
  tsr: {
    listNotifications: { useQuery: useListQuery },
    getNotificationUnreadCount: { useQuery: useUnreadQuery },
    listNotificationThread: { useQuery: useThreadQuery },
    markNotificationRead: { useMutation: useMarkRead },
    markAllNotificationsRead: { useMutation: useMarkAll },
  },
}));

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: object) => ({ options }),
  Link: ({ children, to, onClick, ...props }: { children: ReactNode; to: string; onClick?: () => void }) => (
    <a
      href={to}
      {...props}
      onClick={(event) => {
        event.preventDefault();
        onClick?.();
      }}
    >
      {children}
    </a>
  ),
  useLocation: () => ({ pathname: '/notifications', search: locationState.search, searchStr: locationState.searchStr }),
  useNavigate: () => vi.fn(),
}));

import { Route } from './notifications';

const sampleRow: Notification = {
  id: 'n1',
  userId: 'user-1',
  organizationId: 'org-1',
  type: 'device.failed',
  idempotencyKey: 'device-failed:srv-01',
  title: 'Provisioning failed on srv-01',
  body: 'Zone controller timed out.',
  href: '/deployments/dep-1',
  severity: 'error',
  details: [
    { label: 'Server', value: 'srv-01' },
    { label: 'Primary IP', value: '10.0.4.12' },
    { label: 'Error', value: 'BMC connection timed out' },
  ],
  readAt: null,
  createdAt: new Date('2026-11-28T12:00:00.000Z'),
  earlierCount: 1,
};

function renderPage(desktop = true) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: desktop ? 1280 : 375,
  });
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('max-width: 767px') ? !desktop : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const Page = Route.options.component;
  if (!Page) throw new Error('notifications route has no component');
  return render(<Page />, { wrapper });
}

describe('NotificationsPage', () => {
  const markOne = vi.fn();
  const markAll = vi.fn();

  beforeEach(() => {
    markOne.mockClear();
    markAll.mockClear();
    useListQuery.mockClear();
    locationState.search = {};
    locationState.searchStr = '';
    useActiveOrg.mockReturnValue('org-1');
    useUnreadQuery.mockReturnValue({ data: { status: 200, body: { count: 1 } } });
    useListQuery.mockReturnValue({
      data: {
        status: 200,
        body: {
          data: [sampleRow],
          meta: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 },
        },
      },
      isPending: false,
      isLoading: false,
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
            idempotencyKey: 'provision-started:job-1',
            title: 'Provisioning started',
            body: 'Started provisioning srv-01.',
            href: '/deployments/dep-1',
            severity: null,
            details: null,
            readAt: new Date('2026-11-28T11:55:00.000Z'),
            createdAt: new Date('2026-11-28T11:50:00.000Z'),
          },
        ],
      },
      isPending: false,
    });
    useMarkRead.mockReturnValue({ mutate: markOne, isPending: false });
    useMarkAll.mockReturnValue({ mutate: markAll, isPending: false });
  });

  it('renders inline unread indicator, severity badge, structured details, thread history, and mark-read actions', () => {
    const { container } = renderPage(true);

    const indicator = container.querySelector('[data-unread-indicator]');
    expect(indicator).toBeInTheDocument();
    expect(indicator?.parentElement).toHaveClass('flex');
    expect(indicator?.parentElement).not.toHaveClass('flex-wrap');

    const titleSpan = screen.getByText('Provisioning failed on srv-01');
    const severityBadge = screen.getByText('Error');
    expect(titleSpan.parentElement).toBe(severityBadge.parentElement);
    expect(indicator?.nextElementSibling).toContainElement(titleSpan);

    expect(screen.getByText('Unread')).toBeInTheDocument();
    expect(screen.getByText('Server:')).toBeInTheDocument();
    expect(screen.getByText('srv-01')).toBeInTheDocument();
    expect(screen.getByText('10.0.4.12')).toBeInTheDocument();
    expect(screen.getByText('BMC connection timed out')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open' })).toHaveAttribute('href', '/deployments/dep-1');
    fireEvent.click(screen.getByRole('link', { name: 'Open' }));
    expect(markOne).toHaveBeenCalledTimes(1);
    expect(markOne).toHaveBeenCalledWith({ params: { id: 'n1' }, body: {} });
    expect(screen.getByRole('link', { name: 'Notification settings' })).toHaveAttribute(
      'href',
      '/account/notifications',
    );

    fireEvent.click(screen.getByRole('button', { name: '1 earlier update' }));
    expect(screen.getByText('Provisioning started')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Mark read' }));
    expect(markOne).toHaveBeenCalledTimes(2);
    expect(markOne).toHaveBeenCalledWith({ params: { id: 'n1' }, body: {} });

    fireEvent.click(screen.getByRole('button', { name: 'Mark all as read' }));
    expect(markAll).toHaveBeenCalledWith({ query: { organizationId: 'org-1' }, body: {} });
  });

  it('omits the unread indicator on read rows and forwards status filter pills to listNotifications', () => {
    locationState.search = { filters: 'status:eq:read' };
    locationState.searchStr = '?filters=status:eq:read';
    useUnreadQuery.mockReturnValue({ data: { status: 200, body: { count: 0 } } });
    useListQuery.mockReturnValue({
      data: {
        status: 200,
        body: {
          data: [
            {
              ...sampleRow,
              id: 'n-read',
              readAt: new Date('2026-11-28T12:05:00.000Z'),
              severity: null,
              details: null,
              earlierCount: 0,
            },
          ],
          meta: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 },
        },
      },
      isPending: false,
      isLoading: false,
      isFetching: false,
    });
    const { container } = renderPage(true);

    expect(container.querySelector('[data-unread-indicator]')).not.toBeInTheDocument();
    expect(screen.getByText('Read')).toBeInTheDocument();
    expect(useListQuery.mock.lastCall?.[0].queryData.query).toMatchObject({
      organizationId: 'org-1',
      filters: 'status:eq:read',
    });
  });

  it('renders warning severity badges and omits details list when details is null', () => {
    useListQuery.mockReturnValue({
      data: {
        status: 200,
        body: {
          data: [
            {
              ...sampleRow,
              id: 'n-warn',
              title: 'Approval requested',
              severity: 'warning',
              details: null,
              earlierCount: 0,
            },
          ],
          meta: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 },
        },
      },
      isPending: false,
      isLoading: false,
      isFetching: false,
    });
    renderPage(true);

    expect(screen.getByText('Warning')).toBeInTheDocument();
    expect(screen.queryByText('Server:')).not.toBeInTheDocument();
  });

  it('renders the blank-slate empty card when there are no notifications and no active filters', () => {
    useUnreadQuery.mockReturnValue({ data: { status: 200, body: { count: 0 } } });
    useListQuery.mockReturnValue({
      data: {
        status: 200,
        body: {
          data: [],
          meta: { page: 1, pageSize: 20, totalItems: 0, totalPages: 0 },
        },
      },
      isPending: false,
      isLoading: false,
      isFetching: false,
    });
    renderPage(true);

    expect(screen.getByText('No notifications yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mark all as read' })).toBeDisabled();
  });

  it('collapses desktop columns on mobile while keeping body, details, timestamp, thread, and actions inline', () => {
    const { container } = renderPage(false);

    expect(screen.getAllByRole('columnheader')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Choose columns' })).not.toBeInTheDocument();
    expect(screen.queryByText('Unread')).not.toBeInTheDocument();

    const indicator = container.querySelector('[data-unread-indicator]');
    expect(indicator).toBeInTheDocument();
    expect(indicator?.parentElement).toHaveClass('flex');
    expect(indicator?.parentElement).not.toHaveClass('flex-wrap');

    expect(screen.getByText('Provisioning failed on srv-01')).toBeInTheDocument();
    expect(screen.getByText('Error')).toBeInTheDocument();
    expect(screen.getByText('Zone controller timed out.')).toBeInTheDocument();
    expect(screen.getByText('Server:')).toBeInTheDocument();
    expect(screen.getByText('srv-01')).toBeInTheDocument();
    expect(screen.getByText('10.0.4.12')).toBeInTheDocument();
    expect(screen.getByText('BMC connection timed out')).toBeInTheDocument();
    expect(screen.getByText(/ago$/)).toBeInTheDocument();
    expect(screen.queryByText('device.failed')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open' })).toHaveAttribute('href', '/deployments/dep-1');
    fireEvent.click(screen.getByRole('link', { name: 'Open' }));
    expect(markOne).toHaveBeenCalledTimes(1);
    expect(markOne).toHaveBeenCalledWith({ params: { id: 'n1' }, body: {} });

    fireEvent.click(screen.getByRole('button', { name: '1 earlier update' }));
    expect(screen.getByText('Provisioning started')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Mark read' }));
    expect(markOne).toHaveBeenCalledTimes(2);
    expect(markOne).toHaveBeenCalledWith({ params: { id: 'n1' }, body: {} });
  });
});
