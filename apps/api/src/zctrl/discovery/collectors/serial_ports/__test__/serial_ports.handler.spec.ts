import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SerialPortsHandler } from '../serial_ports.handler';

const fixture = (name: string) =>
  JSON.parse(readFileSync(resolve(__dirname, '../../../__fixtures__/serial_ports', `${name}.json`), 'utf8'));

const unmatchedSolInfoReport = {
  hardware_platform: { manufacturer: 'Supermicro', model: 'SYS-1029P', architecture: 'x86_64' },
  detected_ports: {
    ttyS0: { hardware_line: 0, hardware_status: 'inactive', physically_accessible: true },
    ttyS1: { hardware_line: 1, hardware_status: 'active', base_baud: 115200, physically_accessible: true },
  },
  bmc_sol_hardware: {
    sol_capable: true,
    sol_enabled: false,
    hardware_channel: null,
    hardware_baud_rate: null,
    hardware_port: null,
    encryption_capable: false,
    authentication_capable: false,
  },
  ports: { ttyS1: { hardware_line: 1, hardware_status: 'active', base_baud: 115200 } },
  resolved: {
    port: 'ttyS1',
    baud: 115200,
    source: 'modem_hint',
    confirmed: false,
    notes: ['BMC SOL reported no baud; using 115200', 'single active UART ttyS1'],
  },
};

