// Proves the serial-console redaction screen masks secret-shaped text and leaves ordinary boot output alone.
import { describe, expect, it } from 'vitest';

import { createConsoleRedactor, redactConsoleLine } from '../sol-redaction.js';

const DASHES = '-'.repeat(5);
const pemMarker = (label: string): string => `${DASHES}${label} PRIVATE KEY${DASHES}`;


// credential-shaped samples are assembled at run time so no scanner sees one as a literal
const sample = (...parts: string[]): string => parts.join('');
const JWT = sample('ey', 'JhbGciOiJIUzI1NiJ9.', 'ey', 'JzdWIiOiIxMjM0NTY3ODkwIn0.sigsig-marker');
const STRIPE_SECRET = sample('sk_', 'live_', 'abcdefghijklmnop');
const STRIPE_RESTRICTED = sample('rk_', 'live_', 'abcdefghijklmnop');
const CURL_USER = sample('ad', 'min');
const GITLAB_TOKEN = sample('glpat', '-abcdefghijklmnopqrstu');

const FORM_ROWS: ReadonlyArray<readonly [string, string]> = [
  ['mysql -u root --password hunter2-marker', 'mysql -u root --password ***'],
  ['curl --passwd hunter2-marker --token tok-marker x', 'curl --passwd *** --token *** x'],
  ['run --pass hunter2-marker --secret s3-marker end', 'run --pass *** --secret *** end'],
  ['run --passphrase "hunter2 marker" end', 'run --passphrase *** end'],
  ['mysql -u root -phunter2-marker db', 'mysql -u root -p*** db'],
  ['mysql -u root -p hunter2-marker', 'mysql -u root -p ***'],
  ['sshpass -p hunter2-marker ssh root@host', 'sshpass -p *** ssh root@host'],
  ['racadm -r 10.0.0.9 -u root -p hunter2-marker getsysinfo', 'racadm -r 10.0.0.9 -u root -p *** getsysinfo'],
  ['ipmitool -I lanplus -H h -U admin -P hunter2-marker power on', 'ipmitool -I lanplus -H h -U admin -P *** power on'],
  ['echo "root:hunter2-marker" | chpasswd', 'echo "root:***" | chpasswd'],
  ['echo root:hunter2-marker | chpasswd -e', 'echo root:*** | chpasswd -e'],
  ['echo hunter2-marker | passwd --stdin root', 'echo *** | passwd --stdin root'],
  ["printf '%s\\n' hunter2-marker | sudo passwd --stdin root", "printf '%s\\n' *** | sudo passwd --stdin root"],
  ['printf "root:hunter2-marker\\n" | chpasswd', 'printf "root:***" | chpasswd'],
  ['chpasswd <<< "root:hunter2-marker"', 'chpasswd <<< "root:***"'],
  ['d-i passwd/root-password password hunter2-marker', 'd-i passwd/root-password password ***'],
  ['d-i passwd/user-password-again password hunter2-marker', 'd-i passwd/user-password-again password ***'],
  ['d-i netcfg/wireless_wpa string hunter2-marker x', 'd-i netcfg/wireless_wpa string ***'],
  ['d-i partman-crypto/passphrase string hunter2-marker', 'd-i partman-crypto/passphrase string ***'],
  ['user --name=ops --password hunter2-marker --groups=wheel', 'user --name=ops --password *** --groups=wheel'],
  ['username admin password 7 0822455D0A16', 'username admin password 7 ***'],
  ['username admin secret 5 hunter2-marker', 'username admin secret 5 ***'],
  ['enable secret 5 hunter2-marker', 'enable secret 5 ***'],
  ['enable password hunter2-marker', 'enable password ***'],
  ['snmp-server community hunter2-marker RO', 'snmp-server community *** RO'],
  ['rocommunity hunter2-marker default', 'rocommunity *** default'],
  [' key-string 7 hunter2-marker', ' key-string 7 ***'],
  ['wpa-psk hunter2-marker', 'wpa-psk ***'],
  ['psk="hunter2 marker"', 'psk=***'],
  ['Generated password for ubuntu: hunter2-marker', 'Generated password for ubuntu: ***'],
  ['Your new password is: hunter2-marker', 'Your new password is: ***'],
  ['[sudo] password for ops: hunter2-marker', '[sudo] password for ops: ***'],
  [`jwt ${JWT} x`, 'jwt *** x'],
  ['token ghp_abcdefghijklmnopqrstuvwxyz0123456789 x', 'token *** x'],
  ['t gho_abcdefghijklmnopqrstuvwxyz0123456789 ghs_abcdefghijklmnopqrstuvwxyz0123456789', 't *** ***'],
  [`t github_pat_11ABCDEFG0abcdefghijklmnopqrstu ${GITLAB_TOKEN}`, 't *** ***'],
  ['AKIAIOSFODNN7EXAMPLE and ASIAIOSFODNN7EXAMPLE', '*** and ***'],
  [`xoxb-1234567890-abcdefghij ${STRIPE_SECRET} ${STRIPE_RESTRICTED}`, '*** *** ***'],
  ['hvs.CAESIabcdefghijklmnopqrstuv npm_abcdefghijklmnopqrstuvwxyz0123456789', '*** ***'],
  ['password="a\\"b marker" tail', 'password=*** tail'],
  ['password="abc marker', 'password=***'],
  ["password='it'\\''s marker' tail", 'password=*** tail'],
  ['token: "x marker" rest', 'token: *** rest'],
  ['openstack --os-password hunter2-marker server list', 'openstack --os-password *** server list'],
  ['keystone-manage bootstrap --bootstrap-password hunter2-marker', 'keystone-manage bootstrap --bootstrap-password ***'],
  ['setup --root-password hunter2-marker --admin-pass h2-marker', 'setup --root-password *** --admin-pass ***'],
  ['run --client-secret hunter2-marker --api-token t-marker', 'run --client-secret *** --api-token ***'],
  ['run -password hunter2-marker', 'run -password ***'],
  ['run --db_password "hunter2 marker" end', 'run --db_password *** end'],
  ['Please enter passphrase for disk crypt (luks-1234): hunter2-marker', 'Please enter passphrase for disk crypt (luks-1234): ***'],
  ["Enter passphrase for key '/root/.ssh/id_rsa': hunter2-marker", "Enter passphrase for key '/root/.ssh/id_rsa': ***"],
  ['Enter password for user root: hunter2-marker', 'Enter password for user root: ***'],
  ['Retype new password: hunter2-marker', 'Retype new password: ***'],
  ['root password set to: hunter2-marker', 'root password set to: ***'],
  ['username admin password hunter2-marker', 'username admin password ***'],
  ['username admin secret hunter2-marker', 'username admin secret ***'],
  ['username admin privilege 15 password hunter2-marker', 'username admin privilege 15 password ***'],
  ['username admin privilege 15 password 0 hunter2-marker', 'username admin privilege 15 password 0 ***'],
  ['enable secret level 15 0 hunter2-marker', 'enable secret level 15 0 ***'],
  ['set snmp community hunter2-marker authorization read-only', 'set snmp community *** authorization read-only'],
  ['wpa-psk "hunter2 marker"', 'wpa-psk ***'],
  ['wpa-passphrase "hunter2 marker"', 'wpa-passphrase ***'],
  ['enable secret 0 "hunter2 marker"', 'enable secret 0 ***'],
  ['snmp-server community "hunter2 marker" RO', 'snmp-server community *** RO'],
  ['key-string 7 "hunter2 marker" x', 'key-string 7 *** x'],
  ['mysql-server mysql-server/root_password password hunter2-marker', 'mysql-server mysql-server/root_password password ***'],
  ['mysqldump -u root -phunter2-marker db', 'mysqldump -u root -p*** db'],
  ['mysqladmin -u root password hunter2-marker', 'mysqladmin -u root password ***'],
  ['echo hunter2-marker | sudo -S apt-get install -y foo', 'echo *** | sudo -S apt-get install -y foo'],
  ['echo root:hunter2-marker | sudo -u root chpasswd', 'echo root:*** | sudo -u root chpasswd'],
  ['echo root:hunter2-marker | sudo -E -u root passwd', 'echo root:*** | sudo -E -u root passwd'],
  ['echo root:hunter2-marker | sudo -k chpasswd', 'echo root:*** | sudo -k chpasswd'],
  ['echo root:hunter2-marker | sudo --user=root chpasswd', 'echo root:*** | sudo --user=root chpasswd'],
  ['echo hunter2-marker | sudo --prompt=x --stdin true', 'echo *** | sudo --prompt=x --stdin true'],
  ['echo "root:hunter2|marker" | chpasswd', 'echo "root:***" | chpasswd'],
  ['MYSQL_PWD=hunter2-marker mysql', 'MYSQL_PWD=*** mysql'],
  ['SSHPASS=hunter2-marker sshpass -e ssh host', 'SSHPASS=*** sshpass -e ssh host'],
  [`curl -u ${CURL_USER}:hunter2-marker http://x`, `curl -u ${CURL_USER}:*** http://x`],
  ['Generated password for ubuntu is hunter2-marker', 'Generated password for ubuntu is ***'],
  ['Your new password is hunter2-marker', 'Your new password is ***'],
  [`curl -su ${CURL_USER}:hunter2-marker https://x`, `curl -su ${CURL_USER}:*** https://x`],
  [`curl -fsSu ${CURL_USER}:hunter2-marker https://x`, `curl -fsSu ${CURL_USER}:*** https://x`],
  [`curl -u${CURL_USER}:hunter2-marker x`, `curl -u${CURL_USER}:*** x`],
  [`curl --user ${CURL_USER}:hunter2-marker x`, `curl --user ${CURL_USER}:*** x`],
  [`curl --user=${CURL_USER}:hunter2-marker x`, `curl --user=${CURL_USER}:*** x`],
  [`curl -u '${CURL_USER}:correct horse battery' https://x`, `curl -u '${CURL_USER}:***' https://x`],
  [`curl --user "${CURL_USER}:pa ss word" https://x`, `curl --user "${CURL_USER}:***" https://x`],
  [`curl -u '${CURL_USER}:never closed`, `curl -u '${CURL_USER}:***`],
  ['echo hunter2-marker | sudo -u root -S cmd', 'echo *** | sudo -u root -S cmd'],
  ['echo hunter2-marker | sudo -p "" -S true', 'echo *** | sudo -p "" -S true'],
  ['echo hunter2-marker | sudo -iu root -S cmd', 'echo *** | sudo -iu root -S cmd'],
  ['echo hunter2-marker | sudo -p "ready " -S true', 'echo *** | sudo -p "ready " -S true'],
  ['echo hunter2-marker | sudo --user root --stdin cmd', 'echo *** | sudo --user root --stdin cmd'],
  ['Your root password is hunter2-marker', 'Your root password is ***'],
  ['The password is hunter2-marker', 'The password is ***'],
  ['root password is hunter2-marker', 'root password is ***'],
  ['root password set to hunter2-marker', 'root password set to ***'],
  ['Enter passphrase: correct horse battery staple', 'Enter passphrase: ***'],
  ['Enter new password: correct horse battery', 'Enter new password: ***'],
  ['Password for root: hunter two', 'Password for root: ***'],
  ['Generated password for admin: two words', 'Generated password for admin: ***'],
  ['d-i passwd/root-password password hunter2-marker\rnext', 'd-i passwd/root-password password ***'],
];

