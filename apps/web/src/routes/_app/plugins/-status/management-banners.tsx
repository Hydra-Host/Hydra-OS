import type { PluginManagementState } from '@repo/api-client';
import { Alert, AlertDescription, AlertTitle } from '@repo/ui/components/alert';

import { isManaged, NO_PROCESS_TEXT, type RestartState, usePluginManagement } from './use-plugin-management';

const DB_LAYER_VARIABLE = 'HYDRAOS_PLUGIN_DB_LAYER';

interface Banner {
  id: string;
  title: string;
  text: string;
}

function runs(revision: number | null): string {
  return revision === null ? 'This hub started with no applied revision.' : `This hub runs revision ${revision}.`;
}

function applied(revision: number | null): string {
  return revision === null ? 'No revision is applied.' : `Revision ${revision} is applied.`;
}

function lagging(state: PluginManagementState, restart: RestartState): string {
  if (state.processes.length === 0) return NO_PROCESS_TEXT;
  const hosts = restart.lagging
    .map(
      (process) =>
        `${process.hostname} (${process.revision === null ? 'no revision' : `revision ${process.revision}`})`,
    )
    .join(', ');
  return hosts === '' ? '' : `Still on another revision: ${hosts}.`;
}

function banners(state: PluginManagementState, restart: RestartState): Banner[] {
  const found: Banner[] = [];
  if (!state.snapshotStepSeen) {
    found.push({
      id: 'missing-step',
      title: 'Snapshot step missing.',
      text: 'The start of this hub did not run the step that writes the plugin config snapshot. Edits are not available. Add the step to the start of the hub, then restart the hub.',
    });
  }
  if (state.recovery !== null) {
    const cause =
      state.recovery === 'off'
        ? `${DB_LAYER_VARIABLE} is off, so this hub runs without the database layer.`
        : `${DB_LAYER_VARIABLE} holds this hub on revision ${state.recovery}.`;
    found.push({
      id: 'recovery',
      title: 'Recovery mode.',
      text: `${cause} ${applied(state.appliedRevision)} Edits, check and apply work. Remove the variable and restart the hub to leave recovery mode.`,
    });
  } else if (restart.awaiting && state.appliedRevision !== null) {
    // the recovery banner already names both revisions, so this one shows only outside recovery mode
    const rest = lagging(state, restart);
    found.push(
      state.restartRequired
        ? {
            id: 'restart',
            title: 'Restart required.',
            text: `${applied(state.appliedRevision)} ${runs(state.bootedRevision)} Restart the hub to use revision ${state.appliedRevision}.${rest === '' ? '' : ` ${rest}`}`,
          }
        : {
            id: 'no-report',
            title: 'Restart not confirmed.',
            text: `${applied(state.appliedRevision)} ${rest}`,
          },
    );
  }
  return found;
}

/** Hub state that each viewer of a managed hub sees: a missing snapshot step, recovery mode, a restart. */
export function ManagementBanners() {
  const { state, restart } = usePluginManagement();
  if (state === undefined || !isManaged(state.management)) return null;

  return (
    <>
      {banners(state, restart).map((banner) => (
        <Alert key={banner.id} variant="warning" data-testid={`plugin-management-banner-${banner.id}`}>
          <AlertTitle>{banner.title}</AlertTitle>
          <AlertDescription>{banner.text}</AlertDescription>
        </Alert>
      ))}
    </>
  );
}
