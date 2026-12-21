import { Injectable } from '@nestjs/common';
import { echoForLog, isSerialBaudRate, isSerialPortName, sanitizeSerialConsole } from '@repo/utils';
import type { CollectorHandler, DeviceMutation, DeviceSolConfigUpsert } from '../collector.types';
import { type SerialPortsInput, serialPortsSchema } from './serial_ports.schema';

@Injectable()
export class SerialPortsHandler implements CollectorHandler<SerialPortsInput> {
  readonly name = 'serial_ports' as const;
  readonly schema = serialPortsSchema;

  async handle(input: SerialPortsInput): Promise<DeviceMutation> {
    const sol = input.bmc_sol_hardware;
    const rec = input.hardware_recommendations;
    const resolved = input.resolved;
    const warnings: string[] = [];
    const drop = (field: string, value: unknown) =>
      warnings.push(`serial_ports: dropped ${field} ${echoForLog(value)}`);

    const optimal = sanitizeSerialConsole({ port: rec.optimal_port, baud: rec.recommended_baud });
    if (optimal.dropped.includes('port')) drop('optimal_port', rec.optimal_port);
    if (optimal.dropped.includes('baud')) drop('recommended_baud', rec.recommended_baud);
    if (sol.hardware_baud_rate != null && !isSerialBaudRate(sol.hardware_baud_rate)) {
      drop('hardware_baud_rate', sol.hardware_baud_rate);
    }
    const baudRate = [sol.hardware_baud_rate, rec.recommended_baud].find(isSerialBaudRate) ?? null;

    const resolvedConsole = resolved ? sanitizeSerialConsole({ port: resolved.port, baud: resolved.baud }) : null;
    if (resolved && resolvedConsole?.dropped.includes('port')) drop('resolved.port', resolved.port);
    if (resolved && resolvedConsole?.dropped.includes('baud')) drop('resolved.baud', resolved.baud);

    const availablePorts: string[] = [];
    for (const name of Object.keys(input.ports ?? {})) {
      if (isSerialPortName(name)) availablePorts.push(name);
      else drop('ports', name);
    }

    // the recommendation, resolved and port fields are omitted, not nulled: a probe that saw none must not overwrite what a seed or an earlier probe recorded
    const solConfig: DeviceSolConfigUpsert = {
      solCapable: sol.sol_capable ?? null,
      solEnabled: sol.sol_enabled ?? null,
      hardwareChannel: sol.hardware_channel ?? null,
      baudRate,
      port: sol.hardware_port ?? null,
      encryptionCapable: sol.encryption_capable ?? null,
      ...(rec.optimal_port !== undefined && !optimal.dropped.includes('port') ? { optimalPort: rec.optimal_port } : {}),
      ...(rec.bmc_channel_mapping !== undefined ? { bmcChannelMapping: rec.bmc_channel_mapping } : {}),
      ...(resolved && resolvedConsole && !resolvedConsole.dropped.includes('port')
        ? {
            resolvedPort: resolvedConsole.port,
            resolvedBaud: resolvedConsole.baud,
            resolvedSource: resolved.source,
            resolvedConfirmed: resolved.confirmed,
          }
        : {}),
      ...(availablePorts.length > 0 ? { availablePorts } : {}),
    };

    return { upserts: { solConfig }, ...(warnings.length > 0 ? { warnings } : {}) };
  }
}
