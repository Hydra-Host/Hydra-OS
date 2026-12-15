const ESC = String.fromCharCode(0x1b);
const ANSI_RE = new RegExp(`${ESC}(?:[@-Z\\\\-_]|\\[[0-?]*[ -/]*[@-~])`, 'g');
const STRAY_CSI = `${ESC}[01;01`;
const NUL = '\0';
const BACKSPACE = '\b';

export function decodeUtf8Ignore(buf: Buffer): string {
  let out = '';
  let i = 0;
  const n = buf.length;
  while (i < n) {
    const b0 = buf[i] as number;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i += 1;
      continue;
    }
    let seqLen = 0;
    let codepoint = 0;
    let minCp = 0;
    if ((b0 & 0xe0) === 0xc0) {
      seqLen = 2;
      codepoint = b0 & 0x1f;
      minCp = 0x80;
    } else if ((b0 & 0xf0) === 0xe0) {
      seqLen = 3;
      codepoint = b0 & 0x0f;
      minCp = 0x800;
    } else if ((b0 & 0xf8) === 0xf0) {
      seqLen = 4;
      codepoint = b0 & 0x07;
      minCp = 0x10000;
    } else {
      i += 1;
      continue;
    }
    if (i + seqLen > n) {
      i += 1;
      continue;
    }
    let valid = true;
    for (let k = 1; k < seqLen; k += 1) {
      const bk = buf[i + k] as number;
      if ((bk & 0xc0) !== 0x80) {
        valid = false;
        break;
      }
      codepoint = (codepoint << 6) | (bk & 0x3f);
    }
    if (!valid || codepoint < minCp || codepoint > 0x10ffff || (codepoint >= 0xd800 && codepoint <= 0xdfff)) {
      i += 1;
      continue;
    }
    if (codepoint <= 0xffff) {
      out += String.fromCharCode(codepoint);
    } else {
      const offset = codepoint - 0x10000;
      const hi = 0xd800 + (offset >> 10);
      const lo = 0xdc00 + (offset & 0x3ff);
      out += String.fromCharCode(hi, lo);
    }
    i += seqLen;
  }
  return out;
}

export function processBackspaces(text: string): string {
  const result: string[] = [];
  for (const char of text) {
    if (char === BACKSPACE) {
      if (result.length > 0) {
        result.pop();
      }
    } else {
      result.push(char);
    }
  }
  return result.join('');
}

export function processControlChars(text: string): string {
  let out = processBackspaces(text);
  out = out.replace(ANSI_RE, '');
  out = out.split(STRAY_CSI).join('');
  out = out.split(NUL).join('');
  return out;
}

export function detectSolKeyword(
  buffer: string,
  passStrings: readonly string[],
  failStrings: readonly string[],
): 'pass' | 'fail' | null {
  if (passStrings.some((kw) => buffer.includes(kw))) {
    return 'pass';
  }
  if (failStrings.some((kw) => buffer.includes(kw))) {
    return 'fail';
  }
  return null;
}

export function countChar(s: string, ch: string): number {
  let count = 0;
  let idx = s.indexOf(ch);
  while (idx !== -1) {
    count += 1;
    idx = s.indexOf(ch, idx + 1);
  }
  return count;
}

export function codePointLength(s: string): number {
  let n = 0;

  for (const _ of s) n += 1;
  return n;
}

export function sliceCodePointsTail(s: string, n: number): string {
  if (n <= 0) return '';
  const points: string[] = [];
  for (const ch of s) points.push(ch);
  if (points.length <= n) return s;
  return points.slice(points.length - n).join('');
}