function redactionCpuMs(line: string): number {
  redactConsoleLine(line);
  const start = process.threadCpuUsage();
  let runs = 0;
  let elapsed = 0;
  while (elapsed < 20) {
    redactConsoleLine(line);
    runs += 1;
    const { user, system } = process.threadCpuUsage(start);
    elapsed = (user + system) / 1000;
  }
  return elapsed / runs;
}

function expectLinearTime(lineOf: (size: number) => string, size = 65_536): void {
  const small = redactionCpuMs(lineOf(size / 8));
  const large = redactionCpuMs(lineOf(size));
  expect(large, `CPU time grew from ${small} ms to ${large} ms for a line 8 times as long`).toBeLessThan(small * 24);
}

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

  it.each(FORM_ROWS)('masks %s', (line, expected) => {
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
    'Command line: BOOT_IMAGE=/vmlinuz root=UUID=6f1c2d3e-1111-2222-3333-444455556666 ro quiet console=ttyS0,115200',
    'sha256: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
    'Serial Number: WD-WCC4N1234567 Model: ST4000NM0035',
    '/dev/disk/by-uuid/0b3c1e5a-7d2f-4c88-9a41-5e6f7a8b9c0d -> ../../sda1',
    'Join the community of users to share feedback',
    'mysql -u root -p',
    'd-i passwd/username string ops',
    'd-i netcfg/get_hostname string node1',
    'enable passthrough on the pcie bridge',
    'wpa_supplicant: associated with 02:00:00:00:00:01',
    'ghp_short and AKIA-too-short and eyJ.eyJ',
    'run --passthrough on --no-pass x',
    'run --bypass on --password-file /etc/pw --token-type bearer',
    'Enter passphrase for /dev/sda2 (luks):',
    'The new password is too short',
    'The password is incorrect',
    'Your password is expired',
    'sudo -u root -S true',
    'echo hello | sudo -u root tee -S x',
    'username admin nopassword',
    'mysqladmin status',
    'echo hello world | wc -l',
  ])('leaves %s unchanged', (line) => {
    expect(redactConsoleLine(line)).toBe(line);
  });

  it('masks a piped password that follows a command whose pipe is out of reach', () => {
    const head = `echo ${'a '.repeat(400)}| cat; echo `;
    expect(redactConsoleLine(`${head}root:hunter2-marker | chpasswd`)).toBe(`${head}root:*** | chpasswd`);
  });

  it('takes linear time on a long unbroken line', () => {
    const line = 'a-'.repeat(100_000);
    expect(redactConsoleLine(line)).toBe(line);
    expectLinearTime((size) => 'a-'.repeat(size / 2), 262_144);
  });
});

