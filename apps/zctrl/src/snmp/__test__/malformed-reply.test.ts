import { createSocket, type Socket } from 'node:dgram';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildAuthData } from '../auth.js';
import { SnmpEngine } from '../engine.js';

const SYS_DESCR = '1.3.6.1.2.1.1.1.0';
const GARBAGE = Buffer.from([1, 2, 3]);

function truncatedOidReply(request: Buffer): Buffer {
  const pduStart = request.indexOf(0xa0);
  const requestId = request.subarray(pduStart + 2, pduStart + 4 + (request[pduStart + 3] ?? 0));
  const pduBody = Buffer.concat([requestId, Buffer.from([2, 1, 0, 2, 1, 0, 0x30, 3, 0x30, 1, 6])]);
  const body = Buffer.concat([
    Buffer.from([2, 1, 1, 4, 6]),
    Buffer.from('public'),
    Buffer.from([0xa2, pduBody.length]),
    pduBody,
  ]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

describe('a malformed SNMP reply', () => {
  let device: Socket | undefined;

  afterEach(() => device?.close());

  it.each([
    ['that ends in a lone OID tag', truncatedOidReply],
    ['that is not BER', () => GARBAGE],
  ])('%s is logged and leaves the request to time out', async (_name, reply) => {
    const socket = createSocket('udp4');
    device = socket;
    socket.on('message', (request, from) => socket.send(reply(request), from.port, from.address));
    await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
    const logger = { info: vi.fn(() => Promise.resolve()), warn: vi.fn(() => Promise.resolve()) };
    const session = new SnmpEngine(logger).createSession(
      '127.0.0.1',
      socket.address().port,
      buildAuthData({ version: '2c', community: 'public' }),
      { timeoutMs: 200, retries: 0 },
    );

    const failure = await new Promise<Error | null>((resolve) => session.get([SYS_DESCR], (error) => resolve(error)));
    session.close();

    expect(failure?.message).toBe('Request timed out');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('SNMP reply from 127.0.0.1 ignored'),
      expect.anything(),
    );
  });
});
