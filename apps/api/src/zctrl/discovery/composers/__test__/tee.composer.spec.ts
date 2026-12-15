import { TeeCapability } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NVIDIA_ATTESTATION_URL } from '../../../constants/discovery.constants';
import type { CollectorContext } from '../../collectors/collector.types';
import { TeeComposer } from '../tee.composer';

const makeCtx = (
  rawBundle: Record<string, unknown>,
  priorTeeCapable: TeeCapability = TeeCapability.UNVERIFIED,
): CollectorContext =>
  ({
    runId: 'run-1',
    deviceId: 'dev-1',
    device: { server: { teeCapable: priorTeeCapable } } as any,
    rawBundle: rawBundle as any,
    logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any,
  }) as CollectorContext;

const stubAttestation = (ids: string[] = []) => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ids }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

const stubAttestationResponse = (body: string, status = 200) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body, { status })),
  );
};

const bmcVgaCard = {
  address: '0000:03:00.0',
  index: 0,
  pci: {
    vendor: { id: '1a03', name: 'ASPEED Technology, Inc.' },
    product: { id: '2000', name: 'ASPEED Graphics Family' },
  },
};

const nvidiaCard = {
  address: '0000:0a:00.0',
  index: 1,
  pci: {
    vendor: { id: '10de', name: 'NVIDIA Corporation' },
    product: { id: '2335', name: 'GH100 [H200 SXM 141GB]' },
  },
};

const capableBundle = (vbios = 'DEADBEEF') => ({
  lscpu: { total_cpu_sockets: 2, total_cpu_cores: 64, total_cpu_threads: 128, cpu_family: '6', cpu_model: '173' },
  ghw_bios: { bios: { vendor: 'Supermicro Corp', version: '2.6a', date: '2024' } },
  kernel_params: { current_cmdline: 'x' },
  ghw_gpu: { gpu: { cards: [bmcVgaCard, nvidiaCard] } },
  nvidia: {
    count: 1,
    model: 'NVIDIA H200',
    gpus: [{ index: 0, name: 'NVIDIA H200', uuid: 'GPU-x', vbios }],
  },
});

const cpuOnlyBundle = () => ({
  lscpu: { total_cpu_sockets: 2, total_cpu_cores: 256, total_cpu_threads: 512, cpu_family: '6', cpu_model: '173' },
  ghw_bios: { bios: { vendor: 'American Megatrends International, LLC.', version: '1.5b', date: '05/06/2026' } },
  ghw_baseboard: { baseboard: { vendor: 'Supermicro', product: 'X14DBI-T' } },
  kernel_params: { current_cmdline: 'x' },
  ghw_gpu: { gpu: { cards: [bmcVgaCard] } },
});

const ghwCpu = (...vendors: string[]) => ({
  cpu: {
    total_cores: 64,
    total_threads: 128,
    processors: vendors.map((vendor, id) => ({ id, model: `socket ${id}`, vendor })),
  },
});

