// Pins how the BOOTP, option and frame parsers treat truncated, malformed and out-of-range input.
// Packets and frames are built byte by byte so each case reaches exactly one rejection point.
import { describe, expect, it } from 'vitest';

import {
  DhcpParseError,
  OPT_HOSTNAME,
  OPT_MESSAGE_TYPE,
  OPT_OVERLOAD,
  OPT_VENDOR_CLASS,
  encodeIp,
  parseOptions,
} from '../dhcp-options.js';
import { BROADCAST_MAC, FrameParseError, onesComplementSum, parseFrame } from '../l2/frame.js';
import { FILE_OFFSET, MAGIC_COOKIE, OPTIONS_OFFSET, SNAME_OFFSET, macToBytes, parsePacket } from '../protocol.js';

const CHADDR = [0x00, 0x0b, 0x82, 0x01, 0xfc, 0x42];
const HI = [0x68, 0x69];

function bootRequest(options: number[], mutate?: (packet: Buffer) => void): Buffer {
  const packet = Buffer.alloc(OPTIONS_OFFSET + options.length);
  packet[0] = 1;
  packet[1] = 1;
  packet[2] = 6;
  Buffer.from(CHADDR).copy(packet, 28);
  packet.writeUInt32BE(MAGIC_COOKIE, 236);
  Buffer.from(options).copy(packet, OPTIONS_OFFSET);
  mutate?.(packet);
  return packet;
}

interface RawFrameParams {
  ethertype?: number;
  versionIhl?: number;
  ipOptions?: number[];
  protocol?: number;
  totalLen?: number;
  udpLen?: number;
  payload?: number[];
  truncateTo?: number;
  corruptChecksum?: boolean;
}

function rawFrame(p: RawFrameParams = {}): Buffer {
  const ipOptions = Buffer.from(p.ipOptions ?? []);
  const payload = Buffer.from(p.payload ?? [1, 2, 3, 4]);
  const ihlBytes = 20 + ipOptions.length;
  const frame = Buffer.alloc(14 + ihlBytes + 8 + payload.length);
  BROADCAST_MAC.copy(frame, 0);
  Buffer.from([0x02, 0, 0, 0, 0, 0x01]).copy(frame, 6);
  frame.writeUInt16BE(p.ethertype ?? 0x0800, 12);
  frame[14] = p.versionIhl ?? 0x40 | (ihlBytes / 4);
  frame.writeUInt16BE(p.totalLen ?? ihlBytes + 8 + payload.length, 16);
  frame[22] = 64;
  frame[23] = p.protocol ?? 17;
  Buffer.from([10, 0, 0, 1]).copy(frame, 26);
  Buffer.from([255, 255, 255, 255]).copy(frame, 30);
  ipOptions.copy(frame, 34);
  const udpStart = 14 + ihlBytes;
  frame.writeUInt16BE(68, udpStart);
  frame.writeUInt16BE(67, udpStart + 2);
  frame.writeUInt16BE(p.udpLen ?? 8 + payload.length, udpStart + 4);
  payload.copy(frame, udpStart + 8);
  const checksum = onesComplementSum(frame.subarray(14, 14 + ihlBytes));
  frame.writeUInt16BE(p.corruptChecksum === true ? checksum ^ 0x1 : checksum, 24);
  return Buffer.from(frame.subarray(0, p.truncateTo ?? frame.length));
}

