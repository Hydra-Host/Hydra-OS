// a card the customer cannot rent offers no CTA of its own — only the plugin slot, which is what
// carries lead capture. a bare "Reserve" button there would be a primary-styled no-op.
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PluginRegistry } from '~/plugin-host/registry';

const registry: PluginRegistry = {
  slots: new Map(),
  routes: new Map(),
  publicRoutes: [],
};

vi.mock('~/plugin-host/plugin-registry-provider', () => ({
  usePluginRegistry: () => registry,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
}));

const { PrivateCategoryItemCard } = await import('../category-item-card');

function Cta() {
  return <button type="button">Talk to sales</button>;
}

const rentable = {
  id: 'dev-1',
  name: 'sim-conserver-1',
  status: 'on demand',
  inInventory: true,
  priceAmount: 12_500,
  primaryIP4: '10.0.0.1',
  interruptibleOnly: false,
  isInterruptibleDeployment: false,
  isTeeCapable: false,
  vpcCapable: false,
};

afterEach(() => {
  registry.slots.clear();
});

describe('PrivateCategoryItemCard', () => {
  it('renders no Reserve button on a card that cannot be rented', () => {
    render(<PrivateCategoryItemCard {...rentable} status="rented" />);

    expect(screen.queryByRole('button', { name: 'Reserve' })).toBeNull();
    expect(screen.queryByText('Reserve')).toBeNull();
  });

  it('still renders the inventory-item-cta plugin slot on a card that cannot be rented', () => {
    registry.slots.set('inventory-item-cta', [{ pluginId: 'hubspot-leads', contribution: { component: Cta } }]);

    render(<PrivateCategoryItemCard {...rentable} status="rented" />);

    expect(screen.getByRole('button', { name: 'Talk to sales' })).toBeInTheDocument();
    expect(screen.queryByText('Reserve')).toBeNull();
  });

  it('keeps the Rent Now action on a rentable card', () => {
    render(<PrivateCategoryItemCard {...rentable} />);

    expect(screen.getByRole('link', { name: 'Rent Now' })).toHaveAttribute('href', '/inventory/$deviceId');
    expect(screen.queryByText('Reserve')).toBeNull();
  });
});
