// Pins the exact outputs of the TFTP path jail, option negotiation, ACK transitions and packet/log strings
// through the tftp-states.js surface; in-memory sockets, contexts and file objects only.
import { describe, expect, it } from 'vitest';

import { encodeAck, type DecodedErr } from '../tftp-packet-types.js';
import { DEF_BLKSIZE, MAX_BLKSIZE, MIN_BLKSIZE, TftpException } from '../tftp-shared.js';
import {
  TftpStateExpectACK,
  TftpValueError,
  classifyAckTransition,
  negotiateSupportedOptions,
  resolveTftpPath,
  type EncodedPacket,
  type TftpFileObject,
  type TftpStateContext,
} from '../tftp-states.js';

interface Harness {
  context: TftpStateContext;
  sends: Buffer[];
  dups: EncodedPacket[];
}

function makeFileObject(content: Buffer): TftpFileObject {
  let offset = 0;
  return {
    closed: false,
    close(): void {},
    read(size: number): Buffer {
      const chunk = content.subarray(offset, offset + size);
      offset += chunk.length;
      return chunk;
    },
    seekEnd(): void {
      offset = content.length;
    },
    seekStart(): void {
      offset = 0;
    },
    tell(): number {
      return offset;
    },
  };
}

function makeHarness(): Harness {
  const sends: Buffer[] = [];
  const dups: EncodedPacket[] = [];
  const context: TftpStateContext = {
    host: '127.0.0.1',
    port: 37412,
    tidport: 37412,
    sock: {
      send(buffer: Buffer): void {
        sends.push(Buffer.from(buffer));
      },
    },
    root: '/srv/tftp',
    options: {},
    requestedOptions: null,
    nextBlock: 0,
    fileToTransfer: null,
    fileobj: null,
    dynFileFunc: null,
    lastPkt: null,
    packethook: null,
    metrics: {
      bytes: 0,
      resentBytes: 0,
      errors: 0,
      lastDatTime: 0,
      addDup(pkt: EncodedPacket): void {
        dups.push(pkt);
      },
    },
    timeout: 5,
    pendingComplete: false,
    getBlocksize(): number {
      return DEF_BLKSIZE;
    },
  };
  return { context, sends, dups };
}

function lastStr(context: TftpStateContext): string {
  const pkt = context.lastPkt;
  if (pkt === null) {
    throw new Error('expected a last packet');
  }
  return pkt.str;
}

describe('resolveTftpPath jail', () => {
  it.each([
    ['/srv/tftp', '.', '/srv/tftp', false],
    ['/srv/tftp', '..', '/srv', false],
    ['/srv/tftp', '../x', '/srv/x', false],
    ['/srv/tftp', 'a/../../x', '/srv/x', false],
    ['/srv/tftp', '//x', '/srv/tftp/x', true],
    ['/srv/tftp', 'boot/pxelinux.0', '/srv/tftp/boot/pxelinux.0', true],
    ['/srv/tftp', '/srv/tftp/inside.bin', '/srv/tftp/inside.bin', true],
    ['/srv/tftp', '/srv/tftp/../etc/passwd', '/srv/etc/passwd', false],
    ['/srv/tftp', '/etc/passwd', '/srv/tftp/etc/passwd', true],
    ['/srv/tftp', '/srv/tftp-evil/x', '/srv/tftp-evil/x', false],
    ['/srv/tftp', '/srv/tftp-evil', '/srv/tftp-evil', false],
    ['/srv/tftp/', 'x', '/srv/tftp/x', true],
    ['/srv/tftp/', '', '/srv/tftp', false],
    ['/srv/tftp/', '/srv/tftp/', '/srv/tftp', false],
    ['/srv/tftp/', '/srv/tftp/x', '/srv/tftp/x', true],
    ['/', 'x', '/x', false],
    ['/', '/x', '/x', false],
    ['/', '', '/', false],
    ['/srv/tftp', '', '/srv/tftp', false],
    ['/srv/tftp', '/srv/tftp', '/srv/tftp', false],
    ['/srv/tftp', '%2e%2e', '/srv/tftp/%2e%2e', true],
    ['/srv/tftp', '%2e%2e/%2e%2e/etc/passwd', '/srv/tftp/%2e%2e/%2e%2e/etc/passwd', true],
  ])('root %j filename %j resolves to %j (inRoot %j)', (root, filename, abspath, inRoot) => {
    expect(resolveTftpPath(root, filename)).toStrictEqual({ abspath, inRoot });
  });

  it('takes the filename as given when the root is empty', () => {
    expect(resolveTftpPath('', '/etc/passwd')).toStrictEqual({ abspath: '/etc/passwd', inRoot: false });
    expect(resolveTftpPath('', '///etc/passwd')).toStrictEqual({ abspath: '/etc/passwd', inRoot: false });
  });
});

