import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CapabilityGrantError, capabilityGrants } from '@hydrahost/plugins-config';
import { runHubPreflight } from '../hub-preflight';

const mocks = vi.hoisted(() => {
  const calls: string[] = [];
  class CapabilityGrantError extends Error {}
  return {
    calls,
    CapabilityGrantError,
    assertContractBindings: vi.fn(() => {
      calls.push('assert');
    }),
    assertCapabilityGrants: vi.fn((table: { problems: readonly { level: string }[] }) => {
      calls.push('grants');
      void table;
    }),
    applyEnabledPluginMigrations: vi.fn(async () => {
      calls.push('migrate');
    }),
    checkLayerSnapshot: vi.fn(async (facts: unknown, connectionString: string | undefined) => {
      calls.push('snapshot');
      void facts;
      void connectionString;
    }),
  };
});

vi.mock('@hydrahost/plugins-config', () => ({
  default: [],
  CapabilityGrantError: mocks.CapabilityGrantError,
  contractBindings: { rows: [], problems: [], configFile: undefined },
  capabilityGrants: { rows: [], problems: [{ level: 'fail', message: 'plugin a declares gate:x without a grant' }] },
  assertContractBindings: mocks.assertContractBindings,
  assertCapabilityGrants: mocks.assertCapabilityGrants,
  pluginManagement: 'full',
  databaseLayerRevision: 4,
  layerSnapshotRead: true,
  parseDbLayerSwitch: () => ({ mode: 'applied' }),
}));

vi.mock('../plugin-layer-preflight', () => ({ checkLayerSnapshot: mocks.checkLayerSnapshot }));

vi.mock('../plugin-migrations', () => ({ applyEnabledPluginMigrations: mocks.applyEnabledPluginMigrations }));

describe('runHubPreflight', () => {
  beforeEach(() => {
    mocks.calls.length = 0;
    vi.clearAllMocks();
  });

  it('checks the contract bindings and the grants before it applies the plugin migrations', async () => {
    await runHubPreflight({ applyPluginMigrations: true });

    expect(mocks.calls).toEqual(['assert', 'grants', 'snapshot', 'migrate']);
    expect(mocks.assertCapabilityGrants).toHaveBeenCalledWith(capabilityGrants);
  });

  it('skips the plugin migrations when the caller applied them already', async () => {
    await runHubPreflight({ applyPluginMigrations: false });

    expect(mocks.calls).toEqual(['assert', 'grants', 'snapshot']);
  });

  it('checks the layer snapshot with the loaded management value, switch and snapshot revision', async () => {
    await runHubPreflight({ applyPluginMigrations: false });

    expect(mocks.checkLayerSnapshot).toHaveBeenCalledWith(
      { management: 'full', switchValue: { mode: 'applied' }, snapshotRevision: 4, snapshotRead: true },
      process.env.DATABASE_URL,
    );
  });

  it('stops before the plugin migrations when the layer snapshot check fails', async () => {
    mocks.checkLayerSnapshot.mockRejectedValueOnce(new Error('the snapshot step did not run'));

    await expect(runHubPreflight({ applyPluginMigrations: true })).rejects.toThrow('the snapshot step did not run');
    expect(mocks.applyEnabledPluginMigrations).not.toHaveBeenCalled();
  });

  it('stops before the plugin migrations when a binding check fails', async () => {
    mocks.assertContractBindings.mockImplementationOnce(() => {
      throw new Error('contract bindings failed (1 problem)');
    });

    await expect(runHubPreflight({ applyPluginMigrations: true })).rejects.toThrow('contract bindings failed');
    expect(mocks.assertCapabilityGrants).not.toHaveBeenCalled();
    expect(mocks.applyEnabledPluginMigrations).not.toHaveBeenCalled();
  });

  it('throws CapabilityGrantError before migrations when a grant is missing', async () => {
    mocks.assertCapabilityGrants.mockImplementationOnce((table) => {
      if (table.problems.some((problem) => problem.level === 'fail')) {
        throw new mocks.CapabilityGrantError('capability grants failed (1 problem)');
      }
    });

    await expect(runHubPreflight({ applyPluginMigrations: true })).rejects.toThrow(CapabilityGrantError);
    expect(mocks.calls).toEqual(['assert']);
    expect(mocks.applyEnabledPluginMigrations).not.toHaveBeenCalled();
  });
});
