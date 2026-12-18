// proves pasted spreadsheet rows reach the right detected server whatever the column layout, and never
// overwrite what the scan already knows. setup: three scanned devices, one without a scanned bmc mac.
import { describe, expect, it } from 'vitest';

import type { ScannedDevice } from '@repo/api-client';

import { EMPTY_CREDS, type DeviceCredentials } from '../model';
import { matchPastedRows } from '../tabular-paste';

function device(over: Partial<ScannedDevice>): ScannedDevice {
  return {
    id: null,
    bmcMac: '',
    bmcIp: '',
    nicMac: '',
    nicIp: '',
    hasIpmi: true,
    hasRedfish: true,
    serial: '',
    boardSerial: '',
    chassisSerial: '',
    manufacturer: '',
    enriched: false,
    enrichmentRead: 'ok',
    commissioningStatus: 'Detected',
    ...over,
  };
}

const devices = [
  device({ bmcIp: '10.0.0.11', bmcMac: 'AA:00:00:00:00:11', serial: 'SN11' }),
  device({ bmcIp: '10.0.0.12', bmcMac: 'AA:00:00:00:00:12', chassisSerial: 'SN12' }),
  device({ bmcIp: '10.0.0.13' }),
];
const noCreds = () => EMPTY_CREDS;
const sheet = (...rows: string[][]) => rows.map((row) => row.join('\t')).join('\r\n');

