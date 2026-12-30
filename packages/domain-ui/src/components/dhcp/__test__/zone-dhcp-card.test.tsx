import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ZoneDhcpPrefixSummary } from '@repo/api-client';

import { ZoneDhcpCard } from '../zone-dhcp-card';
import { authoritativeConfig, fakeDhcpApi, renderWithDhcp } from './fake-dhcp-api';

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

vi.mock('sonner', () => ({ toast }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));

const PREFIX_ID = '22222222-2222-4222-8222-222222222222';

const summary = (over: Partial<ZoneDhcpPrefixSummary> = {}): ZoneDhcpPrefixSummary => ({
  prefixId: PREFIX_ID,
  cidr: '10.0.0.0/24',
  role: 'PRIMARY',
  dhcpMode: null,
  dhcpEligible: true,
  ...over,
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ZoneDhcpCard', () => {
  it('lists the zone prefixes with a link to each detail page', async () => {
    renderWithDhcp(
      <ZoneDhcpCard zoneId="z1" canEdit />,
      fakeDhcpApi({ zonePrefixes: vi.fn().mockResolvedValue([summary({ dhcpMode: 'AUTHORITATIVE' })]) }),
    );

    expect(await screen.findByRole('link', { name: '10.0.0.0/24' })).toHaveAttribute(
      'href',
      `/zones/z1/dhcp/${PREFIX_ID}`,
    );
    expect(screen.getByText('AUTHORITATIVE')).toBeInTheDocument();
  });

  it('shows the empty state when the zone has no prefixes', async () => {
    renderWithDhcp(<ZoneDhcpCard zoneId="z1" canEdit />, fakeDhcpApi({ zonePrefixes: vi.fn().mockResolvedValue([]) }));

    expect(await screen.findByText(/No prefixes assigned to this zone/)).toBeInTheDocument();
  });

  it('shows the failure copy instead of the empty state when the load fails', async () => {
    renderWithDhcp(
      <ZoneDhcpCard zoneId="z1" canEdit />,
      fakeDhcpApi({ zonePrefixes: vi.fn().mockRejectedValue({ status: 500 }) }),
    );

    expect(await screen.findByText('Failed to load DHCP prefixes. Try refreshing the page.')).toBeInTheDocument();
    expect(screen.queryByText(/No prefixes assigned/)).not.toBeInTheDocument();
  });

  it('says permission denied instead of a load failure on a 403', async () => {
    renderWithDhcp(
      <ZoneDhcpCard zoneId="z1" canEdit={false} />,
      fakeDhcpApi({ zonePrefixes: vi.fn().mockRejectedValue({ status: 403 }) }),
    );

    expect(await screen.findByText('Permission denied')).toBeInTheDocument();
    expect(screen.queryByText(/Failed to load/)).not.toBeInTheDocument();
  });

  it('renders the prefix as plain text when the app has no detail page for it', async () => {
    const api = fakeDhcpApi({ zonePrefixes: vi.fn().mockResolvedValue([summary()]) });
    api.hrefs.prefixDhcp = () => null;
    renderWithDhcp(<ZoneDhcpCard zoneId="z1" canEdit />, api);

    expect(await screen.findByText('10.0.0.0/24')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('enables by reading the full config and writing it back with the mode flipped', async () => {
    const prefixConfig = vi
      .fn()
      .mockResolvedValue({ ...authoritativeConfig, dhcpMode: 'OFF', dhcpLeaseTtlSeconds: 900 });
    const updatePrefixConfig = vi.fn().mockResolvedValue(authoritativeConfig);
    renderWithDhcp(
      <ZoneDhcpCard zoneId="z1" canEdit />,
      fakeDhcpApi({
        zonePrefixes: vi.fn().mockResolvedValue([summary({ dhcpMode: 'OFF' })]),
        prefixConfig,
        updatePrefixConfig,
      }),
    );

    fireEvent.click(await screen.findByRole('switch'));

    await waitFor(() => expect(updatePrefixConfig).toHaveBeenCalledOnce());
    expect(prefixConfig).toHaveBeenCalledWith(PREFIX_ID);
    expect(updatePrefixConfig).toHaveBeenCalledWith(
      PREFIX_ID,
      expect.objectContaining({ dhcpMode: 'AUTHORITATIVE', dhcpLeaseTtlSeconds: 900 }),
    );
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('DHCP enabled for 10.0.0.0/24'));
  });

  it('never clobbers a stored PROXY config when enabling from a stale summary', async () => {
    const updatePrefixConfig = vi.fn().mockResolvedValue(authoritativeConfig);
    renderWithDhcp(
      <ZoneDhcpCard zoneId="z1" canEdit />,
      fakeDhcpApi({
        zonePrefixes: vi.fn().mockResolvedValue([summary({ dhcpMode: null })]),
        prefixConfig: vi.fn().mockResolvedValue({ ...authoritativeConfig, dhcpMode: 'PROXY' }),
        updatePrefixConfig,
      }),
    );

    fireEvent.click(await screen.findByRole('switch'));

    await waitFor(() => expect(updatePrefixConfig).toHaveBeenCalledOnce());
    expect(updatePrefixConfig).toHaveBeenCalledWith(PREFIX_ID, expect.objectContaining({ dhcpMode: 'PROXY' }));
  });

  it('disables by writing OFF', async () => {
    const updatePrefixConfig = vi.fn().mockResolvedValue(authoritativeConfig);
    renderWithDhcp(
      <ZoneDhcpCard zoneId="z1" canEdit />,
      fakeDhcpApi({
        zonePrefixes: vi.fn().mockResolvedValue([summary({ dhcpMode: 'AUTHORITATIVE' })]),
        prefixConfig: vi.fn().mockResolvedValue(authoritativeConfig),
        updatePrefixConfig,
      }),
    );

    fireEvent.click(await screen.findByRole('switch'));

    await waitFor(() =>
      expect(updatePrefixConfig).toHaveBeenCalledWith(PREFIX_ID, expect.objectContaining({ dhcpMode: 'OFF' })),
    );
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('DHCP disabled for 10.0.0.0/24'));
  });

  it('writes nothing and reports the failure when the config read fails', async () => {
    const updatePrefixConfig = vi.fn();
    renderWithDhcp(
      <ZoneDhcpCard zoneId="z1" canEdit />,
      fakeDhcpApi({
        zonePrefixes: vi.fn().mockResolvedValue([summary({ dhcpMode: 'AUTHORITATIVE' })]),
        prefixConfig: vi.fn().mockRejectedValue({ status: 500 }),
        updatePrefixConfig,
      }),
    );

    fireEvent.click(await screen.findByRole('switch'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to read DHCP config for this prefix.'));
    expect(updatePrefixConfig).not.toHaveBeenCalled();
  });

  it('reports the failure when the write fails', async () => {
    renderWithDhcp(
      <ZoneDhcpCard zoneId="z1" canEdit />,
      fakeDhcpApi({
        zonePrefixes: vi.fn().mockResolvedValue([summary({ dhcpMode: 'AUTHORITATIVE' })]),
        prefixConfig: vi.fn().mockResolvedValue(authoritativeConfig),
        updatePrefixConfig: vi.fn().mockRejectedValue({ status: 400 }),
      }),
    );

    fireEvent.click(await screen.findByRole('switch'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to update DHCP mode.'));
  });

  it('keeps the switch disabled for an ineligible prefix that is off', async () => {
    renderWithDhcp(
      <ZoneDhcpCard zoneId="z1" canEdit />,
      fakeDhcpApi({ zonePrefixes: vi.fn().mockResolvedValue([summary({ dhcpEligible: false })]) }),
    );

    expect(await screen.findByRole('switch')).toHaveAttribute('aria-disabled', 'true');
  });

  it('leaves an ineligible prefix that is on interactive so it can be turned off', async () => {
    renderWithDhcp(
      <ZoneDhcpCard zoneId="z1" canEdit />,
      fakeDhcpApi({
        zonePrefixes: vi.fn().mockResolvedValue([summary({ dhcpEligible: false, dhcpMode: 'AUTHORITATIVE' })]),
      }),
    );

    expect(await screen.findByRole('switch')).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('disables the switch when the caller cannot edit', async () => {
    renderWithDhcp(
      <ZoneDhcpCard zoneId="z1" canEdit={false} />,
      fakeDhcpApi({ zonePrefixes: vi.fn().mockResolvedValue([summary({ dhcpMode: 'AUTHORITATIVE' })]) }),
    );

    expect(await screen.findByRole('switch')).toHaveAttribute('aria-disabled', 'true');
  });
});
