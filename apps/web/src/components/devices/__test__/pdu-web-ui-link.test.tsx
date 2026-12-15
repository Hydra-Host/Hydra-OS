// Only a PDU marked switchable links its primary IPv4 to its own web UI; every other case keeps the IP address page link.
import type { Pdu } from '@repo/api-client';
import { pduWebUiUrl } from '@repo/utils';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { AddressChip } from '~/components/summary-chips';
import { PrimaryIpFacts } from '../device-chips';
import { CDU_ROLE, PDU_ROLE, ROUTER_ROLE, SWITCH_ROLE } from '../device-roles';

window.scrollTo = vi.fn();

const IP_ID = '5b0e3c1a-7d2f-4e8a-9c6b-1a2b3c4d5e6f';
const primaryIp4 = { id: IP_ID, address: '10.4.0.17/16', vrf: null, zone: null };
const pdu = (switchable: Pdu['switchable']) => ({ switchable, primaryIp4 });

async function renderInRouter(node: ReactNode) {
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <>{node}</> }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  render(<RouterProvider router={router} />);
  return screen.findByRole('link', { name: /10\.4\.0\.17/ });
}

describe('PDU web UI link', () => {
  it('points a switchable PDU at https on its address without the prefix length', () => {
    expect(pduWebUiUrl(pdu(true))).toBe('https://10.4.0.17');
    expect(PDU_ROLE.webUiUrl).toBe(pduWebUiUrl);
  });

  it.each([[false], [null]])('gives no web UI for switchable=%s', (switchable) => {
    expect(pduWebUiUrl(pdu(switchable))).toBeNull();
  });

  it('gives no web UI to a switchable PDU without a primary IPv4', () => {
    expect(pduWebUiUrl({ switchable: true, primaryIp4: null })).toBeNull();
  });

  it('leaves every other role on the IP address page', () => {
    for (const role of [SWITCH_ROLE, ROUTER_ROLE, CDU_ROLE]) expect(role).not.toHaveProperty('webUiUrl');
  });

  it('renders the list and overview chip of a switchable PDU as a new-tab link to the web UI', async () => {
    const link = await renderInRouter(<AddressChip summary={primaryIp4} webUiUrl={pduWebUiUrl(pdu(true))} />);

    expect(link).toHaveAttribute('href', 'https://10.4.0.17');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it.each([[false], [null]])('renders the chip of a PDU with switchable=%s as the plain address', async (switchable) => {
    const link = await renderInRouter(<AddressChip summary={primaryIp4} webUiUrl={pduWebUiUrl(pdu(switchable))} />);

    expect(link).toHaveAttribute('href', `/ipam/ip-addresses/${IP_ID}`);
    expect(link).not.toHaveAttribute('target');
  });

  it('renders the header fact of a switchable PDU as a new-tab link to the web UI', async () => {
    const device = { primaryIp4, oobIp: null };
    const link = await renderInRouter(<PrimaryIpFacts device={device} webUiUrl={pduWebUiUrl(pdu(true))} />);

    expect(link).toHaveAttribute('href', 'https://10.4.0.17');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it.each([[false], [null]])('renders the header fact of a PDU with switchable=%s as the plain address', async (switchable) => {
    const device = { primaryIp4, oobIp: null };
    const link = await renderInRouter(<PrimaryIpFacts device={device} webUiUrl={pduWebUiUrl(pdu(switchable))} />);

    expect(link).toHaveAttribute('href', `/ipam/ip-addresses/${IP_ID}`);
    expect(link).not.toHaveAttribute('target');
  });
});
