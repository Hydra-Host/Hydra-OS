// Proves the serial-console redaction screen masks secret-shaped text and leaves ordinary boot output alone.
import { describe, expect, it } from 'vitest';

import { createConsoleRedactor, redactConsoleLine } from '../sol-redaction.js';

const DASHES = '-'.repeat(5);
const pemMarker = (label: string): string => `${DASHES}${label} PRIVATE KEY${DASHES}`;

describe('redactConsoleLine', () => {
  it.each([
    ['PW=hunter2-marker', 'PW=***'],
    ['d-i passwd/root-password password=hunter2-marker', 'd-i passwd/root-password password=***'],
    ['user --name=ops --password=hunter2-marker --groups=wheel', 'user --name=ops --password=*** --groups=wheel'],
    ['luks_passphrase: "hunter2 marker"', 'luks_passphrase: ***'],
    ['BMC_PASSWORD = hunter2-marker', 'BMC_PASSWORD = ***'],
    ['export API_KEY=hunter2-marker', 'export API_KEY=***'],
    ['deployment_os_token=hunter2-marker rest', 'deployment_os_token=*** rest'],
    ['Authorization: Bearer hunter2-marker', 'Authorization: ***'],
    ['{"password": "hunter2-marker"}', '{"password": ***}'],
    ["'password': 'hunter2-marker'", "'password': ***"],
    ['AUTHORIZATION=hunter2-marker', 'AUTHORIZATION=***'],
    ['passwd: hunter2-marker', 'passwd: ***'],
    ['--pwd=hunter2-marker', '--pwd=***'],
    ['pass=hunter2-marker', 'pass=***'],
    ['--pass=hunter2-marker', '--pass=***'],
    ['curl https://ops:hunter2-marker@repo.internal/ks.cfg', 'curl https://ops:***@repo.internal/ks.cfg'],
    ['rootpw --plaintext hunter2-marker', 'rootpw --plaintext ***'],
    ['rootpw --iscrypted $6$saltsaltsalt$hashhashhashhashhashhash', 'rootpw --iscrypted ***'],
    ['root:$6$saltsaltsalt$hashhashhashhashhashhash:19000:0:99999:7:::', 'root:***:19000:0:99999:7:::'],
  ])('masks %s', (line, expected) => {
    expect(redactConsoleLine(line)).toBe(expected);
  });

  it.each([
    '[    0.000000] Command line: BOOT_IMAGE=/vmlinuz ro console=ttyS0,115200 ip=dhcp',
    '[  OK  ] Reached target Basic System.',
    'Password:',
    'ubuntu login:',
    'pwm-backlight: probe of backlight failed with error -22',
    'Fetching http://10.0.0.1:8080/api/discovery/vmlinuz... ok',
    'passthrough=on iommu=pt',
    'passwd: all authentication tokens updated successfully.',
    'passwd: password updated successfully',
    'passwd: Authentication token manipulation error',
    'PASS: disk_check',
  ])('leaves %s unchanged', (line) => {
    expect(redactConsoleLine(line)).toBe(line);
  });

  it('stays fast on a long unbroken line', () => {
    const line = 'a-'.repeat(100_000);
    const start = performance.now();
    expect(redactConsoleLine(line)).toBe(line);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('createConsoleRedactor', () => {
  it('masks every line of a private key block and resumes after it', () => {
    const redactor = createConsoleRedactor();
    const out = [
      'before',
      pemMarker('BEGIN OPENSSH'),
      'b3BlbnNzaC1rZXktdjEAAAAA',
      'hunter2markerhunter2marker',
      pemMarker('END OPENSSH'),
      'after',
    ].map((line) => redactor.redact(line));

    expect(out).toEqual(['before', '***', '***', '***', '***', 'after']);
  });

  it('resumes plain output when the end marker never arrives', () => {
    const redactor = createConsoleRedactor();
    redactor.redact(pemMarker('BEGIN RSA'));
    for (let i = 0; i < 128; i += 1) {
      expect(redactor.redact(`body ${i}`)).toBe('***');
    }

    expect(redactor.redact('boot continues')).toBe('boot continues');
  });
});
