import { Command } from 'commander';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const getInventory = vi.fn();
const getInventoryById = vi.fn();

vi.mock('../../../core/client.js', () => ({
  getAuthenticatedClient: () => ({ getInventory, getInventoryById }),
}));

const { registerInventoryCommand } = await import('../list.js');
const { paginationOptions } = await import('../../../ui/table.js');

function listingBody(perHourTotal: number | null) {
  return {
    data: [
      {
        id: 'device-1',
        name: 'OOB IPMI-647',
        location: 'Arizona',
        stockStatus: 'on demand',
        specs: { cpu: { model: 'Xeon E5-2620 v4' }, gpu: null, memory: { total: 64 }, storage: { total: 1600 } },
        listing: { isInterruptibleOnly: false, onDemandPrice: { perHour: { total: perHourTotal } } },
      },
    ],
    meta: { page: 1, pageSize: 12, totalItems: 1, totalPages: 1 },
  };
}

/** Prices arrive from the API as unrounded Decimals, so fractional cents are the realistic case. */
const detailBody = {
  id: 'device-1',
  name: 'OOB IPMI-647',
  location: 'Arizona',
  stockStatus: 'on demand',
  listing: {
    isInterruptibleOnly: false,
    onDemandPrice: { perHour: { total: 1.25 }, perWeek: { total: 210.0 }, perMonth: { total: 929.5 } },
    interruptiblePrice: { perHour: { total: 0.75 } },
  },
  availableBaseLayers: [],
  availableComponentLayersByBase: {},
  defaultDiskLayouts: [],
};

async function runInventory(argv: string[]): Promise<unknown> {
  const program = new Command();
  program.exitOverride();
  registerInventoryCommand(program);

  const logged: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => {
    logged.push(line);
  });

  await program.parseAsync(['inventory', ...argv], { from: 'user' });

  return JSON.parse(logged.join('\n'));
}

describe('hydraos inventory', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    getInventory.mockReset().mockResolvedValue({ status: 200, body: listingBody(1.25) });
    getInventoryById.mockReset().mockResolvedValue({ status: 200, body: detailBody });
  });

  // The API schema defaults pageSize to 12; the CLI must send that, not commander's generic 20,
  // so the help text and the LLM reference describe what actually goes over the wire.
  it('sends the API schema default page size of 12 when --page-size is omitted', async () => {
    await runInventory(['--json']);

    expect(getInventory).toHaveBeenCalledWith({ query: expect.objectContaining({ page: 1, pageSize: 12 }) });
  });

  it('sends an explicit --page-size instead of the default', async () => {
    await runInventory(['--json', '--page-size', '5']);

    expect(getInventory).toHaveBeenCalledWith({ query: expect.objectContaining({ pageSize: 5 }) });
  });

  // Only the inventory command opts into the API's own default; every other paginating
  // command keeps the generic 20, so this override must stay local to inventory.
  it('leaves the generic pagination default at 20 for commands that pass no override', () => {
    const cmd = paginationOptions(new Command('reservations'));

    expect(cmd.opts()).toMatchObject({ pageSize: '20' });
  });

  // Cents are the billing unit — a fractional cent in --json output is not a value a
  // caller can bill, display or compare, so every *Cents field must be a whole number.
  it('reports list prices in whole cents', async () => {
    const result = (await runInventory(['--json'])) as { data: { pricePerHourCents: number }[] };

    expect(result.data[0]?.pricePerHourCents).toBe(1);
  });

  it('reports every detail price in whole cents without changing units', async () => {
    const result = (await runInventory(['device-1', '--json'])) as {
      pricing: Record<string, number | null>;
    };

    expect(result.pricing).toEqual({
      onDemandPerHourCents: 1,
      onDemandPerWeekCents: 210,
      onDemandPerMonthCents: 930,
      interruptiblePerHourCents: 1,
    });
  });

  it('keeps a null price null rather than rounding it to zero', async () => {
    getInventory.mockResolvedValue({ status: 200, body: listingBody(null) });

    const result = (await runInventory(['--json'])) as { data: { pricePerHourCents: number | null }[] };

    expect(result.data[0]?.pricePerHourCents).toBeNull();
  });
});
