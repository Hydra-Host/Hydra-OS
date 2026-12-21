import { SERIAL_BAUD_RATES, SERIAL_PORT_NAME_PATTERN, type SerialBaudRate } from '@repo/utils';
import { describe, expect, expectTypeOf, it } from 'vitest';

import { GrubVars, PhoneHomeCreds, SerialPorts } from '../deploy.js';

describe('PhoneHomeCreds.endpoint', () => {
  const token = 'tok-abc';
  const parse = (endpoint: string) => PhoneHomeCreds.safeParse({ endpoint, deployment_os_token: token }).success;

  it('accepts an https URL to any host', () => {
    expect(parse('https://hub.example/api/v1/bmc/phone-home')).toBe(true);
  });

  it('accepts http to loopback/private hosts (local dev + SIM)', () => {
    for (const endpoint of [
      'http://localhost:3000/api/v1/bmc/phone-home',
      'http://127.0.0.1:3000/phone-home',
      'http://192.168.200.1:3000/api/v1/bmc/phone-home',
      'http://10.0.0.5/phone-home',
      'http://172.16.4.2/phone-home',
    ]) {
      expect(parse(endpoint)).toBe(true);
    }
  });

  it('rejects plain-http to a public host (token exfiltration / SSRF)', () => {
    expect(parse('http://attacker.example/phone-home')).toBe(false);
    expect(parse('http://8.8.8.8/phone-home')).toBe(false);
  });

  it('rejects non-URL values and non-http(s) schemes', () => {
    for (const endpoint of ['', 'not-a-url', 'ftp://hub.example', 'file:///etc/passwd', 'javascript:alert(1)']) {
      expect(parse(endpoint)).toBe(false);
    }
  });
});

describe('GrubVars.ram_params', () => {
  const parse = (ram_params: unknown) => GrubVars.safeParse({ ram_params }).success;

  it('accepts an allowlisted mem limit and an absent value', () => {
    expect(parse({ mem: '1248G' })).toBe(true);
    expect(parse(undefined)).toBe(true);
  });

  it('rejects keys and values that would put arbitrary text on the kernel cmdline', () => {
    for (const ram_params of [{ init: '/bin/sh' }, { mem: '1248G init=/bin/sh' }, { mem: '1248G"' }]) {
      expect(parse(ram_params)).toBe(false);
    }
  });
});

describe('SerialPorts', () => {
  it('accepts a port and a baud inside the rule', () => {
    expect(SerialPorts.safeParse({ port: 'ttyS1', baud: 115200 }).success).toBe(true);
  });

  it('accepts a port with no baud', () => {
    expect(SerialPorts.safeParse({ port: 'ttyS1' }).success).toBe(true);
  });

  it('refuses a port that carries extra text', () => {
    expect(SerialPorts.safeParse({ port: 'ttyS1" ; reboot' }).success).toBe(false);
  });

  it('refuses a baud outside the allowed list', () => {
    expect(SerialPorts.safeParse({ port: 'ttyS1', baud: 31337 }).success).toBe(false);
  });

  it('states the rule in the field descriptions', () => {
    expect(SerialPorts.shape.port.description).toContain(SERIAL_PORT_NAME_PATTERN.source);
    expect(SerialPorts.shape.baud.description).toContain(SERIAL_BAUD_RATES.join(', '));
  });

  it('types the baud as the allowed rates', () => {
    expectTypeOf<SerialPorts['baud']>().toEqualTypeOf<SerialBaudRate | undefined>();
  });
});
