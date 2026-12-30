import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ZoneServiceTuning } from '@repo/api-client';

import { ZoneServiceTuningCard } from '../zone-service-tuning-card';
import { fakeDhcpApi, renderWithDhcp } from './fake-dhcp-api';

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

vi.mock('sonner', () => ({ toast }));

const tuning: ZoneServiceTuning = {
  dhcpLeaderPollMs: 2000,
  dhcpPruneIntervalMs: 60000,
  dhcpDeclineBackoffSeconds: 600,
  vrrpGarpCount: 5,
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ZoneServiceTuningCard', () => {
  it('loads the stored tuning into the form', async () => {
    renderWithDhcp(
      <ZoneServiceTuningCard zoneId="z1" canEdit />,
      fakeDhcpApi({ serviceTuning: vi.fn().mockResolvedValue({ ...tuning, vrrpGarpCount: 9 }) }),
    );

    await waitFor(() => expect(screen.getByRole('spinbutton', { name: 'VRRP gratuitous ARP count' })).toHaveValue(9));
  });

  it('saves the edited tuning for the zone', async () => {
    const updateServiceTuning = vi.fn().mockResolvedValue(tuning);
    renderWithDhcp(
      <ZoneServiceTuningCard zoneId="z1" canEdit />,
      fakeDhcpApi({ serviceTuning: vi.fn().mockResolvedValue(tuning), updateServiceTuning }),
    );

    fireEvent.change(await screen.findByRole('spinbutton', { name: 'VRRP gratuitous ARP count' }), {
      target: { value: '7' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save Service Tuning' }));

    await waitFor(() => expect(updateServiceTuning).toHaveBeenCalledWith('z1', { ...tuning, vrrpGarpCount: 7 }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Service tuning updated'));
  });

  it('toasts a failed save once, through the global mutation cache', async () => {
    const updateServiceTuning = vi
      .fn()
      .mockRejectedValue({ status: 400, body: { message: 'vrrpGarpCount must be at most 50' } });
    renderWithDhcp(
      <ZoneServiceTuningCard zoneId="z1" canEdit />,
      fakeDhcpApi({
        serviceTuning: vi.fn().mockResolvedValue(tuning),
        updateServiceTuning,
      }),
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Save Service Tuning' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(updateServiceTuning).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith('vrrpGarpCount must be at most 50');
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('renders read-only with no save button when the caller cannot edit', async () => {
    renderWithDhcp(
      <ZoneServiceTuningCard zoneId="z1" canEdit={false} />,
      fakeDhcpApi({ serviceTuning: vi.fn().mockResolvedValue(tuning) }),
    );

    expect(await screen.findByRole('spinbutton', { name: 'VRRP gratuitous ARP count' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save Service Tuning' })).not.toBeInTheDocument();
  });

  it('shows the failure copy and hides the sibling cards when the load fails', async () => {
    renderWithDhcp(
      <ZoneServiceTuningCard zoneId="z1" canEdit>
        <p>sibling</p>
      </ZoneServiceTuningCard>,
      fakeDhcpApi({ serviceTuning: vi.fn().mockRejectedValue({ status: 500 }) }),
    );

    expect(await screen.findByText('Failed to load service tuning. Try refreshing the page.')).toBeInTheDocument();
    expect(screen.queryByText('sibling')).not.toBeInTheDocument();
  });

  it('says permission denied instead of a load failure on a 403', async () => {
    renderWithDhcp(
      <ZoneServiceTuningCard zoneId="z1" canEdit={false} />,
      fakeDhcpApi({ serviceTuning: vi.fn().mockRejectedValue({ status: 403 }) }),
    );

    expect(await screen.findByText('Permission denied')).toBeInTheDocument();
    expect(screen.queryByText(/Failed to load/)).not.toBeInTheDocument();
  });

  it('renders the sibling cards under the form once loaded', async () => {
    renderWithDhcp(
      <ZoneServiceTuningCard zoneId="z1" canEdit>
        <p>sibling</p>
      </ZoneServiceTuningCard>,
      fakeDhcpApi({ serviceTuning: vi.fn().mockResolvedValue(tuning) }),
    );

    expect(await screen.findByText('sibling')).toBeInTheDocument();
  });
});
