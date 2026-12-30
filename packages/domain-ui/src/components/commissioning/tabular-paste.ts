import type { ScannedDevice } from '@repo/api-client';
import { canonicalMac, isIpv4 } from '@repo/utils';

import { deviceKey, formatMacInput, identityKey, normalizeMac, type DeviceCredentials } from './model';

export const PASTE_FIELD_LABELS = {
  bmcIp: 'BMC IP',
  bmcMac: 'BMC MAC',
  serial: 'Serial',
  nicMac: 'NIC MAC',
  bmcUsername: 'Username',
  bmcPassword: 'Password',
  osIp: 'OS IP',
} as const;
export type PasteField = keyof typeof PASTE_FIELD_LABELS;

// what says which detected server a row is about, most certain first; found by the cells, whatever the header says
const MATCH_FIELDS = ['bmcIp', 'bmcMac', 'serial', 'nicMac'] as const;
type MatchField = (typeof MATCH_FIELDS)[number];
const FILL_FIELDS = ['bmcUsername', 'bmcPassword', 'osIp', 'bmcMac'] as const;

const MATCH_NORMALIZE: Record<MatchField, (cell: string) => string> = {
  bmcIp: (cell) => identityKey(null, cell),
  bmcMac: normalizeMac,
  serial: (cell) => cell.toLowerCase(),
  nicMac: normalizeMac,
};

// in order of preference when two cut the sheet equally well; a run of spaces is how a terminal or a chat aligns columns,
// and four of them is a tab it rewrote, which keeps an empty cell where a run would swallow it
const SEPARATORS = ['\t', ',', ';', '    ', / {2,}/, / +/] as const;
const OOB_HEADER = /bmc|ipmi|oob|outofband|drac|ilo|mgmt|management|redfish|xcc|imm|cimc/;
// a sheet can also hold the login of the installed OS or of a switch; the BMC one wins when both are there
const OTHER_SYSTEM_HEADER = /^os|host|ssh|switch|pdu|kvm/;
const HEADER_WORD = /user|usr|login|account|pass|pwd|secret|serial|servicetag|mac|address|^ip|ip$|bmc|ipmi|rack|name/;
const loginScore = (header: string) => 2 + Number(OOB_HEADER.test(header)) - Number(OTHER_SYSTEM_HEADER.test(header));

// how well a header, lowercased and stripped to letters and digits, names a column that only its title can identify
const HEADER_SCORE: Record<(typeof FILL_FIELDS)[number], (header: string) => number> = {
  bmcUsername: (header) => (/user|usr|login|account|uname/.test(header) ? loginScore(header) : 0),
  bmcPassword: (header) => (/pass|pwd|^pw$|secret/.test(header) ? loginScore(header) : 0),
  // of a private and a public address column the private one is taken first
  osIp: (header) =>
    /^ip|ip$|addr/.test(header) &&
    /^os|host|server|node|public|private|primary/.test(header) &&
    !OOB_HEADER.test(header) &&
    !header.includes('mac')
      ? 1 + Number(header.includes('private'))
      : 0,
  // a plain "MAC" column is taken as the BMC's unless its title says it is a NIC's
  bmcMac: (header) =>
    header.includes('mac') ? 1 + Number(OOB_HEADER.test(header)) - Number(/nic|eth|pxe|^os|host|data/.test(header)) : 0,
};

// a misspelled title still names its column; short words are left out because they sit one letter from ordinary ones
const LOGIN_TITLES: Partial<Record<PasteField, string[]>> = {
  bmcUsername: ['username', 'account'],
  bmcPassword: ['password', 'passwd'],
};
// what BMCs ship with, for finding the username column of a sheet that has no titles
const COMMON_USERNAMES = new Set(['root', 'admin', 'administrator', 'userid', 'hpadmin', 'sysadmin', 'ubnt']);

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, at) => at);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min((row[j] ?? 0) + 1, (next[j - 1] ?? 0) + 1, (row[j - 1] ?? 0) + Number(a[i - 1] !== b[j - 1]));
    }
    row = next;
  }
  return row[b.length] ?? 0;
}

function isMisspelledTitle(field: PasteField, cell: string): boolean {
  const words = cell.toLowerCase().split(/[^a-z0-9]+/);
  return (LOGIN_TITLES[field] ?? []).some((title) =>
    words.some((word) => editDistance(word, title) <= (title.length < 8 ? 1 : 2)),
  );
}