describe('matchPastedRows', () => {
  it('fills credentials for the servers whose BMC IP a row names, and counts the rows that name none', () => {
    const match = matchPastedRows(
      sheet(
        ['Rack', 'IPMI IP', 'IPMI User', 'IPMI Password'],
        ['A1', '10.0.0.11', 'root', 'one'],
        ['A2', '10.0.0.12', 'admin', 'two'],
        ['A3', '10.0.0.99', 'admin', 'nine'],
      ),
      devices,
      noCreds,
    );

    expect(match.columns).toEqual([
      { field: 'bmcIp', header: 'IPMI IP' },
      { field: 'bmcUsername', header: 'IPMI User' },
      { field: 'bmcPassword', header: 'IPMI Password' },
    ]);
    expect(match.rowCount).toBe(3);
    expect(match.matchedDevices).toBe(2);
    expect(match.patches).toEqual({
      '10.0.0.11': { bmcUsername: 'root', bmcPassword: 'one' },
      '10.0.0.12': { bmcUsername: 'admin', bmcPassword: 'two' },
    });
  });

  it('matches by BMC MAC in any notation and by any of the serials', () => {
    const match = matchPastedRows(
      sheet(
        ['Serial', 'BMC MAC', 'Username', 'Password'],
        ['', 'aa-00-00-00-00-11', 'root', 'one'],
        ['sn12', '', 'root', 'two'],
      ),
      devices,
      noCreds,
    );

    expect(Object.keys(match.patches)).toEqual(['10.0.0.11', '10.0.0.12']);
  });

  it('finds the match column by its content when the header does not say which IP it is', () => {
    const match = matchPastedRows(
      sheet(['IP', 'Username', 'Password'], ['10.0.0.13', 'root', 'three']),
      devices,
      noCreds,
    );

    expect(match.columns.map((column) => column.field)).toEqual(['bmcIp', 'bmcUsername', 'bmcPassword']);
    expect(match.patches).toEqual({ '10.0.0.13': { bmcUsername: 'root', bmcPassword: 'three' } });
  });

  it('takes the private address for the OS IP when the sheet also holds a public one', () => {
    const match = matchPastedRows(
      sheet(['BMC IP', 'Primary Public IP', 'Primary Private IP'], ['10.0.0.11', '192.0.2.11', '192.168.1.11']),
      devices,
      noCreds,
    );

    expect(match.patches).toEqual({ '10.0.0.11': { osIp: '192.168.1.11' } });
  });

  it('leaves a MAC address column titled primary to the BMC MAC', () => {
    const match = matchPastedRows(
      sheet(['BMC IP', 'Primary MAC Address', 'Public IP Address'], ['10.0.0.13', 'bb:00:00:00:00:13', '192.0.2.13']),
      devices,
      noCreds,
    );

    expect(match.patches).toEqual({ '10.0.0.13': { bmcMac: 'BB:00:00:00:00:13', osIp: '192.0.2.13' } });
  });

  it('falls back to the public address on a row that gives no private one', () => {
    const match = matchPastedRows(
      sheet(
        ['BMC IP', 'Public IP', 'Private IP'],
        ['10.0.0.11', '192.0.2.11', '192.168.1.11'],
        ['10.0.0.12', '192.0.2.12', ''],
      ),
      devices,
      noCreds,
    );

    expect(match.patches).toEqual({ '10.0.0.11': { osIp: '192.168.1.11' }, '10.0.0.12': { osIp: '192.0.2.12' } });
  });

  it('fills a BMC MAC only where the scan found none, and the OS IP wherever one is given', () => {
    const match = matchPastedRows(
      sheet(
        ['BMC IP', 'BMC MAC', 'OS IP'],
        ['10.0.0.11', 'bb:00:00:00:00:11', '192.168.1.11'],
        ['10.0.0.13', 'bb0000000013', ''],
      ),
      devices,
      noCreds,
    );

    expect(match.patches).toEqual({
      '10.0.0.11': { osIp: '192.168.1.11' },
      '10.0.0.13': { bmcMac: 'BB:00:00:00:00:13' },
    });
  });

  it('leaves out a server that already holds every pasted value, so applying does not unvalidate it', () => {
    const saved: DeviceCredentials = { ...EMPTY_CREDS, bmcUsername: 'root', bmcPassword: 'one' };
    const match = matchPastedRows(
      sheet(['BMC IP', 'Username', 'Password'], ['10.0.0.11', 'root', 'one'], ['10.0.0.12', 'root', '']),
      devices,
      (key) => (key === '10.0.0.11' ? saved : EMPTY_CREDS),
    );

    expect(match.matchedDevices).toBe(2);
    expect(match.patches).toEqual({ '10.0.0.12': { bmcUsername: 'root' } });
  });

  it('reads columns aligned with spaces, a misspelled header and MACs that are not MACs', () => {
    const match = matchPastedRows(
      [
        'Bmc Mac    Mmc ip    username    password',
        'AA:BB:CC:DD:EE:FF:00    10.0.0.11    admin    Pass',
        'AA:BB:CC:DD:EE:FF:01    10.0.0.12    admin    Pass',
      ].join('\n'),
      devices,
      noCreds,
    );

    expect(match.columns).toEqual([
      { field: 'bmcMac', header: 'Bmc Mac' },
      { field: 'bmcIp', header: 'Mmc ip' },
      { field: 'bmcUsername', header: 'username' },
      { field: 'bmcPassword', header: 'password' },
    ]);
    expect(match.patches).toEqual({
      '10.0.0.11': { bmcUsername: 'admin', bmcPassword: 'Pass' },
      '10.0.0.12': { bmcUsername: 'admin', bmcPassword: 'Pass' },
    });
  });

  it('reads columns separated by single spaces when nothing wider separates them', () => {
    const match = matchPastedRows('ip user pass\n10.0.0.13 root three', devices, noCreds);

    expect(match.patches).toEqual({ '10.0.0.13': { bmcUsername: 'root', bmcPassword: 'three' } });
  });

  it('names a headerless column by its position', () => {
    const match = matchPastedRows(sheet(['x', '10.0.0.11']), devices, noCreds);

    expect(match.columns).toEqual([{ field: 'bmcIp', header: 'column 2' }]);
  });

  it('reads raw CSV with quoted cells, whatever the column order and the columns nobody asked for', () => {
    const match = matchPastedRows(
      [
        '\uFEFFAsset,Rack,"Admin Password",Notes,"iDRAC Address",Login',
        'A-11,R1,"p,w ""one""","spare, do not ship",10.0.0.11,root',
        'A-12,R1,two,,10.0.0.12,admin',
      ].join('\r\n'),
      devices,
      noCreds,
    );

    expect(match.columns).toEqual([
      { field: 'bmcPassword', header: 'Admin Password' },
      { field: 'bmcIp', header: 'iDRAC Address' },
      { field: 'bmcUsername', header: 'Login' },
    ]);
    expect(match.patches).toEqual({
      '10.0.0.11': { bmcUsername: 'root', bmcPassword: 'p,w "one"' },
      '10.0.0.12': { bmcUsername: 'admin', bmcPassword: 'two' },
    });
  });

  it('reads semicolon-separated CSV and keeps a quote inside a password', () => {
    const match = matchPastedRows('ip;user;pwd\n10.0.0.11;root;a"b;c\n10.0.0.12;root;x', devices, noCreds);

    expect(match.patches['10.0.0.11']).toEqual({ bmcUsername: 'root', bmcPassword: 'a"b' });
  });

  it('keeps commas inside tab-separated cells', () => {
    const match = matchPastedRows(sheet(['BMC', 'User', 'Pass'], ['10.0.0.11', 'root', 'a,b,c,d']), devices, noCreds);

    expect(match.patches).toEqual({ '10.0.0.11': { bmcUsername: 'root', bmcPassword: 'a,b,c,d' } });
  });

  it('skips title lines above the header row', () => {
    const match = matchPastedRows(
      sheet(
        ['Delivery 42', '', ''],
        ['exported 2026-12-09', '', ''],
        ['Addr', 'Account', 'Secret'],
        ['10.0.0.12', 'root', 'two'],
      ),
      devices,
      noCreds,
    );

    expect(match.rowCount).toBe(1);
    expect(match.patches).toEqual({ '10.0.0.12': { bmcUsername: 'root', bmcPassword: 'two' } });
  });

  it('takes the BMC login when the sheet also holds the login of the installed OS', () => {
    const match = matchPastedRows(
      sheet(
        ['OS user', 'OS password', 'Host', 'IPMI user', 'IPMI password'],
        ['ubuntu', 'os-secret', '10.0.0.11', 'ADMIN', 'bmc-secret'],
      ),
      devices,
      noCreds,
    );

    expect(match.patches).toEqual({ '10.0.0.11': { bmcUsername: 'ADMIN', bmcPassword: 'bmc-secret' } });
  });

  it('trusts the cells over a header that names the wrong thing', () => {
    const match = matchPastedRows(
      sheet(['BMC IP', 'OOB', 'User', 'Password'], ['172.16.0.9', '10.0.0.11', 'root', 'one']),
      devices,
      noCreds,
    );

    expect(match.columns[0]).toEqual({ field: 'bmcIp', header: 'OOB' });
    expect(Object.keys(match.patches)).toEqual(['10.0.0.11']);
  });

  it('matches a server by the MAC of its NIC when the sheet has nothing else of it', () => {
    const match = matchPastedRows(
      sheet(['MAC', 'User', 'Password'], ['cc:00:00:00:00:13', 'root', 'three']),
      [...devices, device({ bmcIp: '10.0.0.14', nicMac: 'CC:00:00:00:00:13' })],
      noCreds,
    );

    expect(match.columns[0]).toEqual({ field: 'nicMac', header: 'MAC' });
    expect(match.patches).toEqual({ '10.0.0.14': { bmcUsername: 'root', bmcPassword: 'three' } });
  });

  it('reads misspelled login titles, but not an ordinary word one letter from a short one', () => {
    const match = matchPastedRows(
      sheet(['Addres', 'Used', 'BMC Usernme', 'Pasword'], ['10.0.0.11', 'yes', 'root', 'one']),
      devices,
      noCreds,
    );

    expect(match.columns).toEqual([
      { field: 'bmcIp', header: 'Addres' },
      { field: 'bmcUsername', header: 'BMC Usernme' },
      { field: 'bmcPassword', header: 'Pasword' },
    ]);
    expect(match.guessed).toEqual([]);
    expect(match.patches).toEqual({ '10.0.0.11': { bmcUsername: 'root', bmcPassword: 'one' } });
  });

  it('guesses the login columns of a sheet without titles from the usernames BMCs ship with', () => {
    const match = matchPastedRows(
      sheet(['rack-1', '10.0.0.11', 'node-11', 'ADMIN', 'one'], ['rack-1', '10.0.0.12', 'node-12', 'root', 'two']),
      devices,
      noCreds,
    );

    expect(match.guessed).toEqual(['bmcUsername', 'bmcPassword']);
    expect(match.columns.slice(1)).toEqual([
      { field: 'bmcUsername', header: 'column 4' },
      { field: 'bmcPassword', header: 'column 5' },
    ]);
    expect(match.patches).toEqual({
      '10.0.0.11': { bmcUsername: 'ADMIN', bmcPassword: 'one' },
      '10.0.0.12': { bmcUsername: 'root', bmcPassword: 'two' },
    });
  });

  it('guesses username then password when a sheet without titles has exactly two columns of text', () => {
    const match = matchPastedRows(sheet(['10.0.0.11', 'operator', 'one']), devices, noCreds);

    expect(match.guessed).toEqual(['bmcUsername', 'bmcPassword']);
    expect(match.patches).toEqual({ '10.0.0.11': { bmcUsername: 'operator', bmcPassword: 'one' } });
  });

  it('does not guess when the text columns of a sheet without titles could be anything', () => {
    const match = matchPastedRows(sheet(['10.0.0.11', 'node-11', 'operator', 'one']), devices, noCreds);

    expect(match.guessed).toEqual([]);
    expect(match.patches).toEqual({});
  });

  it('fills a missing BMC MAC from a column titled only MAC, but not from one titled as a NIC', () => {
    const plain = matchPastedRows(sheet(['IP', 'MAC'], ['10.0.0.13', 'bb:00:00:00:00:13']), devices, noCreds);
    const nic = matchPastedRows(sheet(['IP', 'eth0 MAC'], ['10.0.0.13', 'bb:00:00:00:00:13']), devices, noCreds);

    expect(plain.patches).toEqual({ '10.0.0.13': { bmcMac: 'BB:00:00:00:00:13' } });
    expect(nic.patches).toEqual({});
  });

  it('counts a needed BMC MAC that is not a MAC address and fills nothing from it', () => {
    const match = matchPastedRows(
      sheet(['Bmc Mac', 'Bmc ip'], ['AA:BB:CC:DD:EE:FF:00', '10.0.0.13'], ['AA:BB:CC:DD:EE:FF:00', '10.0.0.11']),
      devices,
      noCreds,
    );

    expect(match.invalidMacs).toBe(1);
    expect(match.patches).toEqual({});
  });

  it('treats a first row of data as data', () => {
    const match = matchPastedRows(sheet(['10.0.0.11', 'password1']), devices, noCreds);

    expect(match.rowCount).toBe(1);
    expect(match.matchedDevices).toBe(1);
    expect(match.patches).toEqual({});
  });

  it('reads comma-separated rows when nothing is tab-separated', () => {
    const match = matchPastedRows('bmc ip,user,pass\n10.0.0.12,root,two\n', devices, noCreds);

    expect(match.patches).toEqual({ '10.0.0.12': { bmcUsername: 'root', bmcPassword: 'two' } });
  });

  it.each([
    ['tabs', '\t'],
    ['the four spaces a terminal turns a tab into', '    '],
  ])('reads a handover sheet with blank cells, notes and rows of no server, cut by %s', (_, separator) => {
    const rows = [
      ['Site Location', 'Device ID', 'IPMI Interface MAC', 'IPMI User', 'IPMI Password', 'IPMI IP Address'],
      ['R1-8/13', 'Node 1', 'aa:00:00:00:00:11', 'ADMIN', 'p@ss*one!', '10.0.0.11'],
      ['', 'Node 2', '', '', '', ''],
      ['', 'GPU-00003', 'bb:00:00:00:00:13', 'admin', 'three#3', '10.0.0.13'],
      ['', 'GPU-00002', 'AA:00:00:00:00:12', 'admin', 'two', '10.0.0.12'],
    ];
    const tail = [
      ['Public IP address', 'Private IP Address', 'Primary 10G NIC MAC Address', 'Notes', '', ''],
      ['192.0.2.11', '', 'CC:00:00:00:00:11', 'Provisioned and Listed.', '', ''],
      ['', '', '', 'Waiting on a new chassis.', '', ''],
      ['', '', 'cc:00:00:00:00:13', 'New Server Please Onboard!', '', ''],
      ['192.0.2.12', '', 'CC:00:00:00:00:12', '', '', ''],
    ];
    const match = matchPastedRows(
      rows.map((row, at) => [...row, ...tail[at]].join(separator)).join('\n') + `\n${separator.repeat(11)}\n`,
      devices,
      noCreds,
    );

    expect(match.columns).toEqual([
      { field: 'bmcMac', header: 'IPMI Interface MAC' },
      { field: 'bmcUsername', header: 'IPMI User' },
      { field: 'bmcPassword', header: 'IPMI Password' },
      { field: 'bmcIp', header: 'IPMI IP Address' },
      { field: 'osIp', header: 'Private IP Address' },
    ]);
    expect(match.guessed).toEqual([]);
    expect(match.matchedDevices).toBe(3);
    expect(match.patches).toEqual({
      '10.0.0.11': { bmcUsername: 'ADMIN', bmcPassword: 'p@ss*one!', osIp: '192.0.2.11' },
      '10.0.0.12': { bmcUsername: 'admin', bmcPassword: 'two', osIp: '192.0.2.12' },
      '10.0.0.13': { bmcUsername: 'admin', bmcPassword: 'three#3', bmcMac: 'BB:00:00:00:00:13' },
    });
  });

  it('fills no OS IP from a cell that is not an address', () => {
    const match = matchPastedRows(
      sheet(['BMC IP', 'Host IP'], ['10.0.0.11', 'dhcp'], ['10.0.0.12', '192.0.2.12']),
      devices,
      noCreds,
    );

    expect(match.patches).toEqual({ '10.0.0.12': { osIp: '192.0.2.12' } });
  });

  it('fills nothing from a row whose BMC IP names one server and whose BMC MAC names another', () => {
    const match = matchPastedRows(
      sheet(
        ['BMC IP', 'BMC MAC', 'User', 'Password'],
        ['10.0.0.13', 'AA:00:00:00:00:12', 'root', 'stale'],
        ['10.0.0.11', 'AA:00:00:00:00:11', 'root', 'one'],
      ),
      devices,
      noCreds,
    );

    expect(match.conflictingRows).toBe(1);
    expect(match.matchedDevices).toBe(1);
    expect(match.patches).toEqual({ '10.0.0.11': { bmcUsername: 'root', bmcPassword: 'one' } });
  });

  it('matches no server by a serial that two scanned servers report', () => {
    const match = matchPastedRows(
      sheet(['Serial', 'User', 'Password'], ['To Be Filled By O.E.M.', 'root', 'pw'], ['SN11', 'root', 'one']),
      [
        ...devices,
        device({ bmcIp: '10.0.0.14', serial: 'To Be Filled By O.E.M.' }),
        device({ bmcIp: '10.0.0.15', serial: 'To Be Filled By O.E.M.' }),
      ],
      noCreds,
    );

    expect(match.matchedDevices).toBe(1);
    expect(match.patches).toEqual({ '10.0.0.11': { bmcUsername: 'root', bmcPassword: 'one' } });
  });

  it('still matches a server whose own serials repeat one value, and none of three that share one', () => {
    const match = matchPastedRows(
      sheet(['Serial', 'User', 'Password'], ['SN16', 'root', 'sixteen'], ['NONE', 'root', 'pw']),
      [
        device({ bmcIp: '10.0.0.16', serial: 'SN16', boardSerial: 'SN16' }),
        device({ bmcIp: '10.0.0.17', serial: 'NONE' }),
        device({ bmcIp: '10.0.0.18', serial: 'NONE' }),
        device({ bmcIp: '10.0.0.19', chassisSerial: 'NONE' }),
      ],
      noCreds,
    );

    expect(match.patches).toEqual({ '10.0.0.16': { bmcUsername: 'root', bmcPassword: 'sixteen' } });
  });

  it('reads columns set apart by runs of two or three spaces', () => {
    const match = matchPastedRows('ip  user   pass\n10.0.0.13  root   three\n10.0.0.12   admin  two', devices, noCreds);

    expect(match.patches).toEqual({
      '10.0.0.13': { bmcUsername: 'root', bmcPassword: 'three' },
      '10.0.0.12': { bmcUsername: 'admin', bmcPassword: 'two' },
    });
  });

  it('counts a server once when the sheet repeats it, and lets the later row win', () => {
    const match = matchPastedRows(
      sheet(['BMC IP', 'User', 'Password'], ['10.0.0.11', 'root', 'old'], ['10.0.0.11', 'root', 'new']),
      devices,
      noCreds,
    );

    expect(match.rowCount).toBe(2);
    expect(match.matchedDevices).toBe(1);
    expect(match.patches).toEqual({ '10.0.0.11': { bmcUsername: 'root', bmcPassword: 'new' } });
  });
});