describe('redactConsoleLine timing', () => {
  it.each([
    '--password ',
    '--token ',
    'mysql -u r -p ',
    'ipmitool -P ',
    'echo x ',
    'printf %s ',
    'chpasswd <<< ',
    'd-i passwd/root-password ',
    'password 7 ',
    'enable secret ',
    'snmp-server community ',
    'key-string 7 ',
    'wpa-psk ',
    'Generated password for root ',
    'new password is ',
    'password="',
    "password='",
    'eyJ',
    'ghp_',
    'AKIA',
    'xoxb-',
    'hvs.',
    '--os-password ',
    'Enter password for user ',
    'enter new password for x ',
    'username a password ',
    'username a privilege 15 ',
    'enable secret level 15 ',
    'set snmp community ',
    'mysqladmin password ',
    'curl -u a:',
    'curl -su a:',
    "curl -u 'a:",
    'echo x | sudo -u r ',
    'root password is ',
    'Enter passphrase: a ',
    'MYSQL_PWD=',
    'x/password password ',
    'echo "a|b" | ',
    'echo " ',
    'sudo -S ',
  ])('takes linear time on 64 KB of %s', (trigger) => {
    expectLinearTime((size) => trigger.repeat(Math.ceil(size / trigger.length)));
  });

  it.each([65_536, 262_144])('takes linear time on %i bytes of answer lines ended by a carriage return', (size) => {
    expectLinearTime((length) => `${'d-i a/password password x '.repeat(Math.ceil(length / 26))}\rX`, size);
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

  it('masks the next non-empty line after a bare secret prompt, once, and keeps the prompt', () => {
    const redactor = createConsoleRedactor();
    const out = ['Password:', '', 'hunter2-marker', 'Last login: Mon'].map((line) => redactor.redact(line));

    expect(out).toEqual(['Password:', '', '***', 'Last login: Mon']);
  });

  it('masks the line after an explanatory prompt that ends in a colon', () => {
    const redactor = createConsoleRedactor();
    const out = ['Your new password is:', 'Xk9-marker', 'next'].map((line) => redactor.redact(line));

    expect(out).toEqual(['Your new password is:', '***', 'next']);
  });

  it('keeps a repeated prompt and still masks the line after it', () => {
    const redactor = createConsoleRedactor();
    const out = ['Enter passphrase for /dev/sda3:', 'Passphrase:', 'hunter2-marker'].map((line) => redactor.redact(line));

    expect(out).toEqual(['Enter passphrase for /dev/sda3:', 'Passphrase:', '***']);
  });

  it('does not mask the line after an ordinary prompt', () => {
    const redactor = createConsoleRedactor();

    expect(['ubuntu login:', 'ops', 'PASS: disk_check'].map((line) => redactor.redact(line))).toEqual([
      'ubuntu login:',
      'ops',
      'PASS: disk_check',
    ]);
  });

  it('masks the password of each user line printed after a first-boot password banner', () => {
    const redactor = createConsoleRedactor();
    const out = [
      "Set the following 'random' passwords",
      'ubuntu:Xk9-marker',
      'root:Yq2-marker',
      '',
      'Boot continues: ok',
      'a:b',
    ].map((line) => redactor.redact(line));

    expect(out).toEqual([
      "Set the following 'random' passwords",
      'ubuntu:***',
      'root:***',
      '',
      'Boot continues: ok',
      'a:b',
    ]);
  });

  it('masks user lines under a chpasswd list header', () => {
    const redactor = createConsoleRedactor();
    const out = ['chpasswd:', '  list: |', '    ubuntu:Xk9-marker', 'done'].map((line) => redactor.redact(line));

    expect(out).toEqual(['chpasswd:', '***', '    ubuntu:***', 'done']);
  });

  it('forgets the user-line state after the first other line', () => {
    const redactor = createConsoleRedactor();
    const out = ["Set the following 'random' passwords", 'ubuntu:Xk9-marker', 'ok', 'a:b'].map((line) =>
      redactor.redact(line),
    );

    expect(out).toEqual(["Set the following 'random' passwords", 'ubuntu:***', 'ok', 'a:b']);
  });
});
