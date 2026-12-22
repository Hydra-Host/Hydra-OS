// the change set bar shows the shared pending set and sends check, apply and discard with the version it read.
// the management routes and the toasts are stubs.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('~/lib/api', async () => ({ tsr: (await import('./management-fixture')).tsrStub }));

import type { PluginStatusRow } from '@repo/api-client';
import { toast } from 'sonner';

import { ChangeSetBar } from '../change-set-bar';
import { SPOKE_PARTS_NOTE } from '../spoke-parts-note';
import {
  CONFLICT_TEXT,
  PLUGIN_MANAGEMENT_KEY,
  PLUGIN_STATUS_KEY,
  PluginManagementProvider,
} from '../use-plugin-management';
import { api, MANAGEMENT, PENDING, resetApi, setManagement } from './management-fixture';
import { STATUS } from './status-fixture';

const WITH_PENDING = { ...MANAGEMENT, pending: PENDING };

function Harness({ initialOpen = false, rows = STATUS.plugins }: { initialOpen?: boolean; rows?: PluginStatusRow[] }) {
  const [open, setOpen] = useState(initialOpen);
  return (
    <PluginManagementProvider>
      <ChangeSetBar open={open} onOpenChange={setOpen} rows={rows} />
    </PluginManagementProvider>
  );
}

function barButton(name: string | RegExp): HTMLElement {
  const bar = screen.getByRole('region', { name: 'Pending plugin config changes', hidden: true });
  return within(bar).getByRole('button', { name, hidden: true });
}

beforeEach(() => {
  resetApi();
  vi.mocked(toast.error).mockReset();
  vi.mocked(toast.success).mockReset();
  setManagement(WITH_PENDING);
});