export interface PasteMatch {
  /** The sheet columns put to use, in sheet order, each with its header cell or its position. */
  columns: Array<{ field: PasteField; header: string }>;
  /** The fields whose column no title named, so the operator must check them. */
  guessed: PasteField[];
  /** Matched rows whose BMC MAC cell was needed and is not a MAC address, so nothing was filled from it. */
  invalidMacs: number;
  /** Rows whose columns name two different detected servers, so nothing was filled from them. */
  conflictingRows: number;
  rowCount: number;
  matchedDevices: number;
  /** What each matched device gains, by device key; a value the device already holds is left out. */
  patches: Record<string, Partial<DeviceCredentials>>;
}

export function matchPastedRows(
  text: string,
  devices: ScannedDevice[],
  getCreds: (key: string) => DeviceCredentials,
): PasteMatch {
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '');
  const tables = SEPARATORS.map((separator) =>
    lines.map((line) => {
      if (typeof separator !== 'string') return line.trim().split(separator);
      // CSV quoting: a cell that opens with a quote keeps its separators, and a doubled quote in it is one quote
      const cells: string[] = [];
      let cell = '';
      let quoted = false;
      for (let at = 0; at < line.length; at++) {
        if (line[at] === '"' && quoted && line[at + 1] === '"') cell += line.charAt(at++);
        else if (line[at] === '"' && (quoted || cell.trim() === '')) quoted = !quoted;
        else if (line.startsWith(separator, at) && !quoted) {
          cells.push(cell);
          cell = '';
          at += separator.length - 1;
        } else cell += line.charAt(at);
      }
      return [...cells, cell];
    }),
  );
  // the separator of the sheet is the one that cuts the most lines into the same number of columns
  const agreement = tables.map((rows) => {
    const linesByWidth = new Map<number, number>();
    for (const row of rows) if (row.length > 1) linesByWidth.set(row.length, (linesByWidth.get(row.length) ?? 0) + 1);
    return Math.max(0, ...linesByWidth.values());
  });
  const table = (tables[agreement.indexOf(Math.max(...agreement))] ?? []).map((row) => row.map((cell) => cell.trim()));

  // the header is the row near the top with the most column titles; title lines above it are not data
  const squash = (cell: string) => cell.toLowerCase().replace(/[^a-z0-9]/g, '');
  const titles = table
    .slice(0, 5)
    .map((row) =>
      row.some((cell) => isIpv4(cell) || canonicalMac(cell) !== null)
        ? 0
        : row.filter(
            (cell) =>
              HEADER_WORD.test(squash(cell)) ||
              isMisspelledTitle('bmcUsername', cell) ||
              isMisspelledTitle('bmcPassword', cell),
          ).length,
    );
  const headerIndex = Math.max(...titles, 0) === 0 ? -1 : titles.indexOf(Math.max(...titles));
  const header = (table[headerIndex] ?? []).map(squash);
  const dataRows = table.slice(headerIndex + 1);

  const known: Record<MatchField, Map<string, ScannedDevice>> = {
    bmcIp: new Map(),
    bmcMac: new Map(),
    serial: new Map(),
    nicMac: new Map(),
  };
  // a value two scanned devices share, like a placeholder serial, names neither of them
  const shared: Array<[MatchField, string]> = [];
  for (const d of devices) {
    for (const [field, value] of [
      ['bmcIp', d.bmcIp],
      ['bmcMac', d.bmcMac],
      ['nicMac', d.nicMac],
      ['serial', d.serial],
      ['serial', d.boardSerial],
      ['serial', d.chassisSerial],
    ] as const) {
      if (!value) continue;
      const key = MATCH_NORMALIZE[field](value);
      if ((known[field].get(key) ?? d) !== d) shared.push([field, key]);
      known[field].set(key, d);
    }
  }
  for (const [field, key] of shared) known[field].delete(key);

  const columnOf = new Map<PasteField, number>();
  const width = Math.max(0, ...table.map((row) => row.length));
  const claim = (field: PasteField, score: (index: number) => number) => {
    let best = 0;
    for (let index = 0; index < width; index++) {
      if ([...columnOf.values()].includes(index) || score(index) <= best) continue;
      best = score(index);
      columnOf.set(field, index);
    }
  };
  for (const field of MATCH_FIELDS) {
    claim(
      field,
      (index) => dataRows.filter((row) => known[field].has(MATCH_NORMALIZE[field](row[index] ?? ''))).length,
    );
  }
  for (const field of FILL_FIELDS) {
    if (columnOf.has(field)) continue;
    claim(
      field,
      (index) =>
        HEADER_SCORE[field](header[index] ?? '') || Number(isMisspelledTitle(field, table[headerIndex]?.[index] ?? '')),
    );
  }

  // the other address column of a sheet with a private and a public one, for a row whose private cell is empty
  const osIpFallback = header.findIndex(
    (title, index) => ![...columnOf.values()].includes(index) && HEADER_SCORE.osIp(title) > 0,
  );

  // with no title to go by the login columns are a guess: the column of usernames BMCs ship with, or the first of
  // exactly two columns of text, and then the text beside it
  const guessed: PasteField[] = [];
  const textColumns = () =>
    Array.from({ length: width }, (_, index) => index).filter(
      (index) =>
        ![...columnOf.values()].includes(index) &&
        dataRows.some((row) => row[index]) &&
        !dataRows.some((row) => isIpv4(row[index] ?? '') || canonicalMac(row[index] ?? '') !== null),
    );
  if (!columnOf.has('bmcUsername')) {
    const free = textColumns();
    claim('bmcUsername', (index) =>
      free.includes(index)
        ? dataRows.filter((row) => COMMON_USERNAMES.has((row[index] ?? '').toLowerCase())).length
        : 0,
    );
    const [firstFree] = free;
    if (!columnOf.has('bmcUsername') && !columnOf.has('bmcPassword') && free.length === 2 && firstFree !== undefined) {
      columnOf.set('bmcUsername', firstFree);
    }
    if (columnOf.has('bmcUsername')) guessed.push('bmcUsername');
  }
  const usernameIndex = columnOf.get('bmcUsername');
  if (!columnOf.has('bmcPassword') && usernameIndex !== undefined) {
    const beside = textColumns().find((index) => index > usernameIndex);
    if (beside !== undefined) {
      columnOf.set('bmcPassword', beside);
      guessed.push('bmcPassword');
    }
  }

  const cell = (row: string[], field: PasteField) => {
    const index = columnOf.get(field);
    return index === undefined ? '' : (row[index] ?? '');
  };

  const patches: Record<string, Partial<DeviceCredentials>> = {};
  const matched = new Set<string>();
  let invalidMacs = 0;
  let conflictingRows = 0;
  for (const row of dataRows) {
    const named = new Set(
      MATCH_FIELDS.flatMap((field) => known[field].get(MATCH_NORMALIZE[field](cell(row, field))) ?? []),
    );
    // a stale sheet can give one server's address beside another's MAC; neither gets that row's login
    if (named.size > 1) conflictingRows++;
    const [device] = named;
    if (device === undefined || named.size > 1) continue;
    const key = deviceKey(device);
    matched.add(key);
    const creds = { ...getCreds(key), ...patches[key] };
    const mac = cell(row, 'bmcMac');
    if (!device.bmcMac && mac !== '' && canonicalMac(mac) === null) invalidMacs++;
    const pasted = {
      bmcUsername: cell(row, 'bmcUsername'),
      bmcPassword: cell(row, 'bmcPassword'),
      // a cell of a misread column is not an address, and must not reach the form as one
      osIp: [cell(row, 'osIp'), row[osIpFallback] ?? ''].find((address) => isIpv4(address)) ?? '',
      // the scan's own bmc mac wins; a pasted one only fills the gap
      bmcMac: device.bmcMac || canonicalMac(mac) === null ? '' : formatMacInput(mac),
    };
    for (const field of FILL_FIELDS) {
      if (pasted[field] !== '' && pasted[field] !== creds[field]) {
        patches[key] = { ...patches[key], [field]: pasted[field] };
      }
    }
  }

  return {
    columns: [...columnOf]
      .sort(([, a], [, b]) => a - b)
      .map(([field, index]) => ({ field, header: table[headerIndex]?.[index] || `column ${index + 1}` })),
    guessed,
    invalidMacs,
    conflictingRows,
    rowCount: dataRows.length,
    matchedDevices: matched.size,
    patches,
  };
}
