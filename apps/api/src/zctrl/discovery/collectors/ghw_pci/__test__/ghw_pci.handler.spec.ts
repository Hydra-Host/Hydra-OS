import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeCollectorContext } from '../../__test__/collector-test-helpers';
import { GhwPciHandler } from '../ghw_pci.handler';

const fixture = (name: string) =>
  JSON.parse(readFileSync(resolve(__dirname, '../../../__fixtures__/ghw_pci', `${name}.json`), 'utf8'));

describe('GhwPciHandler', () => {
  const handler = new GhwPciHandler();

  it('emits one PciDevice upsert per device with vendor/product normalised', async () => {
    const parsed = handler.schema.parse(fixture('happy'));
    const mutation = await handler.handle(parsed);
    const devs = mutation.upserts!.pciDevices!;
    expect(devs).toHaveLength(3);

    const nvidia = devs.find((d) => d.address === '0000:0a:00.0')!;
    expect(nvidia).toMatchObject({
      vendorId: '10de',
      vendorName: 'NVIDIA Corporation',
      productId: '2330',
      productName: 'GH100 [H100 SXM5 80GB]',
      driver: 'nvidia',
      className: 'Display controller',
    });

    const host = devs.find((d) => d.address === '0000:00:00.0')!;
    expect(host.driver).toBeNull();
  });

  it('skips malformed rows and reports a summary warning', async () => {
    const parsed = handler.schema.parse({
      pci: {
        Devices: [
          { address: '0000:00:00.0', vendor: { id: 'x', name: '' }, product: { id: 'y' } },
          null,
          { vendor: { id: 'z' } },
        ],
      },
    });
    const mutation = await handler.handle(parsed);
    expect(mutation.upserts?.pciDevices).toHaveLength(1);
    expect(mutation.warnings?.[0]).toMatch(/2\/3 devices skipped/);
    expect(mutation.pciDevicesPartial).toBe(true);
  });

  it('reports a complete bus when every row parsed, so stale rows stay prunable', async () => {
    const parsed = handler.schema.parse(fixture('happy'));
    const mutation = await handler.handle(parsed);
    expect(mutation.pciDevicesPartial).toBe(false);
  });

  it('emits no GPU rows for a bus without Gaudi cards', async () => {
    const mutation = await handler.handle(handler.schema.parse(fixture('happy')));
    expect(mutation.upserts!.gpus).toBeUndefined();
  });

  it('emits one GPU row per Gaudi2 card, numbered in PCI address order', async () => {
    const mutation = await handler.handle(handler.schema.parse(fixture('gaudi2')));
    expect(mutation.upserts!.pciDevices).toHaveLength(3);
    expect(mutation.upserts!.gpus).toEqual([
      { index: 0, vendor: 'INTEL', model: 'Intel Gaudi2', memoryTotalMb: 98304, pciBusId: '0000:19:00.0' },
      { index: 1, vendor: 'INTEL', model: 'Intel Gaudi2', memoryTotalMb: 98304, pciBusId: '0000:1a:00.0' },
    ]);
  });

  it('leaves the GPU rows to the nvidia collector when it reported GPUs', async () => {
    const ctx = makeCollectorContext({
      nvidia: {
        count: 1,
        model: 'NVIDIA H100 80GB HBM3',
        gpus: [{ index: 0, name: 'NVIDIA H100 80GB HBM3', uuid: 'GPU-0' }],
      },
    });
    const mutation = await handler.handle(handler.schema.parse(fixture('gaudi2')), ctx);
    expect(mutation.upserts!.gpus).toBeUndefined();
  });

  it('keeps the Gaudi rows when the nvidia payload fails its schema, since the orchestrator then writes no NVIDIA rows', async () => {
    const ctx = makeCollectorContext({ nvidia: { gpus: [{ index: 0 }] } });
    const mutation = await handler.handle(handler.schema.parse(fixture('gaudi2')), ctx);
    expect(mutation.upserts!.gpus).toHaveLength(2);
  });

  it('returns undefined upserts when Devices is empty', async () => {
    const parsed = handler.schema.parse({ pci: { Devices: [] } });
    const mutation = await handler.handle(parsed);
    expect(mutation.upserts).toBeUndefined();
  });
});