describe('ChangeSetBar', () => {
  it('renders nothing when management is off', () => {
    setManagement({ ...WITH_PENDING, management: 'off' });

    const { container } = render(<Harness />);

    expect(container).toBeEmptyDOMElement();
  });

  it('shows a viewer without the config write permission the set and its diff with no action', () => {
    setManagement({ ...WITH_PENDING, canWriteConfig: false, canWriteGrants: false });

    render(<Harness />);

    expect(screen.getByText('You do not have permission to change the plugin configuration.')).toBeInTheDocument();
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['2 pending changes']);

    fireEvent.click(barButton('2 pending changes'));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(2);
    expect(within(dialog).queryByRole('button', { name: /Check|Apply|Discard/ })).not.toBeInTheDocument();
    expect(within(dialog).getAllByRole('button', { name: 'Close' }).length).toBeGreaterThan(0);
  });

  it('says so when the hub does not return the management state', () => {
    api.management = { data: { status: 403, body: { message: 'Forbidden' } }, isError: false, isPending: false };

    render(<Harness />);

    expect(screen.getByText('Plugin management is not available')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('keeps the dialog closed for the next set after another operator removed the open one', () => {
    const { rerender } = render(<Harness />);
    fireEvent.click(barButton('2 pending changes'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    setManagement(MANAGEMENT);
    rerender(<Harness />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    setManagement(WITH_PENDING);
    rerender(<Harness />);

    expect(barButton('2 pending changes')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('opens the dialog for a set that arrives after the request to open it', () => {
    setManagement(MANAGEMENT);
    const { rerender } = render(<Harness initialOpen />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    setManagement(WITH_PENDING);
    rerender(<Harness initialOpen />);

    expect(screen.getByRole('dialog')).toHaveTextContent('Pending changes');
  });

  it('shows the pending count', () => {
    render(<Harness />);

    expect(barButton('2 pending changes')).toBeEnabled();
  });

  it('renders nothing with no pending set', () => {
    setManagement(MANAGEMENT);

    const { container } = render(<Harness />);

    expect(container).toBeEmptyDOMElement();
  });

  it('opens the diff with one line per change', () => {
    render(<Harness />);
    fireEvent.click(barButton('2 pending changes'));

    const dialog = screen.getByRole('dialog');
    const lines = within(within(dialog).getByRole('list', { name: 'Changes' })).getAllByRole('listitem');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toHaveTextContent('@acme/geocoder-a · setting · apiUrl');
    expect(lines[0]).toHaveTextContent('- "https://old.example"');
    expect(lines[0]).toHaveTextContent('+ "https://geo.example"');
    expect(lines[1]).toHaveTextContent('@acme/geocoder-b · enabled');
    expect(dialog).toHaveTextContent('Compared with revision 12. Edited by hydraos@hydraos.local.');
    expect(within(dialog).getByRole('button', { name: 'Apply as revision 13' })).toBeEnabled();
  });

  it('shows the check errors', async () => {
    api.check.mockResolvedValue({
      status: 200,
      body: { ok: false, errors: ['geocoder-b needs token'], warnings: [], version: 4 },
    });

    render(<Harness />);
    fireEvent.click(barButton('Check'));

    expect(await screen.findByText('geocoder-b needs token')).toBeInTheDocument();
    expect(screen.getByText('Check failed: the config does not pass the config checks.')).toBeInTheDocument();
    expect(api.check).toHaveBeenCalledWith({ body: {} });
  });

  it('shows a passed check with its warnings', async () => {
    api.check.mockResolvedValue({
      status: 200,
      body: { ok: true, errors: [], warnings: ['geocoder-c is not bound'], version: 4 },
    });

    render(<Harness />);
    fireEvent.click(barButton('Check'));

    expect(await screen.findByText('Check passed: the config passes the config checks.')).toBeInTheDocument();
    expect(screen.getByText('geocoder-c is not bound')).toBeInTheDocument();
    expect(barButton('Apply')).toBeEnabled();
  });

  it('disables Apply while a check fails', async () => {
    api.check.mockResolvedValue({
      status: 200,
      body: { ok: false, errors: ['geocoder-b needs token'], warnings: [], version: 4 },
    });

    render(<Harness />);
    expect(barButton('Apply')).toBeEnabled();
    fireEvent.click(barButton('Check'));
    await screen.findByText('geocoder-b needs token');

    expect(barButton('Apply')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Apply as revision 13' })).toBeDisabled();
    expect(screen.getAllByText('The check failed. Change the set, then check again.')).toHaveLength(2);
  });

  it('drops a failed check result when the set gets a newer version', async () => {
    api.check.mockResolvedValue({
      status: 200,
      body: { ok: false, errors: ['geocoder-b needs token'], warnings: [], version: 4 },
    });

    const { rerender } = render(<Harness />);
    fireEvent.click(barButton('Check'));
    await screen.findByText('geocoder-b needs token');
    expect(barButton('Apply')).toBeDisabled();

    setManagement({ ...WITH_PENDING, pending: { ...PENDING, version: 5 } });
    rerender(<Harness />);

    expect(screen.queryByText('The check failed. Change the set, then check again.')).not.toBeInTheDocument();
    expect(screen.queryByText('geocoder-b needs token')).not.toBeInTheDocument();
    expect(barButton('Apply')).toBeEnabled();
  });

  it('disables Apply for a pending set that changes nothing', () => {
    setManagement({ ...WITH_PENDING, pending: { ...PENDING, changes: [] } });

    render(<Harness initialOpen />);

    expect(barButton('Apply')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Apply as revision 13' })).toBeDisabled();
    expect(screen.getAllByText('There is nothing to apply. Discard the pending edits.')).toHaveLength(2);
    expect(api.check).not.toHaveBeenCalled();
    expect(api.apply).not.toHaveBeenCalled();
  });

  it('disables Apply with the reason when a grant change lacks the grants permission', () => {
    setManagement({
      ...MANAGEMENT,
      canWriteGrants: false,
      pending: { ...PENDING, changes: [{ area: 'grant', subject: 'geocoder-a', key: 'db:full', after: true }] },
    });

    render(<Harness />);

    expect(barButton('Apply')).toBeDisabled();
    expect(
      screen.getByText('This change set holds a grant change. Apply needs the permission plugin-grants:write.'),
    ).toBeInTheDocument();
  });

  it('sends no apply when the check that Apply runs first fails', async () => {
    api.check.mockResolvedValue({
      status: 200,
      body: { ok: false, errors: ['geocoder-b needs token'], warnings: [], version: 4 },
    });

    render(<Harness />);
    fireEvent.click(barButton('Apply'));

    expect(await within(screen.getByRole('dialog')).findByText('geocoder-b needs token')).toBeInTheDocument();
    expect(api.check).toHaveBeenCalledTimes(1);
    expect(api.apply).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('stops the first apply on warnings and applies on the next one', async () => {
    api.check.mockResolvedValue({
      status: 200,
      body: { ok: true, errors: [], warnings: ['geocoder-c is not bound'], version: 4 },
    });
    api.apply.mockResolvedValue({ status: 200, body: { ...MANAGEMENT, appliedRevision: 13, restartRequired: true } });

    render(<Harness />);
    fireEvent.click(barButton('Apply'));

    expect(await screen.findByText('Read the warnings, then select Apply to store the set.')).toBeInTheDocument();
    expect(screen.getByText('geocoder-c is not bound')).toBeInTheDocument();
    expect(api.apply).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Apply as revision 13' }));

    await waitFor(() => expect(api.apply).toHaveBeenCalledWith({ body: { version: 4 } }));
    expect(api.check).toHaveBeenCalledTimes(2);
  });

  it('applies the version it read after a passed check and names the new revision', async () => {
    api.check.mockResolvedValue({ status: 200, body: { ok: true, errors: [], warnings: [], version: 4 } });
    api.apply.mockResolvedValue({ status: 200, body: { ...MANAGEMENT, appliedRevision: 13, restartRequired: true } });

    render(<Harness />);
    fireEvent.click(barButton('Apply'));

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Stored as revision 13. Restart the hub to use it.'),
    );
    expect(api.check).toHaveBeenCalledWith({ body: {} });
    expect(api.apply).toHaveBeenCalledWith({ body: { version: 4 } });
    expect(api.invalidate).toHaveBeenCalledWith({ queryKey: PLUGIN_MANAGEMENT_KEY });
    expect(api.invalidate).toHaveBeenCalledWith({ queryKey: PLUGIN_STATUS_KEY });
  });

  it('names the size and the authors of the set before a discard and sends nothing on cancel', () => {
    render(<Harness />);
    fireEvent.click(barButton('2 pending changes'));
    fireEvent.click(screen.getByRole('button', { name: 'Discard all' }));

    const confirm = screen.getByRole('alertdialog');
    expect(confirm).toHaveTextContent('Discard 2 pending changes?');
    expect(confirm).toHaveTextContent('Edited by hydraos@hydraos.local.');
    expect(api.discard).not.toHaveBeenCalled();

    fireEvent.click(within(confirm).getByRole('button', { name: 'Keep the changes' }));

    expect(api.discard).not.toHaveBeenCalled();
  });

  it('discards the version it read after the confirmation', async () => {
    api.discard.mockResolvedValue({ status: 200, body: MANAGEMENT });

    render(<Harness />);
    fireEvent.click(barButton('2 pending changes'));
    fireEvent.click(screen.getByRole('button', { name: 'Discard all' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard the changes' }));

    await waitFor(() => expect(api.discard).toHaveBeenCalledWith({ body: { version: 4 } }));
    expect(api.discard).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('asks for a reload of the set on a 409', async () => {
    api.check.mockResolvedValue({ status: 200, body: { ok: true, errors: [], warnings: [], version: 4 } });
    api.apply.mockRejectedValue({ status: 409, body: { message: 'stale version' } });

    render(<Harness />);
    fireEvent.click(barButton('Apply'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(CONFLICT_TEXT));
    expect(api.invalidate).toHaveBeenCalledWith({ queryKey: PLUGIN_MANAGEMENT_KEY });
    expect(api.apply).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('shows the message of the hub for another refused write', async () => {
    api.check.mockResolvedValue({ status: 200, body: { ok: true, errors: [], warnings: [], version: 4 } });
    api.apply.mockRejectedValue({ status: 400, body: { message: 'The change set fails the check.' } });

    render(<Harness />);
    fireEvent.click(barButton('Apply'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('The change set fails the check.'));
  });

  it('states that the check covers the config only and never that the hub can boot', () => {
    render(<Harness initialOpen />);

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent(
      'The check covers the config only. Plugin migrations and plugin startup run at the next start of the hub.',
    );
    expect(dialog).not.toHaveTextContent(/can boot|cannot boot/);
  });

  it('keeps no check result that the hub ran on another version of the set', async () => {
    api.check.mockResolvedValue({
      status: 200,
      body: { ok: false, errors: ['geocoder-b needs token'], warnings: [], version: 5 },
    });

    render(<Harness />);
    fireEvent.click(barButton('Check'));

    await waitFor(() => expect(api.check).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('geocoder-b needs token')).not.toBeInTheDocument();
    expect(barButton('Apply')).toBeEnabled();
    await waitFor(() => expect(api.invalidate).toHaveBeenCalledWith({ queryKey: PLUGIN_MANAGEMENT_KEY }));
  });

  it('sends no apply when the check of another version passes', async () => {
    api.check.mockResolvedValue({ status: 200, body: { ok: true, errors: [], warnings: [], version: 5 } });

    render(<Harness />);
    fireEvent.click(barButton('Apply'));

    await waitFor(() => expect(api.check).toHaveBeenCalledTimes(1));
    expect(api.apply).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('stops the apply again when the latest check gives other warnings than the ones that were read', async () => {
    api.check.mockResolvedValueOnce({
      status: 200,
      body: { ok: true, errors: [], warnings: ['geocoder-c is not bound'], version: 4 },
    });
    api.check.mockResolvedValueOnce({
      status: 200,
      body: { ok: true, errors: [], warnings: ['geocoder-c is not bound', 'geocoder-d is not bound'], version: 4 },
    });
    api.check.mockResolvedValue({
      status: 200,
      body: { ok: true, errors: [], warnings: ['geocoder-d is not bound', 'geocoder-c is not bound'], version: 4 },
    });
    api.apply.mockResolvedValue({ status: 200, body: { ...MANAGEMENT, appliedRevision: 13, restartRequired: true } });

    render(<Harness />);
    fireEvent.click(barButton('Apply'));
    await screen.findByText('geocoder-c is not bound');

    fireEvent.click(screen.getByRole('button', { name: 'Apply as revision 13' }));
    await screen.findByText('geocoder-d is not bound');
    expect(api.apply).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Apply as revision 13' }));

    await waitFor(() => expect(api.apply).toHaveBeenCalledWith({ body: { version: 4 } }));
    expect(api.check).toHaveBeenCalledTimes(3);
  });

  describe('the note on the zone controller and agent parts', () => {
    const GEOCODER_A = '@acme/geocoder-a';
    const GEOCODER_B = '@acme/geocoder-b';

    function rowsWithParts(parts: Record<string, PluginStatusRow['spokeParts']>): PluginStatusRow[] {
      return STATUS.plugins.map((row) => ({ ...row, spokeParts: parts[row.package] ?? row.spokeParts }));
    }

    function openDialog(rows: PluginStatusRow[]) {
      render(<Harness rows={rows} />);
      fireEvent.click(barButton('2 pending changes'));
      return screen.getByRole('dialog');
    }

    it('follows the pending switch of a plugin with a zone controller part', () => {
      const dialog = openDialog(rowsWithParts({ [GEOCODER_B]: { zoneController: true, agent: false } }));

      expect(within(dialog).getAllByText(SPOKE_PARTS_NOTE)).toHaveLength(1);
      const change = within(dialog)
        .getAllByRole('listitem')
        .find((item) => item.textContent?.includes(`${GEOCODER_B} · enabled`));
      expect(change).toHaveTextContent(SPOKE_PARTS_NOTE);
    });

    it('follows the pending switch of a plugin with an agent part', () => {
      const dialog = openDialog(rowsWithParts({ [GEOCODER_B]: { zoneController: false, agent: true } }));

      expect(within(dialog).getAllByText(SPOKE_PARTS_NOTE)).toHaveLength(1);
    });

    it('is absent for a plugin that has only a hub part', () => {
      const dialog = openDialog(STATUS.plugins);

      expect(within(dialog).queryByText(SPOKE_PARTS_NOTE)).not.toBeInTheDocument();
    });

    it('is absent for a pending setting of a plugin that has a zone controller part', () => {
      const dialog = openDialog(rowsWithParts({ [GEOCODER_A]: { zoneController: true, agent: true } }));

      expect(within(dialog).queryByText(SPOKE_PARTS_NOTE)).not.toBeInTheDocument();
    });
  });
});
