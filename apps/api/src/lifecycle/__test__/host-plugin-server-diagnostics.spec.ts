// proves the host provider hands each read to its reader with the request fields, and keeps the reader's answer as is.
import { describe, expect, it, vi } from 'vitest';
import { HostPluginServerDiagnostics } from '../host-plugin-server-diagnostics';

const DEVICE = '11111111-1111-1111-1111-111111111111';
const JOB = '22222222-2222-2222-2222-222222222222';
const ZONE = '33333333-3333-3333-3333-333333333333';

function build(redis: Record<string, unknown>) {
  const prisma = { interface: { findMany: vi.fn().mockResolvedValue([]) }, lifecycleJob: { findFirst: vi.fn() } };
  const logger = { warn: vi.fn() };
  return new HostPluginServerDiagnostics(redis as never, prisma as never, logger);
}

describe('HostPluginServerDiagnostics', () => {
  it('reads the health snapshot under the zone and device keys', async () => {
    const get = vi.fn().mockResolvedValue(null);

    await expect(build({ get }).readHealthSnapshot({ zoneId: ZONE, deviceId: DEVICE })).resolves.toBeNull();

    expect(get).toHaveBeenCalledWith(expect.stringContaining(DEVICE));
    expect(get).toHaveBeenCalledWith(expect.stringContaining(ZONE));
  });

  it('returns the stored health snapshot in the SDK shape', async () => {
    const snapshot = {
      device_id: DEVICE,
      primary_reachable: true,
      bmc_icmp_reachable: true,
      bmc_ipmi_reachable: true,
      bmc_redfish_reachable: false,
      bmc_creds_valid: null,
      powered_on: true,
      brokkr_live_running: false,
      pxe_link_clean: null,
      checked_at: 1_767_322_245.5,
    };
    const get = vi.fn().mockResolvedValue(JSON.stringify(snapshot));

    await expect(build({ get }).readHealthSnapshot({ zoneId: ZONE, deviceId: DEVICE })).resolves.toEqual(snapshot);
  });

  it('reads a page of the job log stream from the cursor', async () => {
    const xrange = vi.fn().mockResolvedValue([]);

    const page = await build({ xrange }).readJobLogs({ zoneId: ZONE, jobId: JOB, cursor: '1-1', limit: 5 });

    expect(page).toEqual({ entries: [], nextCursor: null });
    expect(xrange).toHaveBeenCalledWith(expect.stringContaining(JOB), '(1-1', '+', 'COUNT', 5);
  });

  it('reads a page of the serial console capture from the offset', async () => {
    const lrange = vi.fn().mockResolvedValue([]);
    const lindex = vi.fn().mockResolvedValue(null);

    const page = await build({ lrange, lindex }).readJobSolLogs({ zoneId: ZONE, jobId: JOB, cursor: 3, limit: 2 });

    expect(page).toMatchObject({ entries: [] });
    expect(lrange).toHaveBeenCalledWith(expect.stringContaining(JOB), 3, 4);
  });

  it('reads the boot trail of a device with no zone without touching redis', async () => {
    const pipeline = vi.fn();

    const trail = await build({ pipeline }).readBootTrail({
      deviceId: DEVICE,
      zoneId: null,
      lifecycleStatus: null,
      statusChangedAt: null,
    });

    expect(trail).toMatchObject({ zoneId: null });
    expect(pipeline).not.toHaveBeenCalled();
  });
});
