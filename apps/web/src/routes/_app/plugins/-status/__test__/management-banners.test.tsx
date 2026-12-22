// the banners come from the management state alone. the management routes are stubs.
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('~/lib/api', async () => ({ tsr: (await import('./management-fixture')).tsrStub }));

import { ManagementBanners } from '../management-banners';
import { PluginManagementProvider } from '../use-plugin-management';
import { MANAGEMENT, resetApi, setManagement } from './management-fixture';

const PROCESS = { hostname: 'hub-1', revision: 12, lastSeenAt: '2026-12-10T14:05:00.000Z' };
const RESTART = { ...MANAGEMENT, bootedRevision: 11, restartRequired: true };

function Banners() {
  return (
    <PluginManagementProvider>
      <ManagementBanners />
    </PluginManagementProvider>
  );
}

beforeEach(resetApi);

describe('ManagementBanners', () => {
  it('shows restart required with both revision numbers', () => {
    setManagement(RESTART);

    render(<Banners />);

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Restart required.Revision 12 is applied. This hub runs revision 11. Restart the hub to use revision 12.',
    );
  });

  it('states that the hub started with no revision after the first apply', () => {
    setManagement({ ...MANAGEMENT, appliedRevision: 1, bootedRevision: null, restartRequired: true });

    render(<Banners />);

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Restart required.Revision 1 is applied. This hub started with no applied revision. Restart the hub to use revision 1.',
    );
  });

  it('shows the recovery banner when the hub runs with the switch', () => {
    setManagement({ ...MANAGEMENT, bootedRevision: null, recovery: 'off', restartRequired: true });

    render(<Banners />);

    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Recovery mode.HYDRAOS_PLUGIN_DB_LAYER is off, so this hub runs without the database layer. Revision 12 is applied.',
    );
  });

  it('names the revision that the switch holds the hub on', () => {
    setManagement({ ...MANAGEMENT, bootedRevision: 10, recovery: 10, restartRequired: true });

    render(<Banners />);

    expect(screen.getByRole('alert')).toHaveTextContent('HYDRAOS_PLUGIN_DB_LAYER holds this hub on revision 10.');
  });

  it('shows the missing step banner when no boot record carries a snapshot', () => {
    setManagement({ ...MANAGEMENT, appliedRevision: null, bootedRevision: null, snapshotStepSeen: false });

    render(<Banners />);

    expect(screen.getByRole('alert')).toHaveTextContent('Snapshot step missing.');
    expect(screen.getByRole('alert')).toHaveTextContent('Edits are not available.');
  });

  it('keeps restart required and says that no hub process reports with an empty process list', () => {
    setManagement({ ...RESTART, processes: [] });

    render(<Banners />);

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Restart required.Revision 12 is applied. This hub runs revision 11. Restart the hub to use revision 12. No hub process reports yet.',
    );
  });

  it('does not read an empty process list as a finished restart', () => {
    setManagement({ ...MANAGEMENT, processes: [] });

    render(<Banners />);

    expect(screen.getByTestId('plugin-management-banner-no-report')).toHaveTextContent(
      'Restart not confirmed.Revision 12 is applied. No hub process reports yet.',
    );
  });

  it('names the process that still runs the old revision', () => {
    setManagement({ ...MANAGEMENT, processes: [{ ...PROCESS, revision: 11 }] });

    render(<Banners />);

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Restart not confirmed.Revision 12 is applied. Still on another revision: hub-1 (revision 11).',
    );
  });

  it('keeps the restart banner and names each lagging host while one of two processes has restarted', () => {
    setManagement({
      ...MANAGEMENT,
      restartRequired: true,
      processes: [PROCESS, { ...PROCESS, hostname: 'hub-2', revision: 11 }, { ...PROCESS, hostname: 'hub-3', revision: null }],
    });

    render(<Banners />);

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Restart required.Revision 12 is applied. This hub runs revision 12. Restart the hub to use revision 12. Still on another revision: hub-2 (revision 11), hub-3 (no revision).',
    );
  });

  it('shows no banner when every live process runs the applied revision', () => {
    setManagement({ ...MANAGEMENT, processes: [PROCESS, { ...PROCESS, hostname: 'hub-2' }] });

    const { container } = render(<Banners />);

    expect(container).toBeEmptyDOMElement();
  });

  it('shows no banner for an empty process list when no revision is applied', () => {
    setManagement({ ...MANAGEMENT, appliedRevision: null, bootedRevision: null, processes: [] });

    const { container } = render(<Banners />);

    expect(container).toBeEmptyDOMElement();
  });

  it('shows nothing when the booted revision equals the applied revision', () => {
    const { container } = render(<Banners />);

    expect(container).toBeEmptyDOMElement();
  });

  it('shows nothing when management is off', () => {
    setManagement({ ...RESTART, management: 'off' });

    const { container } = render(<Banners />);

    expect(container).toBeEmptyDOMElement();
  });

  it('shows the banners to a viewer without the config write permission', () => {
    setManagement({ ...RESTART, canWriteConfig: false, canWriteGrants: false });

    render(<Banners />);

    expect(screen.getByRole('alert')).toHaveTextContent('Restart required.');
  });
});
