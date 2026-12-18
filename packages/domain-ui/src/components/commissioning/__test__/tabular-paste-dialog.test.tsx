// proves the paste dialog tells the operator how many servers the pasted rows determined before anything is
// written, and hands exactly those values to the page. setup: two scanned devices, a sheet that names one.
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { ScannedDevice } from '@repo/api-client';

import { EMPTY_CREDS } from '../model';
import { TabularPasteDialog } from '../tabular-paste-dialog';

const base: ScannedDevice = {
  id: null,
  bmcMac: '',
  bmcIp: '10.0.0.11',
  nicMac: '',
  nicIp: '',
  hasIpmi: true,
  hasRedfish: true,
  serial: '',
  boardSerial: '',
  chassisSerial: '',
  manufacturer: '',
  enriched: false,
  enrichmentRead: 'ok',
  commissioningStatus: 'Detected',
};
const devices = [base, { ...base, bmcIp: '10.0.0.12' }];

function renderDialog() {
  const onApply = vi.fn();
  const onOpenChange = vi.fn();
  render(
    <TabularPasteDialog
      open
      onOpenChange={onOpenChange}
      devices={devices}
      getCreds={() => EMPTY_CREDS}
      onApply={onApply}
    />,
  );
  return { onApply, onOpenChange };
}

describe('TabularPasteDialog', () => {
  it('reports the servers determined from the pasted rows and applies them on confirm', async () => {
    const { onApply, onOpenChange } = renderDialog();

    fireEvent.change(screen.getByLabelText('Spreadsheet rows'), {
      target: { value: 'BMC IP\tUsername\tPassword\n10.0.0.11\troot\tone\n10.0.0.50\troot\tfifty' },
    });

    expect(await screen.findByText('Columns found:')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'BMC IP from "BMC IP"',
      'Username from "Username"',
      'Password from "Password"',
    ]);
    expect(screen.getByText('Parsed 2 servers, 1 matched to a detected device')).toBeInTheDocument();
    expect(screen.getByText('Details determined for 1 server')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Fill 1 server' }));

    await waitFor(() =>
      expect(onApply).toHaveBeenCalledWith({ '10.0.0.11': { bmcUsername: 'root', bmcPassword: 'one' } }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('warns that the login columns are a guess when the sheet has no titles', async () => {
    renderDialog();

    fireEvent.change(screen.getByLabelText('Spreadsheet rows'), { target: { value: '10.0.0.11\troot\tone' } });

    expect(
      await screen.findByText('Guessed without a title: Username, Password. Check the columns before filling.'),
    ).toBeInTheDocument();
  });

  it('says when a pasted BMC MAC is not a MAC address instead of filling part of it', async () => {
    renderDialog();

    fireEvent.change(screen.getByLabelText('Spreadsheet rows'), {
      target: { value: 'Bmc Mac\tBmc ip\nAA:BB:CC:DD:EE:FF:00\t10.0.0.11\nAA:BB:CC:DD:EE:01\t10.0.0.12' },
    });

    expect(await screen.findByText('1 BMC MAC value skipped: not a MAC address of six octets.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Fill 1 server' })).toBeEnabled();
  });

  it('offers nothing to apply when no row names a detected server', async () => {
    renderDialog();

    fireEvent.change(screen.getByLabelText('Spreadsheet rows'), {
      target: { value: 'BMC IP\tUsername\tPassword\n10.0.0.50\troot\tfifty' },
    });

    expect(await screen.findByText('Parsed 1 server, 0 matched to a detected device')).toBeInTheDocument();
    expect(screen.getByText('No row names a detected server by its BMC IP, BMC MAC or serial')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Fill 0 servers' })).toBeDisabled();
  });
});
