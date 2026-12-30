import { EgressType, TeeCapability } from '@repo/database';
import { emptyCustomizationCatalog, hydrateCustomizationCatalogs } from '@repo/layers';
import { createLoggerMock } from 'src/common/logger-test-utils';
import type { LoggerService } from 'src/logger/logger.service';
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { hydrateDeploymentCatalogs } from '../deployment-catalogs';
import { DeploymentAggregate } from '../types/deployments.types';
import { createMockDeploymentAggregate } from './fixtures';

vi.mock('@repo/layers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@repo/layers')>()),
  hydrateCustomizationCatalogs: vi.fn(),
}));

const hydrateMock = vi.mocked(hydrateCustomizationCatalogs);

function aggregateInZone(id: string, zoneId: string | null): DeploymentAggregate {
  const base = createMockDeploymentAggregate();
  return createMockDeploymentAggregate({
    id,
    server: {
      ...base.server,
      device: {
        ...base.server.device,
        zoneId,
        zone: zoneId
          ? {
              id: zoneId,
              name: zoneId,
              uuidSuffix: null,
              layerBuildId: null,
              defaultEgressType: EgressType.NAT,
              eastWestNetworkType: null,
              infinibandPartitionManager: null,
              region: { name: 'North America' },
              maintenanceRecords: [],
            }
          : null,
      },
    },
  });
}

function catalogFor(slug: string) {
  return { bases: [{ id: slug, slug, name: slug, family: 'base' }], componentsByBase: {} };
}

describe('hydrateDeploymentCatalogs', () => {
  let logger: ReturnType<typeof createLoggerMock>;
  let warn: Mock;

  beforeEach(() => {
    hydrateMock.mockReset();
    logger = createLoggerMock();
    warn = logger.warn;
  });

  const run = (aggregates: DeploymentAggregate[]) =>
    hydrateDeploymentCatalogs(aggregates, logger as unknown as LoggerService);

  it('hydrates the whole batch in a single fail-soft call', async () => {
    hydrateMock.mockResolvedValue(undefined);

    await run([aggregateInZone('d1', 'zone-a'), aggregateInZone('d2', 'zone-b')]);

    expect(hydrateMock).toHaveBeenCalledTimes(1);
    expect(hydrateMock.mock.calls[0][0]).toHaveLength(2);
    expect(hydrateMock.mock.calls[0][1]).toMatchObject({ failSoftZoneResolution: true });
  });

  it('returns the catalog hydrated for each deployment under its own id', async () => {
    hydrateMock.mockImplementation(async (devices) => {
      for (const d of devices) d.customizationCatalog = catalogFor(d.zone?.id ?? 'none');
    });

    const catalogs = await run([aggregateInZone('d1', 'zone-a'), aggregateInZone('d2', 'zone-b')]);

    expect(catalogs.get('d1')).toEqual(catalogFor('zone-a'));
    expect(catalogs.get('d2')).toEqual(catalogFor('zone-b'));
  });

  it('passes the zone build pin and a null zone for unzoned devices', async () => {
    hydrateMock.mockResolvedValue(undefined);

    await run([aggregateInZone('d1', 'zone-a'), aggregateInZone('d2', null)]);

    expect(hydrateMock.mock.calls[0][0].map((d) => d.zone)).toEqual([{ id: 'zone-a', layerBuildId: null }, null]);
  });

  it('takes the architecture from the first CPU, matching the detail path', async () => {
    hydrateMock.mockResolvedValue(undefined);
    const base = createMockDeploymentAggregate();
    const aggregate = createMockDeploymentAggregate({
      server: {
        ...base.server,
        device: {
          ...base.server.device,
          architecture: 'x86_64',
          cpus: [{ ...base.server.device.cpus[0], architecture: 'aarch64' }],
        },
      },
    });

    await run([aggregate]);

    expect(hydrateMock.mock.calls[0][0][0].architecture).toBe('aarch64');
  });

  it('passes the server TEE capability through so TEE-only components are offered', async () => {
    hydrateMock.mockResolvedValue(undefined);
    const base = createMockDeploymentAggregate();
    const aggregate = createMockDeploymentAggregate({
      server: { ...base.server, teeCapable: TeeCapability.TRUE },
    });

    await run([aggregate]);

    expect(hydrateMock.mock.calls[0][0][0].server).toEqual({ teeCapable: TeeCapability.TRUE });
  });

  it('degrades every deployment to an empty catalog when hydration throws', async () => {
    hydrateMock.mockRejectedValue(new Error('component query failed'));

    const catalogs = await run([aggregateInZone('d1', 'zone-a'), aggregateInZone('d2', 'zone-b')]);

    expect(catalogs.get('d1')).toEqual(emptyCustomizationCatalog());
    expect(catalogs.get('d2')).toEqual(emptyCustomizationCatalog());
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('component query failed'));
  });

  it('logs zone resolution failures with the zone id and serves that deployment an empty catalog', async () => {
    hydrateMock.mockImplementation(async (_devices, opts) => {
      opts?.onZoneResolutionError?.('zone-a', new Error('build not ready'));
    });

    const catalogs = await run([aggregateInZone('d1', 'zone-a')]);

    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/zone zone-a: build not ready/));
    expect(catalogs.get('d1')).toEqual(emptyCustomizationCatalog());
  });

  it('warns when one batch spans more than 20 distinct zones', async () => {
    hydrateMock.mockResolvedValue(undefined);
    const batch = (n: number) => Array.from({ length: n }, (_, i) => aggregateInZone(`d${i}`, `zone-${i}`));

    await run(batch(20));
    expect(warn).not.toHaveBeenCalled();

    await run(batch(21));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('21 distinct zones'));
  });
});