describe('TeeComposer', () => {
  let composer: TeeComposer;

  beforeEach(() => {
    stubAttestation();
    composer = new TeeComposer();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('writes FALSE when CPU family/model is not TEE-capable', async () => {
    const ctx = makeCtx({
      lscpu: { total_cpu_sockets: 1, total_cpu_cores: 4, total_cpu_threads: 8, cpu_family: '6', cpu_model: '1' },
    });
    const mutation = await composer.compose(ctx);
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.FALSE });
  });

  it('writes PATCH when the CPU is capable but no recognized TEE vendor is found', async () => {
    const bundle = capableBundle();
    bundle.ghw_bios.bios.vendor = 'Unknown Vendor Inc';
    const mutation = await composer.compose(makeCtx(bundle));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.PATCH });
  });

  it('writes PATCH when a CPLD-rule vendor (Dell) has a mismatching CPLD version', async () => {
    const base = capableBundle();
    base.ghw_bios.bios.vendor = 'Dell Inc.';
    base.ghw_bios.bios.version = '2.7.5';
    const bundle = {
      ...base,
      kernel_params: { current_cmdline: 'x', hardware_analysis: { system_manufacturer: 'dell inc.' } },
      cpld: { cpld: { version: '9.9.9' } },
    };
    const mutation = await composer.compose(makeCtx(bundle));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.PATCH });
  });

  it('writes PATCH when the CPU is capable but vendor BIOS is not known-good', async () => {
    const bundle = capableBundle();
    bundle.ghw_bios.bios.version = '9.9.9';
    const mutation = await composer.compose(makeCtx(bundle));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.PATCH });
  });

  it('writes TRUE when attestation matches the vBIOS', async () => {
    stubAttestation(['NV_GPU_VBIOS_H200_80G_SXM_DEADBEEF']);
    const mutation = await composer.compose(makeCtx(capableBundle('DEADBEEF')));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.TRUE });
  });

  it('accepts supermicro bios 1.5b', async () => {
    stubAttestation(['NV_GPU_VBIOS_H200_80G_SXM_DEADBEEF']);
    const bundle = capableBundle('DEADBEEF');
    bundle.ghw_bios.bios.version = '1.5b';
    const mutation = await composer.compose(makeCtx(bundle));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.TRUE });
  });

  it('matches the TEE vendor through the baseboard when the BIOS vendor is AMI', async () => {
    stubAttestation(['NV_GPU_VBIOS_H200_80G_SXM_DEADBEEF']);
    const bundle = capableBundle('DEADBEEF');
    bundle.ghw_bios.bios.vendor = 'American Megatrends International, LLC.';
    const mutation = await composer.compose(
      makeCtx({ ...bundle, ghw_baseboard: { baseboard: { vendor: 'Supermicro', product: 'X14DBI-T' } } }),
    );
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.TRUE });
  });

  it('writes PATCH when the BIOS vendor is AMI and no other source names the board vendor', async () => {
    const bundle = capableBundle();
    bundle.ghw_bios.bios.vendor = 'American Megatrends International, LLC.';
    const mutation = await composer.compose(makeCtx(bundle));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.PATCH });
  });

  it.each([
    [
      'unknown vendor',
      () => ({ ...capableBundle(), ghw_bios: { bios: { vendor: 'Unknown Vendor Inc', version: '2.6a' } } }),
    ],
    [
      'unknown bios version',
      () => ({ ...capableBundle(), ghw_bios: { bios: { vendor: 'Supermicro Corp', version: '9.9.9' } } }),
    ],
    [
      'cpld mismatch',
      () => ({
        ...capableBundle(),
        ghw_bios: { bios: { vendor: 'Dell Inc.', version: '2.7.5' } },
        cpld: { cpld: { version: '9.9.9' } },
      }),
    ],
    ['no vbios evidence without a prior TRUE', () => ({ ...capableBundle(), nvidia: {} })],
    [
      'mixed vbios versions',
      () => {
        const bundle = capableBundle('AAAA');
        bundle.nvidia.gpus.push({ index: 1, name: 'NVIDIA H200', uuid: 'GPU-y', vbios: 'BBBB' });
        return bundle;
      },
    ],
    ['attestation mismatch', () => capableBundle('DEADBEEF')],
  ])('logs the reason at the %s PATCH exit', async (_label, bundle) => {
    stubAttestation(['NV_GPU_VBIOS_H100_80G_SXM_OTHERSTRING']);
    const ctx = makeCtx(bundle());
    const mutation = await composer.compose(ctx);
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.PATCH });
    expect(ctx.logger.log).toHaveBeenCalledWith(expect.stringContaining('tee: PATCH'));
  });

  it('writes PATCH when attestation does not contain the vBIOS', async () => {
    stubAttestation(['NV_GPU_VBIOS_H100_80G_SXM_OTHERSTRING']);
    const mutation = await composer.compose(makeCtx(capableBundle('DEADBEEF')));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.PATCH });
  });

  it('does not fetch the NVIDIA attestation in sandbox mode', async () => {
    vi.stubEnv('BROKKR_SANDBOX', 'true');
    const fetchMock = stubAttestation(['NV_GPU_VBIOS_H200_80G_SXM_DEADBEEF']);
    const mutation = await composer.compose(makeCtx(capableBundle('DEADBEEF')));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.PATCH });
  });

  it('writes TRUE for a GPU-less host whose only display device is the BMC VGA', async () => {
    const fetchMock = stubAttestation();
    const mutation = await composer.compose(makeCtx(cpuOnlyBundle()));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.TRUE });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('writes TRUE for a GPU-less host when nvidia is an empty object', async () => {
    const mutation = await composer.compose(makeCtx({ ...cpuOnlyBundle(), nvidia: {} }));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.TRUE });
  });

  it('writes TRUE for a GPU-less host when nvidia reports zero gpus', async () => {
    const mutation = await composer.compose(
      makeCtx({ ...cpuOnlyBundle(), nvidia: { count: 0, model: 'none', gpus: [] } }),
    );
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.TRUE });
  });

  it('preserves TRUE when nvidia and ghw_gpu are both absent', async () => {
    const { ghw_gpu: _ghwGpu, ...bundle } = cpuOnlyBundle();
    const mutation = await composer.compose(makeCtx(bundle, TeeCapability.TRUE));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.TRUE });
  });

  it('writes PATCH when nvidia and ghw_gpu are both absent and prior is UNVERIFIED', async () => {
    const { ghw_gpu: _ghwGpu, ...bundle } = cpuOnlyBundle();
    const ctx = makeCtx(bundle);
    const mutation = await composer.compose(ctx);
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.PATCH });
    expect(ctx.logger.log).toHaveBeenCalledWith(
      expect.stringContaining('no gpu evidence (nvidia absent, ghw_gpu absent)'),
    );
  });

  it('writes PATCH when nvidia is absent and ghw_gpu is unparseable', async () => {
    const mutation = await composer.compose(makeCtx({ ...cpuOnlyBundle(), ghw_gpu: { cards: [] } }));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.PATCH });
  });

  it('writes PATCH for a GPU-less host whose bios is not known-good', async () => {
    const bundle = cpuOnlyBundle();
    bundle.ghw_bios.bios.version = '1.4';
    const ctx = makeCtx(bundle);
    const mutation = await composer.compose(ctx);
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.PATCH });
    expect(ctx.logger.log).toHaveBeenCalledWith(expect.stringContaining('1.4'));
  });

  it('preserves TRUE when nvidia is absent but ghw_gpu lists an NVIDIA card', async () => {
    const { nvidia: _nvidia, ...bundle } = capableBundle();
    const mutation = await composer.compose(makeCtx(bundle, TeeCapability.TRUE));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.TRUE });
  });

  it('writes PATCH when nvidia is absent, ghw_gpu lists an NVIDIA card and prior is UNVERIFIED', async () => {
    const { nvidia: _nvidia, ...bundle } = capableBundle();
    const mutation = await composer.compose(makeCtx(bundle));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.PATCH });
  });

  it('recognizes an NVIDIA card from the product name when the pcidb vendor is missing', async () => {
    const card = { address: '0000:0a:00.0', index: 1, pci: { vendor: null, product: { name: 'NVIDIA H100' } } };
    const bundle = { ...cpuOnlyBundle(), ghw_gpu: { gpu: { cards: [bmcVgaCard, card] } } };
    const mutation = await composer.compose(makeCtx(bundle));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.PATCH });
  });

  it('preserves TRUE when nvidia is empty (CC-mode hides GPUs)', async () => {
    const bundle = capableBundle();
    const mutation = await composer.compose(makeCtx({ ...bundle, nvidia: {} }, TeeCapability.TRUE));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.TRUE });
  });

  it('downgrades to PATCH in CC-mode when prior is UNVERIFIED', async () => {
    const bundle = capableBundle();
    const mutation = await composer.compose(makeCtx({ ...bundle, nvidia: {} }));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.PATCH });
  });

  it('keeps PATCH in CC-mode when prior is PATCH', async () => {
    const bundle = capableBundle();
    const mutation = await composer.compose(makeCtx({ ...bundle, nvidia: {} }, TeeCapability.PATCH));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.PATCH });
  });

  it('preserves TRUE when the nvidia bundle is unparseable (bad/partial discovery, not just empty {})', async () => {
    const bundle = capableBundle();
    const mutation = await composer.compose(
      makeCtx({ ...bundle, nvidia: { count: 0, model: '' } }, TeeCapability.TRUE),
    );
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.TRUE });
  });

  it('downgrades to PATCH on an unparseable nvidia bundle when prior is not TRUE', async () => {
    const bundle = capableBundle();
    const mutation = await composer.compose(makeCtx({ ...bundle, nvidia: { count: 0, model: '' } }));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.PATCH });
  });

  it('caches attestation — HTTP called once across successive runs', async () => {
    const fetchMock = stubAttestation(['NV_GPU_VBIOS_H200_80G_SXM_DEADBEEF']);
    await composer.compose(makeCtx(capableBundle()));
    await composer.compose(makeCtx(capableBundle()));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('asks the NVIDIA attestation endpoint for JSON under a 15 second deadline', async () => {
    const fetchMock = stubAttestation(['NV_GPU_VBIOS_H200_80G_SXM_DEADBEEF']);
    const timeout = vi.spyOn(AbortSignal, 'timeout');

    await composer.compose(makeCtx(capableBundle()));

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(NVIDIA_ATTESTATION_URL);
    expect(init.method).toBeUndefined();
    expect(new Headers(init.headers).get('accept')).toBe('application/json, text/plain, */*');
    expect(timeout).toHaveBeenCalledWith(15000);
    timeout.mockRestore();
  });

  it.each([
    ['plain text', 'service unavailable'],
    ['an empty body', ''],
    ['a JSON list', '["NV_GPU_VBIOS_H200_80G_SXM_DEADBEEF"]'],
    ['an object with no ids', '{}'],
    ['an object with null ids', '{"ids":null}'],
  ])('reads a 2xx answer of %s as an empty id list and caches it', async (_label, body) => {
    stubAttestationResponse(body);
    const ctx = makeCtx(capableBundle('DEADBEEF'));

    const mutation = await composer.compose(ctx);

    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.PATCH });
    expect(ctx.logger.log).toHaveBeenCalledWith('NVIDIA attestation refreshed: 0 IDs');
    expect(ctx.logger.error).not.toHaveBeenCalled();
  });

  it('logs an answer outside 2xx as a failed fetch and does not cache it', async () => {
    stubAttestationResponse('{"ids":["NV_GPU_VBIOS_H200_80G_SXM_DEADBEEF"]}', 503);
    const ctx = makeCtx(capableBundle('DEADBEEF'));

    const mutation = await composer.compose(ctx);

    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.PATCH });
    expect(ctx.logger.error).toHaveBeenCalledWith(
      'Failed to fetch NVIDIA attestation: Request failed with status code 503',
    );

    stubAttestation(['NV_GPU_VBIOS_H200_80G_SXM_DEADBEEF']);
    const retried = await composer.compose(makeCtx(capableBundle('DEADBEEF')));
    expect(retried.serverUpdate).toEqual({ teeCapable: TeeCapability.TRUE });
  });

  it('logs a deadline that passes as the timeout of the fetch', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }),
    );
    const ctx = makeCtx(capableBundle('DEADBEEF'));

    await composer.compose(ctx);

    expect(ctx.logger.error).toHaveBeenCalledWith('Failed to fetch NVIDIA attestation: timeout of 15000ms exceeded');
  });

  it('logs ids that are not a list of strings as a failed fetch', async () => {
    stubAttestationResponse('{"ids":"NV_GPU_VBIOS_H200_80G_SXM_DEADBEEF"}');
    const ctx = makeCtx(capableBundle('DEADBEEF'));

    const mutation = await composer.compose(ctx);

    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.PATCH });
    expect(ctx.logger.error).toHaveBeenCalledWith(expect.stringContaining('Failed to fetch NVIDIA attestation: '));
  });

  it('swallows attestation fetch failures and keeps prior cache', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ ids: ['NV_GPU_VBIOS_H200_80G_SXM_DEADBEEF'] }))
        .mockRejectedValueOnce(new TypeError('fetch failed', { cause: new Error('network') })),
    );

    const first = await composer.compose(makeCtx(capableBundle()));
    expect(first.serverUpdate).toEqual({ teeCapable: TeeCapability.TRUE });

    (composer as unknown as { attestationFetchedAt: number }).attestationFetchedAt = 0;
    const ctx = makeCtx(capableBundle());
    const second = await composer.compose(ctx);
    expect(second.serverUpdate).toEqual({ teeCapable: TeeCapability.TRUE });
    expect(ctx.logger.error).toHaveBeenCalledWith('Failed to fetch NVIDIA attestation: network');
  });

  it('writes FALSE when ghw_cpu reports an AMD vendor on a CPU-only otherwise-capable host', async () => {
    const mutation = await composer.compose(makeCtx({ ...cpuOnlyBundle(), ghw_cpu: ghwCpu('AuthenticAMD') }));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.FALSE });
  });

  it('writes FALSE when ghw_cpu reports an AMD vendor even though the vBIOS attestation matches', async () => {
    stubAttestation(['NV_GPU_VBIOS_H200_80G_SXM_DEADBEEF']);
    const mutation = await composer.compose(makeCtx({ ...capableBundle('DEADBEEF'), ghw_cpu: ghwCpu('AuthenticAMD') }));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.FALSE });
  });

  it('writes FALSE when a second socket reports an AMD vendor', async () => {
    const mutation = await composer.compose(
      makeCtx({ ...cpuOnlyBundle(), ghw_cpu: ghwCpu('GenuineIntel', 'AuthenticAMD') }),
    );
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.FALSE });
  });

  it('writes FALSE from the kernel_params cpu vendor when ghw_cpu carries none', async () => {
    const bundle = {
      ...cpuOnlyBundle(),
      kernel_params: { current_cmdline: 'x', hardware_analysis: { cpu_vendor: 'amd' } },
    };
    const mutation = await composer.compose(makeCtx(bundle));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.FALSE });
  });

  it('writes TRUE when ghw_cpu reports GenuineIntel on a CPU-only host', async () => {
    const mutation = await composer.compose(makeCtx({ ...cpuOnlyBundle(), ghw_cpu: ghwCpu('GenuineIntel') }));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.TRUE });
  });

  it('writes TRUE when no collector reports a cpu vendor, so the guard falls through', async () => {
    const mutation = await composer.compose(makeCtx(cpuOnlyBundle()));
    expect(mutation.serverUpdate).toEqual({ teeCapable: TeeCapability.TRUE });
  });
});
