// Proves the card offers Save, Add zone controller and Clear for a prefix with a zone, and keeps both edits local until Save.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PrefixVrrpVipCard } from '../prefix-vrrp-vip-card';

afterEach(cleanup);

const bindings = [{ bridgeId: 'zc-1', iface: 'eth0' }];

const renderCard = (hasZone = true, handlers: { onSave?: () => Promise<void>; onClear?: () => Promise<void> } = {}) => {
  const onClear = vi.fn(handlers.onClear ?? (() => Promise.resolve()));
  const onSave = vi.fn(handlers.onSave ?? (() => Promise.resolve()));
  render(
    <PrefixVrrpVipCard
      hasZone={hasZone}
      currentVrrpVipId="ip-1"
      ipOptions={[{ label: '10.0.0.5', value: 'ip-1' }]}
      zctrls={[
        { id: 'zc-1', name: 'zc-a', interfaces: [{ name: 'eth0', ip: null }] },
        { id: 'zc-2', name: 'zc-b', interfaces: [{ name: 'eth1', ip: null }] },
      ]}
      bindings={bindings}
      pending={false}
      onSave={onSave}
      onClear={onClear}
    />,
  );
  return { onSave, onClear };
};

describe('PrefixVrrpVipCard', () => {
  it('offers Save, Add zone controller and Clear', () => {
    renderCard();

    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Add zone controller/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Clear' })).toBeTruthy();
  });

  it('saves a binding removal only when Save is pressed', async () => {
    const { onSave } = renderCard();

    fireEvent.click(screen.getByRole('button', { name: 'Remove zone controller binding' }));
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ vrrpVipId: 'ip-1', bindings: [] }));
  });

  it('absorbs a rejected save and keeps the edit for another try', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const { onSave } = renderCard(true, { onSave: () => Promise.reject({ status: 400, body: { message: 'no' } }) });

    fireEvent.click(screen.getByRole('button', { name: 'Remove zone controller binding' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));

    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Remove zone controller binding' })).toBeNull();
  });

  it('keeps the form when a clear is rejected', async () => {
    const { onClear } = renderCard(true, { onClear: () => Promise.reject({ status: 403, body: { message: 'no' } }) });

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(onClear).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(screen.getByRole('button', { name: 'Remove zone controller binding' })).toBeTruthy();
  });

  it('disables Add zone controller for a prefix without a zone', () => {
    renderCard(false);

    expect((screen.getByRole('button', { name: /Add zone controller/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});