describe('parsePacket on a malformed BOOTP header', () => {
  it.each([0, 1, 28, 100, OPTIONS_OFFSET - 1])('rejects a %i-byte packet as shorter than the fixed header', (len) => {
    const packet = bootRequest([]).subarray(0, len);
    expect(() => parsePacket(packet)).toThrow(DhcpParseError);
    expect(() => parsePacket(packet)).toThrow(`packet ${len} shorter than minimum ${OPTIONS_OFFSET}`);
  });

  it('rejects a bad magic cookie', () => {
    const packet = bootRequest([], (p) => p.writeUInt32BE(0xdeadbeef, 236));
    expect(() => parsePacket(packet)).toThrow('bad magic cookie 0xdeadbeef');
  });

  it.each([0, 2, 255])('rejects op %i', (op) => {
    expect(() => parsePacket(bootRequest([], (p) => (p[0] = op)))).toThrow(`op ${op} is not BOOTREQUEST`);
  });

  it.each([17, 100, 255])('rejects hlen %i above the 16-byte chaddr field', (hlen) => {
    expect(() => parsePacket(bootRequest([], (p) => (p[2] = hlen)))).toThrow(
      `hlen ${hlen} exceeds 16-byte chaddr field`,
    );
  });

  it('rejects hlen 0 and htype 0', () => {
    expect(() => parsePacket(bootRequest([], (p) => (p[2] = 0)))).toThrow('htype 1 with hlen 0 is invalid');
    expect(() => parsePacket(bootRequest([], (p) => (p[1] = 0)))).toThrow('htype 0 with hlen 6 is invalid');
  });

  it('reads the full chaddr field at hlen 16', () => {
    const msg = parsePacket(
      bootRequest([], (p) => {
        p[2] = 16;
        p.fill(0xab, 28, 44);
      }),
    );
    expect(msg.hlen).toBe(16);
    expect(msg.chaddr).toBe(Array(16).fill('ab').join(':'));
  });

  it('reads chaddr only up to hlen', () => {
    const msg = parsePacket(
      bootRequest([], (p) => {
        p[2] = 3;
        p.fill(0xff, 31, 44);
      }),
    );
    expect(msg.chaddr).toBe('00:0b:82');
  });

  it('parses a header-only packet with no options', () => {
    const msg = parsePacket(bootRequest([]));
    expect(msg.options.size).toBe(0);
    expect(msg.messageType).toBeNull();
    expect(msg).toMatchObject({ op: 1, htype: 1, hlen: 6, hops: 0, ciaddr: '0.0.0.0', chaddr: '00:0b:82:01:fc:42' });
  });

  it('decodes every fixed header field', () => {
    const msg = parsePacket(
      bootRequest([], (p) => {
        p[3] = 7;
        p.writeUInt32BE(0x01020304, 4);
        p.writeUInt16BE(9, 8);
        p.writeUInt16BE(0x8001, 10);
        Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]).copy(p, 12);
      }),
    );
    expect(msg).toMatchObject({
      hops: 7,
      xid: 0x01020304,
      secs: 9,
      flags: 0x8001,
      broadcast: true,
      ciaddr: '1.2.3.4',
      yiaddr: '5.6.7.8',
      siaddr: '9.10.11.12',
      giaddr: '13.14.15.16',
    });
  });
});

