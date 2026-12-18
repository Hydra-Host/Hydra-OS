// Proves the card keeps Save and Add zone controller by default and drops them, but not Clear, when a read-only note is given.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PrefixVrrpVipCard } from '../prefix-vrrp-vip-card';

afterEach(cleanup);

const renderCard = (readOnlyNote?: string, bindings = [{ bridgeId: 'zc-1', iface: 'eth0' }]) =>
  render(
    <PrefixVrrpVipCard
      hasZone
      currentVrrpVipId="ip-1"
      ipOptions={[{ label: '10.0.0.5', value: 'ip-1' }]}
      zctrls={[{ id: 'zc-1', name: 'zc-a', interfaces: [{ name: 'eth0', ip: null }] }]}
      bindings={bindings}
      pending={false}
      readOnlyNote={readOnlyNote}
      onSave={vi.fn()}
      onClear={vi.fn()}
    />,
  );

describe('PrefixVrrpVipCard', () => {
  it('offers Save and Add zone controller by default', () => {
    renderCard();

    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Add zone controller/ })).toBeTruthy();
  });

  it('shows the note and keeps Clear when read-only', () => {
    renderCard('Managed elsewhere.');

    expect(screen.getByText('Managed elsewhere.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Add zone controller/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Clear' })).toBeTruthy();
  });

  it('does not tell the user to add a zone controller when read-only and unbound', () => {
    renderCard('Managed elsewhere.', []);

    expect(screen.getByText('No zone controllers bound yet.')).toBeTruthy();
    expect(screen.queryByText(/add one to advertise/)).toBeNull();
  });
});