describe('SerialPortsHandler', () => {
  const handler = new SerialPortsHandler();

  it('upserts a DeviceSolConfig from a SOL-capable fixture', async () => {
    const parsed = handler.schema.parse(fixture('happy'));
    const mutation = await handler.handle(parsed);
    expect(mutation.upserts?.solConfig).toStrictEqual({
      solCapable: true,
      solEnabled: true,
      hardwareChannel: 1,
      baudRate: 115200,
      port: 2,
      encryptionCapable: true,
      optimalPort: 'ttyS1',
      bmcChannelMapping: 'BMC hardware channel 1',
    });
  });

  it('upserts the BMC fields without optimalPort, bmcChannelMapping or availablePorts when nothing was found', async () => {
    const parsed = handler.schema.parse(fixture('empty-sol'));
    const mutation = await handler.handle(parsed);
    expect(mutation.upserts?.solConfig).toStrictEqual({
      solCapable: null,
      solEnabled: null,
      hardwareChannel: null,
      baudRate: null,
      port: null,
      encryptionCapable: null,
    });
    expect(mutation.upserts?.solConfig).not.toHaveProperty('bmcChannelMapping');
  });

  it('omits availablePorts when the ports map is empty', async () => {
    const parsed = handler.schema.parse({ bmc_sol_hardware: { sol_capable: false }, ports: {} });
    const sol = (await handler.handle(parsed)).upserts?.solConfig;
    expect(sol?.solCapable).toBe(false);
    expect(sol).not.toHaveProperty('optimalPort');
    expect(sol).not.toHaveProperty('availablePorts');
  });

  it('carries availablePorts and no optimalPort when ports come without a recommendation', async () => {
    const parsed = handler.schema.parse({
      bmc_sol_hardware: { sol_capable: false },
      ports: { ttyAMA0: { hardware_line: 0 } },
    });
    const sol = (await handler.handle(parsed)).upserts?.solConfig;
    expect(sol?.availablePorts).toEqual(['ttyAMA0']);
    expect(sol).not.toHaveProperty('optimalPort');
    expect(sol?.solCapable).toBe(false);
  });

  it('persists the resolved answer without touching optimalPort when the ports map is empty', async () => {
    const parsed = handler.schema.parse({
      bmc_sol_hardware: { sol_capable: true, hardware_baud_rate: 115200 },
      ports: {},
      resolved: { port: 'ttyS0', baud: 115200, source: 'modem_hint', confirmed: false },
    });
    const sol = (await handler.handle(parsed)).upserts?.solConfig;
    expect(sol?.resolvedPort).toBe('ttyS0');
    expect(sol?.resolvedSource).toBe('modem_hint');
    expect(sol).not.toHaveProperty('optimalPort');
    expect(sol).not.toHaveProperty('availablePorts');
  });

  it('keeps the stored resolved port when discovery sends no resolved block', async () => {
    const parsed = handler.schema.parse({
      bmc_sol_hardware: { sol_capable: false },
      ports: { ttyS0: { hardware_line: 0 } },
    });
    const sol = (await handler.handle(parsed)).upserts?.solConfig;
    expect(sol?.availablePorts).toEqual(['ttyS0']);
    expect(sol).not.toHaveProperty('resolvedPort');
    expect(sol).not.toHaveProperty('resolvedBaud');
    expect(sol).not.toHaveProperty('resolvedSource');
    expect(sol).not.toHaveProperty('resolvedConfirmed');
  });

  it('falls back to recommended_baud when sol hardware does not report one', async () => {
    const parsed = handler.schema.parse({
      bmc_sol_hardware: { sol_capable: true, hardware_channel: 1 },
      hardware_recommendations: { recommended_baud: 57600 },
    });
    const mutation = await handler.handle(parsed);
    expect(mutation.upserts?.solConfig?.baudRate).toBe(57600);
  });

  it('persists the resolved probe answer + availablePorts into the resolved columns', async () => {
    const parsed = handler.schema.parse({
      bmc_sol_hardware: { sol_capable: true, hardware_baud_rate: 115200 },
      ports: { ttyS0: { hardware_line: 0 }, ttyS1: { hardware_line: 1 } },
      resolved: { port: 'ttyS1', baud: 115200, source: 'vendor_table', confirmed: false },
    });
    const sol = (await handler.handle(parsed)).upserts?.solConfig;
    expect(sol?.resolvedPort).toBe('ttyS1');
    expect(sol?.resolvedBaud).toBe(115200);
    expect(sol?.resolvedSource).toBe('vendor_table');
    expect(sol?.resolvedConfirmed).toBe(false);
    expect(sol?.availablePorts).toEqual(['ttyS0', 'ttyS1']);
  });

  it('accepts null hardware_channel, hardware_baud_rate and hardware_port', () => {
    expect(handler.schema.safeParse(unmatchedSolInfoReport).success).toBe(true);
  });

  it('stores the resolved console and ports when the sol hardware fields are null', async () => {
    const parsed = handler.schema.parse(unmatchedSolInfoReport);
    const mutation = await handler.handle(parsed);
    expect(mutation.upserts?.solConfig).toStrictEqual({
      solCapable: true,
      solEnabled: false,
      hardwareChannel: null,
      baudRate: null,
      port: null,
      encryptionCapable: false,
      resolvedPort: 'ttyS1',
      resolvedBaud: 115200,
      resolvedSource: 'modem_hint',
      resolvedConfirmed: false,
      availablePorts: ['ttyS1'],
    });
  });

  it('writes the same upsert for null sol hardware fields as for absent ones', async () => {
    const {
      hardware_channel: _channel,
      hardware_baud_rate: _baud,
      hardware_port: _port,
      ...absentSol
    } = unmatchedSolInfoReport.bmc_sol_hardware;
    const withNulls = await handler.handle(handler.schema.parse(unmatchedSolInfoReport));
    const withAbsent = await handler.handle(
      handler.schema.parse({ ...unmatchedSolInfoReport, bmc_sol_hardware: absentSol }),
    );
    expect(withNulls.upserts?.solConfig).toStrictEqual(withAbsent.upserts?.solConfig);
  });

  it('drops a resolved port outside the rule and keeps the SOL facts', async () => {
    const parsed = handler.schema.parse({
      ...unmatchedSolInfoReport,
      resolved: { ...unmatchedSolInfoReport.resolved, port: 'ttyS1 init=/bin/sh' },
    });
    const mutation = await handler.handle(parsed);
    expect(mutation.upserts?.solConfig).not.toHaveProperty('resolvedPort');
    expect(mutation.upserts?.solConfig).not.toHaveProperty('resolvedBaud');
    expect(mutation.upserts?.solConfig).toMatchObject({ solCapable: true, availablePorts: ['ttyS1'] });
    expect(mutation.warnings).toEqual([expect.stringContaining('resolved.port')]);
  });

  it('drops an optimal port outside the rule', async () => {
    const parsed = handler.schema.parse({
      ...unmatchedSolInfoReport,
      hardware_recommendations: { optimal_port: 'ttyS0\nkernel x', recommended_baud: 115200 },
    });
    const mutation = await handler.handle(parsed);
    expect(mutation.upserts?.solConfig).not.toHaveProperty('optimalPort');
    expect(mutation.warnings).toEqual([expect.stringContaining('optimal_port')]);
  });

  it('stores a null baud for a rate outside the list and keeps the port', async () => {
    const parsed = handler.schema.parse({
      ...unmatchedSolInfoReport,
      resolved: { ...unmatchedSolInfoReport.resolved, baud: 31337 },
    });
    const mutation = await handler.handle(parsed);
    expect(mutation.upserts?.solConfig).toMatchObject({ resolvedPort: 'ttyS1', resolvedBaud: null });
  });

  it('falls back to the recommended baud when the hardware baud is outside the list', async () => {
    const parsed = handler.schema.parse({
      ...unmatchedSolInfoReport,
      bmc_sol_hardware: { ...unmatchedSolInfoReport.bmc_sol_hardware, hardware_baud_rate: 31337 },
      hardware_recommendations: { recommended_baud: 115200 },
    });
    const mutation = await handler.handle(parsed);
    expect(mutation.upserts?.solConfig).toMatchObject({ baudRate: 115200 });
    expect(mutation.warnings).toEqual(['serial_ports: dropped hardware_baud_rate 31337']);
  });

  it('stores a null baud when the hardware and recommended bauds are both outside the list', async () => {
    const parsed = handler.schema.parse({
      ...unmatchedSolInfoReport,
      bmc_sol_hardware: { ...unmatchedSolInfoReport.bmc_sol_hardware, hardware_baud_rate: 31337 },
      hardware_recommendations: { recommended_baud: 4800 },
    });
    const mutation = await handler.handle(parsed);
    expect(mutation.upserts?.solConfig).toMatchObject({ baudRate: null });
    expect(mutation.warnings).toEqual([
      'serial_ports: dropped recommended_baud 4800',
      'serial_ports: dropped hardware_baud_rate 31337',
    ]);
  });

  it('echoes no control character of a dropped port name in a warning', async () => {
    const parsed = handler.schema.parse({ ...unmatchedSolInfoReport, ports: { 'ttyS1\u009b2J': {} } });
    const mutation = await handler.handle(parsed);
    expect(mutation.warnings).toEqual(['serial_ports: dropped ports "ttyS12J"']);
  });

  it('lists only port names inside the rule', async () => {
    const parsed = handler.schema.parse({ ...unmatchedSolInfoReport, ports: { ttyS1: {}, 'ttyS9 x=1': {} } });
    const mutation = await handler.handle(parsed);
    expect(mutation.upserts?.solConfig?.availablePorts).toEqual(['ttyS1']);
  });

  it('adds no warnings key for a clean report', async () => {
    const mutation = await handler.handle(handler.schema.parse(unmatchedSolInfoReport));
    expect(mutation).not.toHaveProperty('warnings');
  });
});