describe('parsePacket on malformed options', () => {
  it('rejects an option whose length runs past the packet', () => {
    expect(() => parsePacket(bootRequest([OPT_MESSAGE_TYPE, 10, 1]))).toThrow(
      'option 53 length 10 runs past packet end',
    );
  });

  it('rejects an option code in the last byte with no length byte', () => {
    expect(() => parsePacket(bootRequest([OPT_MESSAGE_TYPE]))).toThrow(
      `truncated option header for code 53 at offset ${OPTIONS_OFFSET}`,
    );
  });

  it('accepts options with no END', () => {
    const msg = parsePacket(bootRequest([OPT_MESSAGE_TYPE, 1, 3, OPT_HOSTNAME, 2, ...HI]));
    expect(msg.messageType).toBe(3);
    expect(msg.options.get(OPT_HOSTNAME)).toEqual(Buffer.from(HI));
  });

  it('skips PAD bytes mid-stream', () => {
    const msg = parsePacket(bootRequest([0, 0, OPT_MESSAGE_TYPE, 1, 1, 0, OPT_HOSTNAME, 2, ...HI, 255]));
    expect(msg.messageType).toBe(1);
    expect(msg.options.get(OPT_HOSTNAME)).toEqual(Buffer.from(HI));
    expect(msg.options.has(0)).toBe(false);
  });

  it('stops at END mid-stream and ignores malformed bytes after it', () => {
    const msg = parsePacket(bootRequest([OPT_MESSAGE_TYPE, 1, 1, 255, OPT_HOSTNAME, 200, 0x68]));
    expect(msg.messageType).toBe(1);
    expect(msg.options.has(OPT_HOSTNAME)).toBe(false);
    expect(msg.options.size).toBe(1);
  });

  it('treats END as the first option as an empty option set', () => {
    const msg = parsePacket(bootRequest([255, OPT_MESSAGE_TYPE, 1, 1]));
    expect(msg.options.size).toBe(0);
    expect(msg.messageType).toBeNull();
  });

  it('returns a null messageType for a zero-length message-type option', () => {
    const msg = parsePacket(bootRequest([OPT_MESSAGE_TYPE, 0, 255]));
    expect(msg.messageType).toBeNull();
    expect(msg.options.get(OPT_MESSAGE_TYPE)).toEqual(Buffer.alloc(0));
  });

  it('concatenates duplicate option codes in order', () => {
    const msg = parsePacket(bootRequest([OPT_HOSTNAME, 1, 0x68, OPT_HOSTNAME, 1, 0x69, 255]));
    expect(msg.options.get(OPT_HOSTNAME)).toEqual(Buffer.from(HI));
  });
});

describe('parsePacket option overload (option 52)', () => {
  it('reads options from the file field when bit 1 is set', () => {
    const msg = parsePacket(
      bootRequest([OPT_OVERLOAD, 1, 1, OPT_MESSAGE_TYPE, 1, 1, 255], (p) =>
        Buffer.from([OPT_HOSTNAME, 2, ...HI, 255]).copy(p, FILE_OFFSET),
      ),
    );
    expect(msg.options.get(OPT_HOSTNAME)).toEqual(Buffer.from(HI));
    expect(msg.messageType).toBe(1);
  });

  it('reads options from the sname field when bit 2 is set', () => {
    const msg = parsePacket(
      bootRequest([OPT_OVERLOAD, 1, 2, 255], (p) => Buffer.from([OPT_HOSTNAME, 2, ...HI, 255]).copy(p, SNAME_OFFSET)),
    );
    expect(msg.options.get(OPT_HOSTNAME)).toEqual(Buffer.from(HI));
  });

  it('reads both fields when bits 1 and 2 are set', () => {
    const msg = parsePacket(
      bootRequest([OPT_OVERLOAD, 1, 3, 255], (p) => {
        Buffer.from([OPT_HOSTNAME, 2, ...HI, 255]).copy(p, FILE_OFFSET);
        Buffer.from([OPT_VENDOR_CLASS, 1, 0x50, 255]).copy(p, SNAME_OFFSET);
      }),
    );
    expect(msg.options.get(OPT_HOSTNAME)).toEqual(Buffer.from(HI));
    expect(msg.options.get(OPT_VENDOR_CLASS)).toEqual(Buffer.from([0x50]));
  });

  it('ignores a field whose bit is not set', () => {
    const msg = parsePacket(
      bootRequest([OPT_OVERLOAD, 1, 2, 255], (p) => Buffer.from([OPT_HOSTNAME, 2, ...HI, 255]).copy(p, FILE_OFFSET)),
    );
    expect(msg.options.has(OPT_HOSTNAME)).toBe(false);
  });

  it('keeps the main-area value over an overloaded duplicate', () => {
    const msg = parsePacket(
      bootRequest([OPT_OVERLOAD, 1, 1, OPT_HOSTNAME, 1, 0x7a, 255], (p) =>
        Buffer.from([OPT_HOSTNAME, 2, ...HI, 255]).copy(p, FILE_OFFSET),
      ),
    );
    expect(msg.options.get(OPT_HOSTNAME)).toEqual(Buffer.from([0x7a]));
  });

  it('drops a malformed overloaded field and keeps the main options', () => {
    const msg = parsePacket(
      bootRequest([OPT_OVERLOAD, 1, 1, OPT_MESSAGE_TYPE, 1, 3, 255], (p) =>
        Buffer.from([OPT_VENDOR_CLASS, 1, 0x50, OPT_HOSTNAME, 200, ...HI]).copy(p, FILE_OFFSET),
      ),
    );
    expect(msg.messageType).toBe(3);
    expect(msg.options.has(OPT_HOSTNAME)).toBe(false);
    expect(msg.options.has(OPT_VENDOR_CLASS)).toBe(false);
  });

  it('bounds the file field at the cookie even when an option runs into it', () => {
    const msg = parsePacket(
      bootRequest([OPT_OVERLOAD, 1, 1, 255], (p) => {
        p.fill(0, FILE_OFFSET, 236);
        p[234] = OPT_HOSTNAME;
        p[235] = 4;
      }),
    );
    expect(msg.options.has(OPT_HOSTNAME)).toBe(false);
  });

  it('ignores a zero-length overload option and unknown overload bits', () => {
    const fileHost = (p: Buffer): void => {
      Buffer.from([OPT_HOSTNAME, 2, ...HI, 255]).copy(p, FILE_OFFSET);
    };
    expect(parsePacket(bootRequest([OPT_OVERLOAD, 0, 255], fileHost)).options.has(OPT_HOSTNAME)).toBe(false);
    expect(parsePacket(bootRequest([OPT_OVERLOAD, 1, 4, 255], fileHost)).options.has(OPT_HOSTNAME)).toBe(false);
  });
});

