// the history tab lists the applied revisions and prepares a rollback as a pending change.
// the management routes and the toasts are stubs.
import { formatShortDateTime } from '@repo/utils';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('~/lib/api', async () => ({ tsr: (await import('./management-fixture')).tsrStub }));

import { toast } from 'sonner';

import { HistoryTab } from '../history-tab';
import { CONFLICT_TEXT, PLUGIN_MANAGEMENT_KEY, PluginManagementProvider } from '../use-plugin-management';
import { api, MANAGEMENT, PENDING, resetApi, REVISIONS, setManagement, setRevisions } from './management-fixture';

const PROCESS = { hostname: 'hub-1', revision: 12, lastSeenAt: '2026-12-10T14:05:00.000Z' };

function renderTab() {
  const onRollbackPrepared = vi.fn();
  render(
    <PluginManagementProvider>
      <HistoryTab onRollbackPrepared={onRollbackPrepared} />
    </PluginManagementProvider>,
  );
  return onRollbackPrepared;
}

function revisionRow(number: number): HTMLElement {
  const row = screen
    .getAllByRole('row')
    .find((candidate) => within(candidate).queryAllByRole('cell')[0]?.textContent === String(number));
  if (!row) throw new Error(`no row shows revision ${number}`);
  return row;
}

beforeEach(() => {
  resetApi();
  vi.mocked(toast.error).mockReset();
  vi.mocked(toast.info).mockReset();
});

