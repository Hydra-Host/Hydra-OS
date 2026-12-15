import { MAX_BLKSIZE, MIN_BLKSIZE } from './tftp-shared.js';

export class TftpValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValueError';
  }
}

export class TftpAssertionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssertionError';
  }
}

function strictInt(value: string | number): number {
  if (typeof value === 'number') {
    return Math.trunc(value);
  }
  const stripped = value.trim();
  if (stripped.length === 0 || !/^[+-]?\d+(_\d+)*$/.test(stripped)) {
    throw new TftpValueError(`invalid integer: ${JSON.stringify(value)}`);
  }
  return parseInt(stripped.replace(/_/g, ''), 10);
}

export function negotiateSupportedOptions(options: Record<string, string | number>): Record<string, string | number> {
  const accepted: Record<string, string | number> = {};
  for (const [option, value] of Object.entries(options)) {
    if (option === 'blksize') {
      const requested = strictInt(value);
      if (requested > MAX_BLKSIZE) {
        accepted['blksize'] = MAX_BLKSIZE;
      } else if (requested < MIN_BLKSIZE) {
        accepted['blksize'] = MIN_BLKSIZE;
      } else {
        accepted['blksize'] = value;
      }
    } else if (option === 'tsize') {
      accepted['tsize'] = 0;
    }
  }
  return accepted;
}