describe('parseOptions bounds', () => {
  it('rejects an option that runs past the end bound even when the buffer continues', () => {
    const buf = Buffer.from([OPT_HOSTNAME, 2, ...HI, 255]);
    expect(() => parseOptions(buf, 0, 3)).toThrow('option 12 length 2 runs past packet end');
  });

  it('rejects an option header cut by the end bound', () => {
    const buf = Buffer.from([OPT_HOSTNAME, 2, ...HI]);
    expect(() => parseOptions(buf, 0, 1)).toThrow('truncated option header for code 12 at offset 0');
  });

  it('returns no options for an empty range', () => {
    expect(parseOptions(Buffer.from([OPT_HOSTNAME, 2, ...HI]), 2, 2).size).toBe(0);
  });

  it('detaches values from the source buffer', () => {
    const buf = Buffer.from([OPT_HOSTNAME, 2, ...HI]);
    const value = parseOptions(buf, 0).get(OPT_HOSTNAME);
    buf[2] = 0;
    expect(value).toEqual(Buffer.from(HI));
  });
});

describe('macToBytes and encodeIp on malformed text', () => {
  it.each(['', 'zz:00:00:00:00:00', 'aa:bb:', '001:02:03:04:05:06', 'a b:00'])('rejects MAC %j', (mac) => {
    expect(() => macToBytes(mac)).toThrow(`invalid MAC address: ${mac}`);
  });

  it('accepts single-digit and dash-separated MAC octets', () => {
    expect(macToBytes('0:1:2:a:b:c')).toEqual(Buffer.from([0, 1, 2, 10, 11, 12]));
    expect(macToBytes('AA-bb-0C')).toEqual(Buffer.from([0xaa, 0xbb, 0x0c]));
  });

  it.each(['1.2.3', '1.2.3.4.5', '01.2.3.4', '256.0.0.1', ' 1.2.3.4', '1.2.3.-1', '1..3.4', ''])(
    'rejects IPv4 %j',
    (ip) => {
      expect(() => encodeIp(ip)).toThrow(`invalid IPv4 address: ${ip}`);
    },
  );

  it('encodes a valid IPv4 address', () => {
    expect(encodeIp('255.0.10.1')).toEqual(Buffer.from([255, 0, 10, 1]));
  });
});

