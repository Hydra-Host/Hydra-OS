import { afterEach, describe, expect, it, vi } from 'vitest';

import { getStep, requireUbuntuOnBareMetal } from './steps';

describe('provision step parseParams', () => {
  it('rejects an unknown param key (strict)', () => {
    expect(() => getStep('provision').parseParams({ bogus: 1 })).toThrow();
  });

  it('applies the deploymentName default on empty/undefined raw', () => {
    expect(getStep('provision').parseParams(undefined)).toMatchObject({
      kind: 'provision',
      deploymentName: 'e2e-plan',
    });
    expect(getStep('provision').parseParams({})).toMatchObject({ deploymentName: 'e2e-plan' });
    expect(getStep('reprovision').parseParams(undefined)).toMatchObject({
      kind: 'reprovision',
      deploymentName: 'e2e-plan-reprov',
    });
  });

  it('rejects an explicit empty deploymentName', () => {
    expect(() => getStep('provision').parseParams({ deploymentName: '' })).toThrow();
  });

  it('accepts a picker-built diskLayout with a label', () => {
    expect(
      getStep('provision').parseParams({
        diskLayout: { label: 'raid1 os', os: { group: 'os', config: 'raid1' }, data: [] },
      }),
    ).toMatchObject({ diskLayout: { label: 'raid1 os' } });
  });

  it('rejects malformed customizations', () => {
    expect(() => getStep('provision').parseParams({ customizations: { a: 42 } })).toThrow();
  });

  it('round-trips valid params', () => {
    expect(
      getStep('provision').parseParams({
        deploymentName: 'custom',
        osSlug: 'ubuntu-24.04',
        customizations: { gpuDriver: 'nvidia-driver-550', misc: ['docker'] },
      }),
    ).toMatchObject({
      kind: 'provision',
      deploymentName: 'custom',
      osSlug: 'ubuntu-24.04',
      customizations: { gpuDriver: 'nvidia-driver-550', misc: ['docker'] },
    });
  });
});

const BARE_METAL_ONLY = { vm: false, baremetal: true };
const VM_ONLY = { vm: true, baremetal: false };
const BOTH_PLANES = { vm: true, baremetal: true };

describe('requireUbuntuOnBareMetal', () => {
  it('rejects a non-ubuntu base when the bare-metal plane is on', () => {
    expect(() => requireUbuntuOnBareMetal(BARE_METAL_ONLY, 'debian-12', 'provision')).toThrow(/ubuntu-\* base/);
    expect(() => requireUbuntuOnBareMetal(BOTH_PLANES, 'debian-12', 'provision')).toThrow(/ubuntu-\* base/);
  });

  it('accepts an ubuntu base when the bare-metal plane is on', () => {
    expect(() => requireUbuntuOnBareMetal(BARE_METAL_ONLY, 'ubuntu-24.04', 'provision')).not.toThrow();
  });

  it('leaves a vm-only fleet unconstrained', () => {
    expect(() => requireUbuntuOnBareMetal(VM_ONLY, 'debian-12', 'reprovision')).not.toThrow();
  });
});

describe('provision-ipxe-custom on bare metal', () => {
  it('refuses to run before issuing any hub call', async () => {
    const hubAdmin = {
      provision: () => {
        throw new Error('hub must not be called');
      },
    };
    const ctx = { fleet: { planes: BARE_METAL_ONLY }, hubAdmin, deviceId: 'd', hubDb: {} };
    await expect(getStep('provision-ipxe-custom').exec(ctx as never, undefined)).rejects.toThrow(
      /refusing to run provision-ipxe-custom/,
    );
  });

  it('does not gate a vm-only fleet', async () => {
    const ctx = { fleet: { planes: VM_ONLY }, hubAdmin: {}, deviceId: 'd', hubDb: {} };
    const err = await getStep('provision-ipxe-custom')
      .exec(ctx as never, undefined)
      .then(() => null)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toMatch(/refusing to run provision-ipxe-custom/);
  });
});

describe('UFM partition steps', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['verify-ufm-partition', 'verify-ufm-released'])(
    '%s refuses before any database read when the UFM sim is off',
    async (id) => {
      vi.stubGlobal('fetch', () =>
        Promise.resolve(Response.json({ available: true, enabled: false, url: null, state: null, readError: null })),
      );
      const hubDb = {
        prisma: {
          $queryRawUnsafe: () => {
            throw new Error('database must not be read');
          },
        },
      };
      await expect(getStep(id).exec({ hubDb, deviceId: 'd', scratch: {} } as never, undefined)).rejects.toThrow(
        /set ufmSim\.enable = true/,
      );
    },
  );
});