describe('HistoryTab', () => {
  it('lists revisions newest first', () => {
    renderTab();

    const rows = screen.getAllByRole('row').slice(1);
    expect(rows.map((row) => within(row).getAllByRole('cell')[0]?.textContent)).toEqual(['12', '11']);
    expect(revisionRow(12)).toHaveTextContent('hydraos@hydraos.local');
    expect(within(revisionRow(12)).getByRole('time')).toHaveAttribute('datetime', '2026-12-10T14:02:00.000Z');
    expect(within(revisionRow(12)).getAllByRole('cell')[3]).toHaveTextContent('2');
    expect(revisionRow(11)).toHaveTextContent('unknown');
  });

  it('shows a short applied time and keeps the full time in the title', () => {
    renderTab();

    const time = within(revisionRow(12)).getByRole('time');
    expect(time).toHaveTextContent(formatShortDateTime('2026-12-10T14:02:00.000Z'));
    expect(time).toHaveAttribute('title', '2026-12-10T14:02:00.000Z');
  });

  it('keeps the full author in the title of its cell', () => {
    renderTab();

    expect(within(revisionRow(12)).getAllByRole('cell')[1]).toHaveAttribute('title', 'hydraos@hydraos.local');
    expect(within(revisionRow(11)).getAllByRole('cell')[1]).toHaveAttribute('title', 'unknown');
  });

  it('the rollback button reads Roll back and names its revision for assistive technology', () => {
    renderTab();

    expect(screen.getByRole('button', { name: 'Roll back to revision 11' })).toHaveTextContent(/^Roll back$/);
  });

  it('marks the revision that waits for a restart', () => {
    setManagement({ ...MANAGEMENT, bootedRevision: 11, restartRequired: true });

    renderTab();

    expect(revisionRow(12)).toHaveTextContent('Waits for restart');
    expect(revisionRow(11)).not.toHaveTextContent('Waits for restart');
    expect(within(revisionRow(12)).queryByRole('button')).not.toBeInTheDocument();
  });

  it('shows how many live processes run each revision', () => {
    setManagement({
      ...MANAGEMENT,
      processes: [
        { hostname: 'hub-1', revision: 11, lastSeenAt: '2026-12-10T14:05:00.000Z' },
        { hostname: 'hub-2', revision: 11, lastSeenAt: '2026-12-10T14:05:00.000Z' },
        { hostname: 'hub-3', revision: 12, lastSeenAt: '2026-12-10T14:05:00.000Z' },
      ],
    });

    renderTab();

    expect(revisionRow(11)).toHaveTextContent('2 of 3');
    expect(revisionRow(12)).toHaveTextContent('1 of 3');
  });

  it('says that no hub process reports and keeps the restart mark with an empty process list', () => {
    setManagement({ ...MANAGEMENT, processes: [] });

    renderTab();

    expect(within(revisionRow(12)).getAllByRole('cell')[4]).toHaveTextContent('No hub process reports yet.');
    expect(revisionRow(12)).toHaveTextContent('Waits for restart');
    expect(revisionRow(12)).not.toHaveTextContent('0 of 0');
    expect(within(revisionRow(11)).getAllByRole('cell')[4]).toHaveTextContent('—');
  });

  it('keeps the restart mark while the one live process runs the old revision', () => {
    setManagement({ ...MANAGEMENT, processes: [{ ...PROCESS, revision: 11 }] });

    renderTab();

    expect(revisionRow(12)).toHaveTextContent('0 of 1');
    expect(revisionRow(12)).toHaveTextContent('Waits for restart');
    expect(revisionRow(11)).toHaveTextContent('1 of 1');
  });

  it('marks the revision as applied when one live process runs it', () => {
    setManagement({ ...MANAGEMENT, processes: [PROCESS] });

    renderTab();

    expect(revisionRow(12)).toHaveTextContent('1 of 1');
    expect(revisionRow(12)).toHaveTextContent('Applied');
    expect(revisionRow(12)).not.toHaveTextContent('Waits for restart');
  });

  it('marks the applied revision as applied in recovery mode, where a restart cannot load it', () => {
    setManagement({
      ...MANAGEMENT,
      recovery: 11,
      bootedRevision: 11,
      restartRequired: false,
      processes: [{ ...PROCESS, revision: 11 }],
    });

    renderTab();

    expect(revisionRow(12)).toHaveTextContent('Applied');
    expect(revisionRow(12)).not.toHaveTextContent('Waits for restart');
    expect(revisionRow(12)).toHaveTextContent('0 of 1');
  });

  it('keeps the restart mark while one of several live processes runs another revision', () => {
    setManagement({
      ...MANAGEMENT,
      processes: [
        { hostname: 'hub-1', revision: 12, lastSeenAt: '2026-12-10T14:05:00.000Z' },
        { hostname: 'hub-2', revision: 11, lastSeenAt: '2026-12-10T14:05:00.000Z' },
      ],
    });

    renderTab();

    expect(revisionRow(12)).toHaveTextContent('1 of 2');
    expect(revisionRow(12)).toHaveTextContent('Waits for restart');
  });

  it('marks the revision as applied when every live process runs it', () => {
    setManagement({
      ...MANAGEMENT,
      processes: [
        { hostname: 'hub-1', revision: 12, lastSeenAt: '2026-12-10T14:05:00.000Z' },
        { hostname: 'hub-2', revision: 12, lastSeenAt: '2026-12-10T14:05:00.000Z' },
      ],
    });

    renderTab();

    expect(revisionRow(12)).toHaveTextContent('2 of 2');
    expect(revisionRow(12)).toHaveTextContent('Applied');
  });

  it('rollback asks for confirmation and calls the route', async () => {
    api.rollback.mockResolvedValue({ status: 200, body: { ...MANAGEMENT, pending: PENDING } });
    setManagement({ ...MANAGEMENT, pending: PENDING });

    const onRollbackPrepared = renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Roll back to revision 11' }));

    expect(screen.getByRole('alertdialog')).toHaveTextContent('Roll back to revision 11?');
    expect(api.rollback).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Prepare the rollback' }));

    await waitFor(() => expect(onRollbackPrepared).toHaveBeenCalledTimes(1));
    expect(api.rollback).toHaveBeenCalledWith({ params: { number: 11 }, body: { version: 4 } });
    expect(api.invalidate).toHaveBeenCalledWith({ queryKey: PLUGIN_MANAGEMENT_KEY });
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('states that the rollback replaces the pending set and how many edits it removes', () => {
    setManagement({ ...MANAGEMENT, pending: PENDING });

    renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Roll back to revision 11' }));

    expect(screen.getByRole('alertdialog')).toHaveTextContent(
      'This replaces the pending changes with one change that makes the config layer equal to revision 11. It removes 2 pending edits of hydraos@hydraos.local. Nothing takes effect before an apply and a restart of the hub.',
    );
  });

  it('names no removed edits when no pending set exists', () => {
    renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Roll back to revision 11' }));

    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('This replaces the pending changes with one change');
    expect(dialog).not.toHaveTextContent('It removes');
  });

  it('sends the version of the cleared set when no set is pending', async () => {
    api.rollback.mockResolvedValue({ status: 200, body: { ...MANAGEMENT, pending: PENDING } });
    setManagement({ ...MANAGEMENT, pendingVersion: 7 });

    renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Roll back to revision 11' }));
    fireEvent.click(screen.getByRole('button', { name: 'Prepare the rollback' }));

    await waitFor(() => expect(api.rollback).toHaveBeenCalledWith({ params: { number: 11 }, body: { version: 7 } }));
  });

  it('says that the pending changes are gone and opens no diff when the rollback discards them', async () => {
    api.rollback.mockResolvedValue({ status: 200, body: { ...MANAGEMENT, appliedRevision: 13, pending: null } });
    setRevisions([{ ...REVISIONS[0], number: 13 }, ...REVISIONS]);
    setManagement({ ...MANAGEMENT, appliedRevision: 13, pending: PENDING });

    const onRollbackPrepared = renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Roll back to revision 12' }));
    fireEvent.click(screen.getByRole('button', { name: 'Prepare the rollback' }));

    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(
        'Pending changes discarded. The config layer already equals revision 12.',
      ),
    );
    expect(api.invalidate).toHaveBeenCalledWith({ queryKey: PLUGIN_MANAGEMENT_KEY });
    expect(onRollbackPrepared).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('shows the hub message and opens no diff when the hub refuses the rollback', async () => {
    api.rollback.mockRejectedValue({ status: 400, body: { message: 'Revision 11 holds a plugin that is gone.' } });

    const onRollbackPrepared = renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Roll back to revision 11' }));
    fireEvent.click(screen.getByRole('button', { name: 'Prepare the rollback' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Revision 11 holds a plugin that is gone.'));
    expect(onRollbackPrepared).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('calls no route when the confirmation is canceled', () => {
    renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Roll back to revision 11' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(api.rollback).not.toHaveBeenCalled();
  });

  it('tells the user and opens no diff when another operator changed the set', async () => {
    api.rollback.mockRejectedValue({ status: 409, body: { message: 'stale version' } });

    const onRollbackPrepared = renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Roll back to revision 11' }));
    fireEvent.click(screen.getByRole('button', { name: 'Prepare the rollback' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(CONFLICT_TEXT));
    expect(api.invalidate).toHaveBeenCalledWith({ queryKey: PLUGIN_MANAGEMENT_KEY });
    expect(onRollbackPrepared).not.toHaveBeenCalled();
  });

  it('shows the message of the hub when it refuses a rollback', async () => {
    const message = 'The environment variable HYDRAOS_PLUGIN_GEOCODER_A_ENABLED sets this value.';
    api.rollback.mockRejectedValue({ status: 400, body: { message } });

    const onRollbackPrepared = renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Roll back to revision 11' }));
    fireEvent.click(screen.getByRole('button', { name: 'Prepare the rollback' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(message));
    expect(onRollbackPrepared).not.toHaveBeenCalled();
  });

  it('shows the empty text with no revision', () => {
    setRevisions([]);

    renderTab();

    expect(screen.getByText('No revisions.')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('hides the rollback action without the write permission', () => {
    setManagement({ ...MANAGEMENT, canWriteConfig: false, canWriteGrants: false });

    renderTab();

    expect(revisionRow(11)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Roll back/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/plugin-grants:write/)).not.toBeInTheDocument();
  });

  it('disables the rollback action with the reason without the grants permission', () => {
    setManagement({ ...MANAGEMENT, canWriteGrants: false });

    renderTab();

    expect(screen.getByRole('button', { name: 'Roll back to revision 11' })).toBeDisabled();
    expect(screen.getByText('A rollback needs the permission plugin-grants:write.')).toBeInTheDocument();
  });

  it('says so when the hub does not return the revisions', () => {
    api.revisions = { data: { status: 403, body: { message: 'Forbidden' } }, isError: false, isPending: false };

    renderTab();

    expect(screen.getByText('Revisions are not available')).toBeInTheDocument();
  });

  it.each([
    ['fails the request for', { isError: true, isPending: false }],
    ['refuses', { data: { status: 403, body: { message: 'Forbidden' } }, isError: false, isPending: false }],
  ])('says so in place of the loading state when the hub %s the management state', (_name, answer) => {
    api.management = answer;

    renderTab();

    expect(screen.getByText('Revisions are not available')).toBeInTheDocument();
    expect(screen.queryByTestId('plugin-history-loading')).not.toBeInTheDocument();
  });

  it('shows the loading state while the management state loads', () => {
    api.management = { isError: false, isPending: true };

    renderTab();

    expect(screen.getByTestId('plugin-history-loading')).toBeInTheDocument();
  });
});