describe('parseFrame on malformed frames', () => {
  it.each([0, 1, 13])('rejects a %i-byte frame shorter than Ethernet', (len) => {
    expect(() => parseFrame(Buffer.alloc(len))).toThrow(FrameParseError);
    expect(() => parseFrame(Buffer.alloc(len))).toThrow(`frame too short for Ethernet header: ${len} < 14`);
  });

  it.each([0x86dd, 0x0806, 0x8100])('rejects ethertype %i', (ethertype) => {
    expect(() => parseFrame(rawFrame({ ethertype }))).toThrow(`unexpected ethertype 0x${ethertype.toString(16)}`);
  });

  it.each([14, 20, 33])('rejects a %i-byte frame shorter than the IPv4 header', (len) => {
    expect(() => parseFrame(rawFrame({ truncateTo: len }))).toThrow(`frame too short for IPv4 header: ${len}`);
  });

  it('rejects a non-4 IP version', () => {
    expect(() => parseFrame(rawFrame({ versionIhl: 0x65 }))).toThrow('IPv4 version 6 is not 4');
  });

  it.each([
    [0x40, 0],
    [0x44, 16],
  ])('rejects versionIhl %i with IHL below 5', (versionIhl, ihl) => {
    expect(() => parseFrame(rawFrame({ versionIhl }))).toThrow(`IPv4 IHL ${ihl} is less than minimum 20`);
  });

  it('rejects an IHL that runs past the frame', () => {
    expect(() => parseFrame(rawFrame({ versionIhl: 0x4f }))).toThrow('frame too short for IPv4 header with IHL 60');
  });

  it('rejects a total length too short to hold a UDP header', () => {
    expect(() => parseFrame(rawFrame({ totalLen: 24 }))).toThrow('IPv4 total length 24 too short for UDP');
  });

  it('rejects a frame cut inside the UDP header', () => {
    expect(() => parseFrame(rawFrame({ truncateTo: 38 }))).toThrow(
      'frame truncated: IPv4 total length 32, available 24',
    );
  });

  it('rejects a bad IPv4 header checksum', () => {
    expect(() => parseFrame(rawFrame({ corruptChecksum: true }))).toThrow('bad IPv4 header checksum');
  });

  it('rejects a non-UDP protocol', () => {
    expect(() => parseFrame(rawFrame({ protocol: 6 }))).toThrow('IPv4 protocol 6 is not UDP (17)');
  });

  it('rejects a UDP length below the header size', () => {
    expect(() => parseFrame(rawFrame({ udpLen: 4 }))).toThrow('UDP length 4 is less than header size 8');
  });

  it('rejects a UDP length past the IPv4 payload', () => {
    expect(() => parseFrame(rawFrame({ udpLen: 13 }))).toThrow('UDP length 13 exceeds IPv4 payload');
  });

  it('parses a frame with IPv4 options and trims the payload to the UDP length', () => {
    const parsed = parseFrame(rawFrame({ ipOptions: [1, 1, 1, 0], udpLen: 10 }));
    expect(parsed.payload).toEqual(Buffer.from([1, 2]));
    expect(parsed.srcPort).toBe(68);
    expect(parsed.dstPort).toBe(67);
    expect(parsed.srcIp).toEqual(Buffer.from([10, 0, 0, 1]));
    expect(parsed.isBroadcast).toBe(true);
  });

  it('ignores Ethernet padding past the IPv4 total length', () => {
    const frame = Buffer.concat([rawFrame(), Buffer.alloc(18, 0xee)]);
    expect(parseFrame(frame).payload).toEqual(Buffer.from([1, 2, 3, 4]));
  });
});

describe('onesComplementSum', () => {
  it.each([
    [[], 0xffff],
    [[0x01], 0xfeff],
    [[0x12, 0x34, 0x56], 0x97cb],
    [[0xff, 0xff, 0xff, 0xff], 0x0000],
    [[0x45, 0x00, 0x00, 0x1c], 0xbae3],
  ])('sums %j to %i', (input, expected) => {
    expect(onesComplementSum(Buffer.from(input))).toBe(expected);
  });
});
