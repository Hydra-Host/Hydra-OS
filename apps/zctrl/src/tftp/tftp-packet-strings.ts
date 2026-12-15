import type { DecodedErr } from './tftp-packet-types.js';

export function datStr(blocknumber: number, dataLen: number): string {
  let s = `DAT packet: block ${blocknumber}`;
  if (dataLen > 0) {
    s += `\n    data: ${dataLen} bytes`;
  }
  return s;
}

export function ackStr(blocknumber: number): string {
  return `ACK packet: block ${blocknumber}`;
}

const ERR_MSG_STRINGS: Record<number, string> = {
  1: "b'File not found'",
  2: "b'Access violation'",
  3: "b'Disk full or allocation exceeded'",
  4: "b'Illegal TFTP operation'",
  5: "b'Unknown transfer ID'",
  6: "b'File already exists'",
  7: "b'No such user'",
  8: "b'Failed to negotiate options'",
};

export function errStr(errorcode: number): string {
  const msg = ERR_MSG_STRINGS[errorcode] ?? '';
  return `ERR packet: errorcode = ${errorcode}\n    msg = ${msg}`;
}

export function oackStr(options: Record<string, string | number>): string {
  return `OACK packet:\n    options = ${dictStr(options)}`;
}

function dictStr(d: Record<string, string | number>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(d)) {
    const valStr = typeof v === 'string' ? JSON.stringify(v) : String(v);
    parts.push(`${JSON.stringify(k)}: ${valStr}`);
  }
  return `{${parts.join(', ')}}`;
}

export function errStrFromDecoded(pkt: DecodedErr): string {
  const msg = ERR_MSG_STRINGS[pkt.errorcode] ?? '';
  return `ERR packet: errorcode = ${pkt.errorcode}\n    msg = ${msg}`;
}
