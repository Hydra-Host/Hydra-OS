export interface ByteRange {
  startByte: number;
  endByte: number;
}

function parseIntStrict(token: string): number | null {
  const trimmed = token.trim();
  if (trimmed.length === 0) return null;
  const n = Number.parseInt(trimmed, 10);
  if (Number.isNaN(n)) return null;
  return n;
}

export function parseRangeHeader(rangeHeader: string, fileSize: number): ByteRange | null {
  if (!rangeHeader.startsWith('bytes=')) return null;
  const rangeSpec = rangeHeader.slice(6);
  const dashIndex = rangeSpec.indexOf('-');
  if (dashIndex < 0) return null;

  const startPart = rangeSpec.slice(0, dashIndex);
  const endPart = rangeSpec.slice(dashIndex + 1);

  let startByte: number | null = null;
  let endByte: number | null = null;

  if (startPart !== '') {
    startByte = parseIntStrict(startPart);
    if (startByte === null) return null;
  }
  if (endPart !== '') {
    endByte = parseIntStrict(endPart);
    if (endByte === null) return null;
  } else {
    endByte = fileSize - 1;
  }

  if (startByte === null) {
    if (endPart === '') return null;
    const suffixLength = parseIntStrict(endPart);
    if (suffixLength === null) return null;
    startByte = Math.max(0, fileSize - suffixLength);
    endByte = fileSize - 1;
  }

  startByte = Math.max(0, Math.min(startByte, fileSize - 1));
  endByte = Math.max(startByte, Math.min(endByte ?? fileSize - 1, fileSize - 1));

  return { startByte, endByte };
}

export function firstHeaderValue(value: string | string[] | undefined): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return null;
}
