import { describe, expect, it } from 'vitest';
import {
  SERIAL_BAUD_RATES,
  SERIAL_PORT_NAME_PATTERN,
  assertSerialBaudRate,
  assertSerialPortName,
  isSerialBaudRate,
  isSerialPortName,
  sanitizeSerialConsole,
} from '../serial-port-name';

describe('serial port name rule', () => {
  it('pins the pattern and the baud list', () => {
    expect(SERIAL_PORT_NAME_PATTERN.source).toBe('^tty[A-Za-z]{0,6}[0-9]{1,3}$');
    expect(SERIAL_BAUD_RATES).toEqual([9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600]);
  });

  it.each(['ttyS0', 'ttyS1', 'ttyAMA0', 'ttyUSB0', 'tty0', 'ttyS123'])('accepts %s', (name) => {
    expect(isSerialPortName(name)).toBe(true);
  });

  it.each([
    'ttyS1 init=/bin/sh',
    'ttyS1\nboot',
    'ttyS1,115200n8 root=/dev/sda',
    'ttyS1"',
    '',
    'TTYS0',
    'ttyS1234',
    'ttyABCDEFG0',
    '/dev/ttyS0',
    'ttyS',
    'console',
    5,
    null,
    undefined,
  ])('refuses %j', (name) => {
    expect(isSerialPortName(name)).toBe(false);
  });

  it.each([0, 115201, 1.5, '115200', Number.NaN, null])('refuses the baud %j', (baud) => {
    expect(isSerialBaudRate(baud)).toBe(false);
  });

  it('keeps a valid pair', () => {
    expect(sanitizeSerialConsole({ port: 'ttyS1', baud: 115200 })).toEqual({
      port: 'ttyS1',
      baud: 115200,
      dropped: [],
    });
  });

  it('drops a bad port together with its baud', () => {
    expect(sanitizeSerialConsole({ port: 'ttyS1 init=/bin/sh', baud: 115200 })).toEqual({
      port: null,
      baud: null,
      dropped: ['port'],
    });
  });

  it('drops a bad baud and keeps the port', () => {
    expect(sanitizeSerialConsole({ port: 'ttyS1', baud: 31337 })).toEqual({
      port: 'ttyS1',
      baud: null,
      dropped: ['baud'],
    });
  });

  it('passes absent values through as null', () => {
    expect(sanitizeSerialConsole({})).toEqual({ port: null, baud: null, dropped: [] });
    expect(sanitizeSerialConsole({ port: null, baud: 9600 })).toEqual({
      port: null,
      baud: 9600,
      dropped: [],
    });
  });

  it('throws from the assert functions with no echo of a control character', () => {
    expect(assertSerialPortName('ttyAMA0')).toBe('ttyAMA0');
    expect(() => assertSerialPortName('ttyS1\nboot')).toThrow(/serial port name .* is outside/);
    expect(() => assertSerialPortName('ttyS1\nboot')).not.toThrow(/\n/);
    expect(assertSerialBaudRate(115200)).toBe(115200);
    expect(() => assertSerialBaudRate(31337)).toThrow(/serial baud rate/);
  });

  it('echoes no C0, C1 or DEL character of a refused value', () => {
    expect(() => assertSerialPortName('ttyS1\u009b2Jboot')).toThrow('serial port name "ttyS12Jboot" is outside');
  });
});
