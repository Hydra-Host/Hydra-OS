import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';

import { isRecord } from '@repo/utils';
import { afterEach, describe, expect, it } from 'vitest';

import { committedJsonUnder, gzipText } from '../../../__test__/load-corpus.js';
import { fixturePath, loadFixture, REDFISH_FIXTURES } from './corpus-document.js';
import { describeFixtures } from './corpus-tiers.js';
import { FIXTURE_PINS } from './fixture-index.js';
import {
  filterResponseHeaders,
  findUnredacted,
  type FixtureDocument,
  isNeverAllowed,
  readRedactionKey,
  REDACTED_TIMESTAMP,
  Redactor,
  SYNTHETIC_CERTIFICATE,
} from './redaction.js';
import { CORPUS_STACKS } from './stacks.js';

const KEY = Buffer.alloc(32, 7);
const SRC = resolve(__dirname, '..', '..', '..');
const TEST_CORPUS = resolve(SRC, '..', 'test-corpus');
const SRC_JSON_FLOOR = 6;
const TEST_CORPUS_JSON_FLOOR = 290;

function redactDocument(uri: string, body: Record<string, unknown>): FixtureDocument {
  const [document] = new Redactor(KEY).redactDocuments([{ uri, body }]);
  if (document === undefined) throw new Error('redactDocuments returned no document');
  return document;
}

function redactOne(body: Record<string, unknown>, uri = '/redfish/v1/Systems/1'): Record<string, unknown> {
  return redactDocument(uri, body).body;
}

function nonJsonRequestBodies(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((sum: number, item) => sum + nonJsonRequestBodies(item), 0);
  if (!isRecord(value)) return 0;
  const own = value['kind'] === 'request' && typeof value['body'] === 'string' ? 1 : 0;
  return Object.values(value).reduce((sum: number, child) => sum + nonJsonRequestBodies(child), own);
}