describe('negotiateSupportedOptions integer parsing', () => {
  it.each<[string | number, string | number]>([
    ['512', '512'],
    [' 512 ', ' 512 '],
    ['\t512\n', '\t512\n'],
    ['+512', '+512'],
    ['-1', MIN_BLKSIZE],
    ['1_024', '1_024'],
    ['1_0_24', '1_0_24'],
    ['-0', MIN_BLKSIZE],
    [1500.9, 1500.9],
    [7.9, MIN_BLKSIZE],
    [-0, MIN_BLKSIZE],
    [65536.9, 65536.9],
  ])('blksize %j negotiates to %j', (value, expected) => {
    expect(negotiateSupportedOptions({ blksize: value })).toStrictEqual({ blksize: expected });
  });

  it.each(['1__0', '_1', '1_', '1.5', '0x10', '', '   ', '1e3', '++1', '12a', '١٢'])(
    'blksize %j is rejected with TftpValueError',
    (value) => {
      let caught: unknown;
      try {
        negotiateSupportedOptions({ blksize: value });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TftpValueError);
      expect(caught).not.toBeInstanceOf(TftpException);
      expect(caught).toBeInstanceOf(Error);
      if (!(caught instanceof Error)) {
        throw new Error('expected an Error');
      }
      expect(caught.name).toBe('ValueError');
      expect(caught.message).toBe(`invalid integer: ${JSON.stringify(value)}`);
    },
  );

  it('formats the rejected value with JSON quoting', () => {
    expect(() => negotiateSupportedOptions({ blksize: '' })).toThrow('invalid integer: ""');
    expect(() => negotiateSupportedOptions({ blksize: '1.5' })).toThrow('invalid integer: "1.5"');
    expect(() => negotiateSupportedOptions({ blksize: ' a"b ' })).toThrow('invalid integer: " a\\"b "');
  });
});

describe('negotiateSupportedOptions blksize bounds and option filtering', () => {
  it('pins the bounds the clamp uses', () => {
    expect(MIN_BLKSIZE).toBe(8);
    expect(MAX_BLKSIZE).toBe(65536);
  });

  it.each<[string | number, string | number]>([
    ['7', 8],
    ['8', '8'],
    ['9', '9'],
    ['65535', '65535'],
    ['65536', '65536'],
    ['65537', 65536],
    ['99999', 65536],
    ['0', 8],
    [7, 8],
    [8, 8],
    [65536, 65536],
    [65537, 65536],
  ])('blksize %j negotiates to %j', (value, expected) => {
    expect(negotiateSupportedOptions({ blksize: value })).toStrictEqual({ blksize: expected });
  });

  it.each<string | number>(['0', '999', 'abc', '', 12345, -1])('tsize %j is forced to 0', (value) => {
    expect(negotiateSupportedOptions({ tsize: value })).toStrictEqual({ tsize: 0 });
  });

  it('drops unknown and mixed-case option names', () => {
    expect(negotiateSupportedOptions({ timeout: '5', windowsize: '4', multicast: '' })).toStrictEqual({});
    expect(negotiateSupportedOptions({ BLKSIZE: '1024', Tsize: '1', blkSize: '1', TSIZE: '0' })).toStrictEqual({});
    expect(negotiateSupportedOptions({})).toStrictEqual({});
  });

  it('keeps only blksize and tsize from a mixed request, in request order', () => {
    const accepted = negotiateSupportedOptions({ foo: 'x', tsize: '77', Blksize: '9', blksize: '1024', bar: '1' });
    expect(accepted).toStrictEqual({ tsize: 0, blksize: '1024' });
    expect(Object.keys(accepted)).toStrictEqual(['tsize', 'blksize']);
  });

  it('routes the state hook through the same negotiation', () => {
    const { context } = makeHarness();
    const state = new TftpStateExpectACK(context);
    expect(state.returnSupportedOptions({ blksize: '65537', tsize: '5', x: '1' })).toStrictEqual({
      blksize: 65536,
      tsize: 0,
    });
  });
});

describe('classifyAckTransition', () => {
  it.each<[number, number, boolean, string]>([
    [0, 0, true, 'done'],
    [0, 0, false, 'advance'],
    [5, 5, true, 'done'],
    [5, 5, false, 'advance'],
    [65535, 65535, true, 'done'],
    [65535, 65535, false, 'advance'],
    [0, 1, true, 'dup'],
    [0, 1, false, 'dup'],
    [4, 5, true, 'dup'],
    [4, 5, false, 'dup'],
    [65534, 65535, true, 'dup'],
    [65534, 65535, false, 'dup'],
    [0, 65535, false, 'dup'],
    [1, 0, true, 'error'],
    [1, 0, false, 'error'],
    [6, 5, true, 'error'],
    [6, 5, false, 'error'],
    [65535, 0, true, 'error'],
    [65535, 0, false, 'error'],
    [65535, 65534, true, 'error'],
    [65535, 65534, false, 'error'],
  ])('ack %i against next %i with pendingComplete %j is %s', (ack, next, pending, expected) => {
    expect(classifyAckTransition(ack, next, pending)).toBe(expected);
  });
});

