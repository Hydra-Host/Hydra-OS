import { echoForLog } from './sanitize-for-log';

export const SERIAL_PORT_NAME_PATTERN = /^tty[A-Za-z]{0,6}[0-9]{1,3}$/;

export const SERIAL_BAUD_RATES = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600] as const;

export type SerialBaudRate = (typeof SERIAL_BAUD_RATES)[number];

export interface SerialConsole {
  port: string | null;
  baud: SerialBaudRate | null;
  dropped: Array<'port' | 'baud'>;
}

export function isSerialPortName(value: unknown): value is string {
  return typeof value === 'string' && SERIAL_PORT_NAME_PATTERN.test(value);
}

export function isSerialBaudRate(value: unknown): value is SerialBaudRate {
  return SERIAL_BAUD_RATES.some((rate) => rate === value);
}

export function sanitizeSerialConsole(input: { port?: string | null; baud?: number | null }): SerialConsole {
  const dropped: SerialConsole['dropped'] = [];
  const hasPort = input.port !== undefined && input.port !== null;
  const hasBaud = input.baud !== undefined && input.baud !== null;

  if (hasPort && !isSerialPortName(input.port)) {
    return { port: null, baud: null, dropped: ['port'] };
  }
  const port = hasPort && isSerialPortName(input.port) ? input.port : null;

  let baud: SerialBaudRate | null = null;
  if (hasBaud) {
    if (isSerialBaudRate(input.baud)) {
      baud = input.baud;
    } else {
      dropped.push('baud');
    }
  }
  return { port, baud, dropped };
}

export function assertSerialPortName(value: unknown): string {
  if (!isSerialPortName(value)) {
    throw new Error(`serial port name ${echoForLog(value)} is outside the allowed pattern`);
  }
  return value;
}

export function assertSerialBaudRate(value: unknown): SerialBaudRate {
  if (!isSerialBaudRate(value)) {
    throw new Error(`serial baud rate ${echoForLog(value)} is outside the allowed list`);
  }
  return value;
}