function withKeyFile(contents: string, check: (file: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), 'redaction-key-'));
  try {
    const file = join(directory, 'redaction.key');
    writeFileSync(file, contents, { mode: 0o600 });
    check(file);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function scanCommittedJson(root: string): { readonly files: number; readonly findings: readonly string[] } {
  const entries = committedJsonUnder(root);
  const findings = entries.flatMap(({ file, text }) => {
    const parsed: unknown = JSON.parse(text);
    const where = relative(root, file);
    const nonJson = nonJsonRequestBodies(parsed);
    return [
      ...findUnredacted(parsed).map((finding) => `${where} ${finding}`),
      ...(nonJson > 0 ? [`${where}: ${nonJson} non-JSON request bodies`] : []),
    ];
  });
  return { files: entries.length, findings };
}

describe('redactor positive controls', () => {
  it('rewrites a mac inside a firmware inventory name to a locally administered 02 mac', () => {
    const body = redactOne({ Name: 'Integrated NIC 1 Port 1 Partition 1 - 3C:FD:FE:A1:B2:C3' });

    expect(String(body['Name'])).toMatch(/^Integrated NIC 1 Port 1 Partition 1 - 02(:[0-9A-F]{2}){5}$/);
    expect(findUnredacted(body)).toEqual([]);
  });

  it('rewrites a colon-less mac inside a uefi device path and keeps the sentinel address', () => {
    const body = redactOne({ UefiDevicePath: 'PciRoot(0x0)/Pci(0x1,0x0)/MAC(3CFDFEA1B2C3,0x1)/IPv4(0.0.0.0)' });

    expect(String(body['UefiDevicePath'])).toMatch(/^PciRoot\(0x0\)\/Pci\(0x1,0x0\)\/MAC\(02[0-9A-F]{10},0x1\)\/IPv4\(0\.0\.0\.0\)$/);
    expect(findUnredacted(body)).toEqual([]);
  });

  it('rewrites a mac inside a registry ValueDisplayName and keeps the ValueName', () => {
    const body = redactOne({
      RegistryEntries: {
        Attributes: [
          {
            AttributeName: 'PxeDev1Interface',
            Value: [{ ValueName: 'NIC.Integrated.1-1-1', ValueDisplayName: 'Integrated NIC 1 Port 1: 3c:fd:fe:a1:b2:c3' }],
          },
        ],
      },
    });
    const text = JSON.stringify(body);

    expect(text).toContain('"ValueName":"NIC.Integrated.1-1-1"');
    expect(text).toMatch(/"ValueDisplayName":"Integrated NIC 1 Port 1: 02(:[0-9a-f]{2}){5}"/);
    expect(findUnredacted(body)).toEqual([]);
  });

  it('rewrites one identifier in a uri path segment, its @odata.id and its body field with one rendering', () => {
    const uri = '/redfish/v1/Systems/1/EthernetInterfaces/3C:FD:FE:A1:B2:C3';
    const document = redactDocument(uri, { '@odata.id': uri, MACAddress: '3C:FD:FE:A1:B2:C3' });
    const rendered = String(document.body['MACAddress']);

    expect(rendered).toMatch(/^02(:[0-9A-F]{2}){5}$/);
    expect(document.uri).toBe(`/redfish/v1/Systems/1/EthernetInterfaces/${rendered}`);
    expect(document.body['@odata.id']).toBe(document.uri);
  });

  it('renders uuids as version 8 and addresses into the documentation ranges', () => {
    const body = redactOne({
      UUID: '4c4c4544-0051-4e10-8051-b4c04f4e5933',
      Private: '10.20.30.40',
      Public: '8.8.8.8',
      Global: '2607:f8b0:4004:c07::64',
      LinkLocal: 'fe80::3efd:feff:fea1:b2c3',
    });

    expect(body['UUID']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(body['Private']).toMatch(/^198\.1[89]\.\d{1,3}\.40$/);
    expect(body['Public']).toMatch(/^203\.0\.113\.\d{1,3}$/);
    expect(body['Global']).toMatch(/^2001:db8(:[0-9a-f]{1,4}){6}$/);
    expect(body['LinkLocal']).toMatch(/^fe80::200(:[0-9a-f]{1,4}){3}$/);
    expect(findUnredacted(body)).toEqual([]);
  });

  it('keeps serial length and character class and renders host, user and email names', () => {
    const body = redactOne({
      SerialNumber: 'J9X4KQ2',
      HostName: 'node17.dc1.example.com',
      UserName: 'jdoe',
      Email: 'ops@example.com',
    });

    expect(body['SerialNumber']).toMatch(/^[A-Z]\d[A-Z]\d[A-Z]{2}\d$/);
    expect(body['SerialNumber']).not.toBe('J9X4KQ2');
    expect(body['HostName']).toMatch(/^host-[0-9a-f]{8}\.example\.test$/);
    expect(body['UserName']).toMatch(/^user-[0-9a-f]{8}$/);
    expect(body['Email']).toMatch(/^user-[0-9a-f]{8}@example\.test$/);
  });

  it('renders one value as a host name under a host key and as a serial under a serial key', () => {
    const body = redactOne({ HostName: '25SA00123', SerialNumber: '25SA00123' });

    expect(body['HostName']).toMatch(/^host-[0-9a-f]{8}$/);
    expect(body['SerialNumber']).toMatch(/^\d{2}[A-Z]{2}\d{5}$/);
    expect(body['SerialNumber']).not.toBe('25SA00123');
    expect(findUnredacted(body)).toEqual([]);
  });

  it('nulls credential values, blanks postal data, replaces certificates and pins timestamps', () => {
    const body = redactOne({
      Password: 'hunter22',
      IPMIKey: '0011223344556677',
      'Users.2.SHA256Password': '5e884898da28047151d0e56f8dc6292773603d0d6aabbdd62a11ef721d1542d8',
      CommunityString: 'not-public',
      PasswordChangeRequired: false,
      PostalAddress: { Country: 'US' },
      CertificateString: '-----BEGIN CERTIFICATE-----\nMIIBsz\n-----END CERTIFICATE-----\n',
      LastResetTime: '2025-07-11T09:14:48+00:00',
    });

    expect(body).toEqual({
      Password: null,
      IPMIKey: null,
      'Users.2.SHA256Password': null,
      CommunityString: null,
      PasswordChangeRequired: false,
      PostalAddress: {},
      CertificateString: SYNTHETIC_CERTIFICATE,
      LastResetTime: REDACTED_TIMESTAMP,
    });
  });
});

describe('redactor negative controls', () => {
  it('leaves version strings that look like ipv4 addresses untouched', () => {
    const body = { FirmwareVersion: '01.07.07.01', BiosVersion: '7.10.90.00', Version: '10.1.2.3', TpmFirmware: '7.2.3.1' };

    expect(redactOne(body)).toEqual(body);
  });

  it('leaves a Dell versioned firmware inventory id untouched in the uri and the body', () => {
    const uri = '/redfish/v1/UpdateService/FirmwareInventory/Installed-25227-7.10.90.00__iDRAC.Embedded.1-1';
    const document = redactDocument(uri, {
      Id: 'Installed-25227-7.10.90.00__iDRAC.Embedded.1-1',
      Version: '7.10.90.00',
    });

    expect(document.uri).toBe(uri);
    expect(document.body).toEqual({ Id: 'Installed-25227-7.10.90.00__iDRAC.Embedded.1-1', Version: '7.10.90.00' });
  });

  it('keeps placeholders and sentinel addresses verbatim', () => {
    const body = {
      SerialNumber: 'To Be Filled By O.E.M.',
      SKU: '',
      AssetTag: 'NULL',
      MACAddress: '00:00:00:00:00:00',
      UUID: '00000000-0000-0000-0000-000000000000',
      Address: '0.0.0.0',
      Gateway: '127.0.0.1',
      SubnetMask: '255.255.255.0',
      AutoAddress: '169.254.0.2',
    };

    expect(redactOne(body)).toEqual(body);
  });
});

describe('redaction guard', () => {
  it('rejects a secret-shaped value left under a credential-named key', () => {
    expect(() =>
      new Redactor(KEY).redactDocuments([{ uri: '/x', body: { BackupKey: 'a3f9c2d1e8b74f60a3f9c2d1e8b74f60' } }]),
    ).toThrow('redaction guard: a secret-shaped value remains under "BackupKey" in /x');
  });

  it('exempts action names, annotations, booleans and enum words', () => {
    const body = {
      Actions: { '#Bios.ChangePassword': { target: '/redfish/v1/Systems/1/Bios/Actions/Bios.ChangePassword' } },
      'Password@Redfish.AllowableValues': ['Disabled'],
      PasswordChangeRequired: false,
      KeySource: 'Internal',
    };

    expect(redactOne(body)).toEqual(body);
  });

  it('refuses a key shorter than 32 bytes', () => {
    expect(() => new Redactor(Buffer.alloc(16, 1))).toThrow('the redaction key needs at least 32 bytes');
  });

  it('refuses to rewrite documents before collect has run', () => {
    expect(() => new Redactor(KEY).rewriteDocuments([{ uri: '/x', body: {} }])).toThrow(
      'redaction guard: collect must run before rewriteDocuments',
    );
  });
});

describe('redaction key file', () => {
  it('reads a hex key file with a trailing newline', () => {
    withKeyFile(`${KEY.toString('hex')}\n`, (file) => {
      expect(readRedactionKey(file).equals(KEY)).toBe(true);
    });
  });

  it('refuses a short, odd-length or non-hex key file and names only the path', () => {
    for (const contents of ['00ff', `${KEY.toString('hex')}0`, 'not-a-redaction-key-'.repeat(4)]) {
      withKeyFile(contents, (file) => {
        expect(() => readRedactionKey(file)).toThrow(
          new Error(`${file} must hold a lowercase hex key of at least 32 bytes`),
        );
      });
    }
  });
});

describe('response header allowlist', () => {
  it('keeps only the allowlisted response headers', () => {
    expect(
      filterResponseHeaders({
        ETag: 'W/"1"',
        'Content-Type': 'application/json',
        Location: '/redfish/v1/TaskService/Tasks/1',
        Server: 'Apache',
        'X-Frame-Options': 'DENY',
      }),
    ).toEqual({ ETag: 'W/"1"', 'Content-Type': 'application/json', Location: '/redfish/v1/TaskService/Tasks/1' });
  });

  it('fails on a session cookie or an authentication challenge', () => {
    expect(() => filterResponseHeaders({ 'Set-Cookie': 'QSESSIONID=abc' })).toThrow(
      'response header Set-Cookie must never be stored',
    );
    expect(() => filterResponseHeaders({ 'WWW-Authenticate': 'Basic realm="bmc"' })).toThrow(
      'response header WWW-Authenticate must never be stored',
    );
  });
});

describe('scanner positive controls', () => {
  it('flags each raw identifier class', () => {
    const findings = findUnredacted({
      MACAddress: '3C:FD:FE:A1:B2:C3',
      UUID: '4c4c4544-0051-4e10-8051-b4c04f4e5933',
      Address: '10.20.30.40',
      HostName: 'node17',
      UserName: 'jdoe',
      Password: 'hunter22',
      Email: 'ops@example.com',
    });

    expect([...findings].sort()).toEqual(
      [
        '$.Address: ipv4',
        '$.Email: email',
        '$.HostName: host',
        '$.MACAddress: mac',
        '$.Password: credential value',
        '$.UUID: uuid',
        '$.UserName: user',
      ].sort(),
    );
  });

  it('flags a never-allowed resource', () => {
    expect(isNeverAllowed('/redfish/v1/Managers/iDRAC.Embedded.1/NetworkProtocol')).toBe(true);
    expect(isNeverAllowed('/redfish/v1/Managers/1/LogServices/Sel/Entries?$top=5')).toBe(true);
    expect(isNeverAllowed('/redfish/v1/Systems/1/Bios')).toBe(false);
  });

  it.each([
    '/redfish/v1/SessionService?$expand=.',
    '/redfish/v1/SessionService#Sessions',
    '/redfish/v1/AccountService?$expand=*($levels=1)',
    '/redfish/v1/CertificateService?$select=CertificateLocations',
    '/redfish/v1/Managers/1/NetworkProtocol?$select=SNMP',
    '/redfish/v1/Managers/1/NetworkProtocol/?$select=SNMP',
    '/redfish/v1/EventService/Subscriptions?$expand=.#Members',
  ])('flags the never-allowed resource in %s by its path', (uri) => {
    expect(isNeverAllowed(uri)).toBe(true);
  });

  it('keeps an allowed path with a query and still flags a query that names a never-allowed resource', () => {
    expect(isNeverAllowed('/redfish/v1/Systems/1/Bios?$select=Attributes')).toBe(false);
    expect(isNeverAllowed('/redfish/v1/Systems/1/Bios#/Attributes')).toBe(false);
    expect(isNeverAllowed('/redfish/v1/Managers/1?$select=NetworkProtocol/SNMP')).toBe(true);
  });

  it('flags the Dell and Supermicro OEM license resources and keeps the Dell system attributes', () => {
    expect(isNeverAllowed('/redfish/v1/Managers/iDRAC.Embedded.1/Oem/Dell/DellLicenses')).toBe(true);
    expect(isNeverAllowed('/redfish/v1/Managers/iDRAC.Embedded.1/Oem/Dell/DellLicenseManagementService')).toBe(true);
    expect(isNeverAllowed('/redfish/v1/Managers/iDRAC.Embedded.1/Oem/Dell/DellLicensableDevices')).toBe(true);
    expect(isNeverAllowed('/redfish/v1/Dell/Managers/iDRAC.Embedded.1/DellLicenseManagementService')).toBe(true);
    expect(isNeverAllowed('/redfish/v1/Managers/1/LicenseManager/QueryLicense')).toBe(true);
    expect(isNeverAllowed('/redfish/v1/Managers/iDRAC.Embedded.1/Oem/Dell/DellAttributes/System.Embedded.1')).toBe(
      false,
    );
  });
});

describeFixtures('committed fixtures', () => {
  for (const pin of FIXTURE_PINS) {
    it(`${pin.name} holds no raw identifier, credential value or never-allowed resource`, () => {
      const fixture = loadFixture(pin);

      expect(fixture.documents.filter((document) => isNeverAllowed(document.uri)).map((document) => document.uri)).toEqual([]);
      expect(findUnredacted(fixture)).toEqual([]);
    });
  }

  it('pins every gzip fixture under the corpus stack directories', () => {
    const stackDirectories = new Set(
      [...CORPUS_STACKS.map((stack) => stack.fixture), ...FIXTURE_PINS.map((pin) => pin.name)].map((name) => name.split('/')[0]),
    );
    const onDisk = committedJsonUnder(REDFISH_FIXTURES.directory)
      .map(({ file }) => file)
      .filter((file) => file.endsWith('.json.gz') && stackDirectories.has(relative(REDFISH_FIXTURES.directory, file).split(sep)[0]));

    expect(onDisk.sort()).toEqual(FIXTURE_PINS.map((pin) => fixturePath(pin.name)).sort());
  });
});

describe('committed json under the bridge source tree and test-corpus', () => {
  let planted = '';

  afterEach(() => {
    if (planted !== '') rmSync(planted, { recursive: true, force: true });
    planted = '';
  });

  it('holds no raw identifier and no non-JSON request body in any .json or .json.gz file under src', () => {
    const scan = scanCommittedJson(SRC);

    expect(scan.files).toBeGreaterThanOrEqual(SRC_JSON_FLOOR);
    expect(scan.findings).toEqual([]);
  });

  it.skipIf(!existsSync(TEST_CORPUS))('holds none in any .json or .json.gz file under test-corpus', () => {
    const scan = scanCommittedJson(TEST_CORPUS);

    expect(scan.files).toBeGreaterThanOrEqual(TEST_CORPUS_JSON_FLOOR);
    expect(scan.findings).toEqual([]);
  });

  it('fails on a raw identifier and a non-JSON request body planted in a nested gzip file', () => {
    planted = mkdtempSync(join(tmpdir(), 'redaction-scan-'));
    const file = join('vendor', 'nested', 'planted.json.gz');
    mkdirSync(join(planted, 'vendor', 'nested'), { recursive: true });
    writeFileSync(
      join(planted, file),
      gzipText(JSON.stringify({ exchanges: [{ kind: 'request', body: 'a=1', response: { MACAddress: '3C:FD:FE:A1:B2:C3' } }] })),
    );

    expect(scanCommittedJson(planted)).toEqual({
      files: 1,
      findings: [`${file} $.exchanges[0].response.MACAddress: mac`, `${file}: 1 non-JSON request bodies`],
    });
  });

  it('refuses gzip data under a name that is not .json.gz', () => {
    planted = mkdtempSync(join(tmpdir(), 'redaction-scan-'));
    writeFileSync(join(planted, 'planted.bin'), gzipText('{}'));

    expect(() => committedJsonUnder(planted)).toThrow('holds gzip data under a name that is not .json.gz');
  });
});