describe('packet and log strings', () => {
  it('formats DAT packets with and without data', () => {
    const { context, sends } = makeHarness();
    const state = new TftpStateExpectACK(context);
    context.nextBlock = 7;
    context.fileobj = makeFileObject(Buffer.from('abc'));
    expect(state.sendDAT()).toBe(true);
    expect(lastStr(context)).toBe('DAT packet: block 7\n    data: 3 bytes');
    expect(sends).toHaveLength(1);
    context.nextBlock = 8;
    expect(state.sendDAT()).toBe(true);
    expect(lastStr(context)).toBe('DAT packet: block 8');
  });

  it('formats ACK packets', () => {
    const { context } = makeHarness();
    const state = new TftpStateExpectACK(context);
    state.sendACK(0);
    expect(lastStr(context)).toBe('ACK packet: block 0');
    state.sendACK(65535);
    expect(lastStr(context)).toBe('ACK packet: block 65535');
    context.nextBlock = 12;
    state.sendACK();
    expect(lastStr(context)).toBe('ACK packet: block 12');
  });

  it.each([
    [1, "b'File not found'"],
    [2, "b'Access violation'"],
    [3, "b'Disk full or allocation exceeded'"],
    [4, "b'Illegal TFTP operation'"],
    [5, "b'Unknown transfer ID'"],
    [6, "b'File already exists'"],
    [7, "b'No such user'"],
    [8, "b'Failed to negotiate options'"],
  ])('formats sent ERR packet %i', (code, msg) => {
    const { context } = makeHarness();
    new TftpStateExpectACK(context).sendError(code);
    expect(lastStr(context)).toBe(`ERR packet: errorcode = ${code}\n    msg = ${msg}`);
  });

  it.each([
    [0, ''],
    [1, "b'File not found'"],
    [2, "b'Access violation'"],
    [3, "b'Disk full or allocation exceeded'"],
    [4, "b'Illegal TFTP operation'"],
    [5, "b'Unknown transfer ID'"],
    [6, "b'File already exists'"],
    [7, "b'No such user'"],
    [8, "b'Failed to negotiate options'"],
    [9, ''],
  ])('formats a received ERR packet %i in the thrown message', (code, msg) => {
    const { context } = makeHarness();
    const err: DecodedErr = { kind: 'ERR', opcode: 5, errorcode: code, errmsg: null };
    expect(() => new TftpStateExpectACK(context).handle(err, '127.0.0.1', 37412)).toThrow(
      new TftpException(`Received ERR packet from peer: ERR packet: errorcode = ${code}\n    msg = ${msg}`),
    );
  });

  it('formats OACK packets with JSON keys and typed values', () => {
    const { context } = makeHarness();
    const state = new TftpStateExpectACK(context);
    context.options = { blksize: '1456', tsize: 0, extra: 'a"b' };
    context.requestedOptions = null;
    state.sendOACK();
    expect(lastStr(context)).toBe('OACK packet:\n    options = {"blksize": "1456", "tsize": 0, "extra": "a\\"b"}');
    context.requestedOptions = new Set(['tsize']);
    state.sendOACK();
    expect(lastStr(context)).toBe('OACK packet:\n    options = {"tsize": 0}');
    context.requestedOptions = new Set();
    state.sendOACK();
    expect(lastStr(context)).toBe('OACK packet:\n    options = {}');
  });

  it('records a duplicate ACK as an encoded ACK packet', () => {
    const { context, dups } = makeHarness();
    context.nextBlock = 5;
    const state = new TftpStateExpectACK(context);
    expect(state.handle({ kind: 'ACK', opcode: 4, blocknumber: 3 }, '127.0.0.1', 37412)).toBe(state);
    expect(dups).toStrictEqual([{ kind: 'ACK', buffer: encodeAck(3), str: 'ACK packet: block 3', blocknumber: 3 }]);
    expect(context.metrics.errors).toBe(0);
  });

  it('counts an ACK above the next block as an error without a duplicate', () => {
    const { context, dups } = makeHarness();
    context.nextBlock = 5;
    const state = new TftpStateExpectACK(context);
    expect(state.handle({ kind: 'ACK', opcode: 4, blocknumber: 6 }, '127.0.0.1', 37412)).toBe(state);
    expect(dups).toStrictEqual([]);
    expect(context.metrics.errors).toBe(1);
  });

  it('ends the transfer on the final ACK only when the last block is pending', () => {
    const { context } = makeHarness();
    context.nextBlock = 9;
    context.pendingComplete = true;
    expect(new TftpStateExpectACK(context).handle({ kind: 'ACK', opcode: 4, blocknumber: 9 }, '127.0.0.1', 1)).toBe(
      null,
    );
  });
});
