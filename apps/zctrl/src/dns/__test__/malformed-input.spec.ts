// Pins where truncated, oversized and reserved-label packets and malformed resolv.conf lines are rejected,
// so the bounds-checked reads in protocol.ts and the regex-group guard in resolv-conf.ts keep the same rejection points.
import { describe, expect, it } from 'vitest';

import { DnsParseError, buildAResponse, parseQuery, skipName, skipQuestion, sliceQuestion } from '../protocol.js';
import { readResolvConfNameservers } from '../resolv-conf.js';

const HEADER = '123401000001000000000000';
const packet = (body: string): Buffer => Buffer.from(HEADER + body, 'hex');
const A_QUERY = packet('0662726f6b6b72036c616e0000010001');

describe('parseQuery rejects malformed question names', () => {
  it('rejects a header with no question bytes as a truncated qname', () => {
    expect(() => parseQuery(packet(''))).toThrow(new DnsParseError('truncated qname'));
  });

  it('rejects a label with no terminating zero octet as a truncated qname', () => {
    expect(() => parseQuery(packet('0161'))).toThrow(new DnsParseError('truncated qname'));
  });

  it('rejects a length octet that is the last byte of the packet', () => {
    expect(() => parseQuery(packet('03'))).toThrow(new DnsParseError('qname label runs past packet end'));
  });

  it('rejects the reserved 0x40 label type', () => {
    expect(() => parseQuery(packet('4000010001'))).toThrow(
      new DnsParseError('compression pointer in question section'),
    );
  });

  it('rejects a qname longer than 255 octets', () => {
    const label = '3f' + '61'.repeat(63);
    expect(() => parseQuery(packet(label.repeat(4) + '0000010001'))).toThrow(
      new DnsParseError('qname exceeds 255 octets'),
    );
  });
});

describe('sliceQuestion rejects malformed question names', () => {
  it('rejects a compression pointer', () => {
    expect(() => sliceQuestion(packet('c00c00010001'))).toThrow(
      new DnsParseError('compression pointer or reserved label type in question'),
    );
  });

  it('rejects the reserved 0x40 label type', () => {
    expect(() => sliceQuestion(packet('4000010001'))).toThrow(
      new DnsParseError('compression pointer or reserved label type in question'),
    );
  });

  it('rejects a name that runs past the packet end', () => {
    expect(() => sliceQuestion(packet('0161'))).toThrow(new DnsParseError('qname runs past packet end'));
  });

  it('rejects a label length that jumps past the packet end', () => {
    expect(() => sliceQuestion(packet('0a6162'))).toThrow(new DnsParseError('qname runs past packet end'));
  });

  it('rejects a missing qtype/qclass', () => {
    expect(() => sliceQuestion(packet('01610000'))).toThrow(new DnsParseError('truncated qtype/qclass'));
  });

  it('rejects a qname of 255 octets or more', () => {
    const label = '3f' + '61'.repeat(63);
    expect(() => sliceQuestion(packet(label.repeat(4) + '0000010001'))).toThrow(
      new DnsParseError('qname exceeds 255 octets'),
    );
  });
});

describe('skipName and skipQuestion return null on malformed input', () => {
  it('returns null for an empty name section', () => {
    expect(skipName(packet(''), 12)).toBeNull();
  });

  it('returns null for a label that jumps past the packet end', () => {
    expect(skipName(packet('036162'), 12)).toBeNull();
  });

  it('returns null for a compression pointer missing its second octet', () => {
    expect(skipName(packet('c0'), 12)).toBeNull();
  });

  it('returns null for a label length above 63', () => {
    expect(skipName(packet('4061'), 12)).toBeNull();
  });

  it('returns the offset after a root name and after a pointer', () => {
    expect(skipName(packet('00'), 12)).toBe(13);
    expect(skipName(packet('c00c'), 12)).toBe(14);
  });

  it('returns null for a question missing its qtype/qclass', () => {
    expect(skipQuestion(packet('000001'))).toBeNull();
  });
});

describe('buildAResponse rejects malformed IPv4 answers', () => {
  it.each(['10.0.0', '10.0.0.1.5', '10.0.0.256', '10.0.0.x', '10..0.1'])('rejects %s', (ip) => {
    expect(() => buildAResponse(A_QUERY, [ip], 60)).toThrow(new DnsParseError(`invalid IPv4 address: ${ip}`));
  });

  it('packs a valid address into the answer', () => {
    expect([...buildAResponse(A_QUERY, ['10.0.0.1'], 60).subarray(-4)]).toEqual([10, 0, 0, 1]);
  });
});

describe('readResolvConfNameservers skips malformed nameserver lines', () => {
  it('skips a nameserver directive with no address or with trailing tokens', () => {
    const contents = ['nameserver', 'nameserver ', 'nameserver 192.0.2.9 extra', 'nameserver\t192.0.2.7'].join('\n');
    expect(readResolvConfNameservers({ readFile: () => contents, selfIps: () => [] })).toEqual(['192.0.2.7']);
  });
});
