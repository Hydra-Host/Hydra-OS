import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { toastSuccess } = vi.hoisted(() => ({ toastSuccess: vi.fn() }));

vi.mock('sonner', () => ({ toast: { success: toastSuccess } }));

import { ZoneSnmpCredentialsCard, type ZoneSnmpDefaultResult } from '../zone-snmp-credentials-card';

const onApply = vi.fn<(body: unknown) => Promise<ZoneSnmpDefaultResult>>();

async function applyV3Credentials() {
  render(<ZoneSnmpCredentialsCard onApply={onApply} />);
  fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'monitor' } });
  fireEvent.change(screen.getByLabelText('Auth passphrase'), { target: { value: 'auth-pass' } });
  fireEvent.change(screen.getByLabelText('Privacy passphrase'), { target: { value: 'priv-pass' } });
  fireEvent.click(screen.getByRole('button', { name: 'Apply to all PDUs' }));
  await waitFor(() => expect(onApply).toHaveBeenCalledOnce());
}

describe('ZoneSnmpCredentialsCard', () => {
  beforeEach(() => {
    onApply.mockReset();
    toastSuccess.mockReset();
  });

  it('applies the credentials as the default for the chosen roles', async () => {
    onApply.mockResolvedValue({ ok: true, usingDefault: 3 });
    await applyV3Credentials();

    expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ roles: ['PDU'] }));
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(
        'Saved the zone default; 3 devices without their own credentials use it',
      ),
    );
  });

  it('refuses a username with expansion markers before calling the hub', async () => {
    render(<ZoneSnmpCredentialsCard onApply={onApply} />);
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'a@{b}' } });
    fireEvent.change(screen.getByLabelText('Auth passphrase'), { target: { value: 'auth-pass' } });
    fireEvent.change(screen.getByLabelText('Privacy passphrase'), { target: { value: 'priv-pass' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply to all PDUs' }));

    expect(await screen.findByText('Must not contain @{')).toBeTruthy();
    expect(onApply).not.toHaveBeenCalled();
  });

  it('refuses a v2c community with expansion markers before calling the hub', async () => {
    render(<ZoneSnmpCredentialsCard onApply={onApply} />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Version' }));
    const option = await screen.findByRole('option', { name: 'SNMP v2c' });
    fireEvent.pointerDown(option);
    fireEvent.pointerUp(option);
    fireEvent.click(option);
    fireEvent.change(await screen.findByLabelText('Community'), { target: { value: 'a@{b}' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply to all PDUs' }));

    expect(await screen.findByText('Must not contain @{')).toBeTruthy();
    expect(onApply).not.toHaveBeenCalled();
  });

  it('passes a username containing a dollar sign to the hub unchanged', async () => {
    onApply.mockResolvedValue({ ok: true, usingDefault: 1 });
    render(<ZoneSnmpCredentialsCard onApply={onApply} />);
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'pa$user' } });
    fireEvent.change(screen.getByLabelText('Auth passphrase'), { target: { value: 'auth-pass' } });
    fireEvent.change(screen.getByLabelText('Privacy passphrase'), { target: { value: 'priv-pass' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply to all PDUs' }));

    await waitFor(() => expect(onApply).toHaveBeenCalledOnce());
    expect(onApply).toHaveBeenCalledWith(
      expect.objectContaining({ credentials: expect.objectContaining({ secret: expect.objectContaining({ user: 'pa$user' }) }) }),
    );
    expect(screen.queryByText('Must not contain @{')).toBeNull();
  });

  it('passes a v2c community containing a dollar sign to the hub unchanged', async () => {
    onApply.mockResolvedValue({ ok: true, usingDefault: 1 });
    render(<ZoneSnmpCredentialsCard onApply={onApply} />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Version' }));
    const option = await screen.findByRole('option', { name: 'SNMP v2c' });
    fireEvent.pointerDown(option);
    fireEvent.pointerUp(option);
    fireEvent.click(option);
    fireEvent.change(await screen.findByLabelText('Community'), { target: { value: 'Pa$$w0rd' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply to all PDUs' }));

    await waitFor(() => expect(onApply).toHaveBeenCalledOnce());
    expect(onApply).toHaveBeenCalledWith(
      expect.objectContaining({ credentials: expect.objectContaining({ secret: { community: 'Pa$$w0rd' } }) }),
    );
    expect(screen.queryByText('Must not contain @{')).toBeNull();
  });

  it('still confirms the save when no device without its own credentials matched, since the default covers later devices', async () => {
    onApply.mockResolvedValue({ ok: true, usingDefault: 0 });
    await applyV3Credentials();

    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(
        'Saved the zone default; every matching device has its own credentials or none exist yet',
      ),
    );
  });

  it('confirms a save whose device count the app cannot report', async () => {
    onApply.mockResolvedValue({ ok: true, usingDefault: null });
    await applyV3Credentials();

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Saved the zone default'));
  });

  it('says so when a default was stored before another failed, instead of reporting a plain failure', async () => {
    onApply.mockResolvedValue({ ok: false, status: 500, partlySaved: true });
    await applyV3Credentials();

    expect(
      await screen.findByText('At least one default was saved before another failed. Apply again to save all of them.'),
    ).toBeInTheDocument();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('shows a failure when the save call itself throws, so the form never just stops with no message', async () => {
    onApply.mockRejectedValue(new Error('network down'));
    await applyV3Credentials();

    expect(await screen.findByText('Failed to save the credentials.')).toBeInTheDocument();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('says why the default cannot be stored when the zone has no enrolled zone controller key', async () => {
    onApply.mockResolvedValue({ ok: false, status: 409 });
    await applyV3Credentials();

    expect(
      await screen.findByText('This zone has no enrolled zone controller key yet, so its SNMP default cannot be stored.'),
    ).toBeInTheDocument();
    expect(toastSuccess).not.toHaveBeenCalled();
  });
});
