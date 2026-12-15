// Verifies NotificationSettingsPage emailMode binding, loading/error states, and isolation from inbox invalidations.
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { usePreferencesQuery, useUpdatePreferences } = vi.hoisted(() => ({
  usePreferencesQuery: vi.fn(),
  useUpdatePreferences: vi.fn(),
}));

vi.mock('~/lib/api', () => ({
  tsr: {
    getNotificationPreferences: { useQuery: usePreferencesQuery },
    updateNotificationPreferences: { useMutation: useUpdatePreferences },
  },
}));

import { notificationKeys } from '~/lib/notifications';
import { NotificationSettingsPage } from './notifications';

const saved = { status: 200 as const, body: { inApp: true, emailMode: 'all' as const } };

function renderPage(client = new QueryClient()) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return render(<NotificationSettingsPage />, { wrapper });
}

describe('NotificationSettingsPage', () => {
  const mutateAsync = vi.fn().mockResolvedValue({ status: 200, body: { inApp: true, emailMode: 'urgent_only' } });

  beforeEach(() => {
    mutateAsync.mockClear();
    usePreferencesQuery.mockReturnValue({ data: saved });
    useUpdatePreferences.mockReturnValue({ mutateAsync, isPending: false });
  });

  it('shows the saved channels and saves Urgent & warnings only emailMode directly', async () => {
    renderPage();

    expect(screen.getByRole('checkbox', { name: 'In-app' })).toBeChecked();
    const emailSelect = screen.getByRole('combobox', { name: 'Email' });
    expect(emailSelect).toHaveTextContent('All notifications');

    fireEvent.click(emailSelect);
    fireEvent.keyDown(await screen.findByRole('option', { name: 'Urgent & warnings only' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => {
      expect(mutateAsync).toHaveBeenCalledWith({
        body: { inApp: true, emailMode: 'urgent_only' },
      });
    });
  });

  it('displays Urgent & warnings only when loaded from saved preferences and can switch email off', async () => {
    usePreferencesQuery.mockReturnValue({
      data: { status: 200, body: { inApp: true, emailMode: 'urgent_only' } },
    });
    renderPage();

    const emailSelect = screen.getByRole('combobox', { name: 'Email' });
    expect(emailSelect).toHaveTextContent('Urgent & warnings only');

    fireEvent.click(emailSelect);
    fireEvent.keyDown(await screen.findByRole('option', { name: 'Off' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => {
      expect(mutateAsync).toHaveBeenCalledWith({
        body: { inApp: true, emailMode: 'off' },
      });
    });
  });

  it('preserves unsaved form edits when notificationKeys.inboxRoot is invalidated', async () => {
    const fetchPreferences = vi.fn().mockResolvedValue(saved);
    usePreferencesQuery.mockImplementation((opts: { queryKey: readonly unknown[] }) =>
      useQuery({
        queryKey: opts.queryKey,
        queryFn: fetchPreferences,
      }),
    );

    const client = new QueryClient();
    renderPage(client);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Save Changes' })).toBeEnabled();
    });
    expect(fetchPreferences).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('checkbox', { name: 'In-app' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'Email' }));
    fireEvent.keyDown(await screen.findByRole('option', { name: 'Urgent & warnings only' }), { key: 'Enter' });

    await act(async () => {
      await client.invalidateQueries({ queryKey: notificationKeys.inboxRoot });
    });

    expect(fetchPreferences).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('checkbox', { name: 'In-app' })).not.toBeChecked();
    expect(screen.getByRole('combobox', { name: 'Email' })).toHaveTextContent('Urgent & warnings only');
  });

  it('keeps the form disabled until preferences load', () => {
    usePreferencesQuery.mockReturnValue({ data: undefined });
    renderPage();

    expect(screen.getByRole('checkbox', { name: 'In-app' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('combobox', { name: 'Email' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
  });

  it('says so when the preferences fail to load', () => {
    usePreferencesQuery.mockReturnValue({ data: undefined, isError: true });
    renderPage();

    expect(screen.getByText('Failed to load notification settings. Please try again.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
  });

  it('shows no load error while preferences are still loading', () => {
    usePreferencesQuery.mockReturnValue({ data: undefined, isError: false });
    renderPage();

    expect(screen.queryByText('Failed to load notification settings. Please try again.')).not.toBeInTheDocument();
  });

  it('keeps the last good preferences when a background refetch fails', () => {
    usePreferencesQuery.mockReturnValue({
      data: { status: 200, body: { inApp: false, emailMode: 'urgent_only' } },
      isError: true,
    });
    renderPage();

    expect(screen.queryByText('Failed to load notification settings. Please try again.')).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'In-app' })).not.toBeChecked();
    expect(screen.getByRole('combobox', { name: 'Email' })).toHaveTextContent('Urgent & warnings only');
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeEnabled();
  });

  it('warns when both in-app and email delivery are off', async () => {
    renderPage();
    const hint = "You won't receive any notifications.";

    expect(screen.queryByText(hint)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'In-app' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'Email' }));
    fireEvent.keyDown(await screen.findByRole('option', { name: 'Off' }), { key: 'Enter' });

    expect(screen.getByText(hint)).toBeInTheDocument();
  });
});
