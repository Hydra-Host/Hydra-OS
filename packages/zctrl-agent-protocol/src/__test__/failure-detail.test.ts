import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  DEFAULT_FAILURE_DETAIL_LEVEL,
  FAILURE_SUMMARY_MAX_CHARS,
  REDACTED,
  REDACTED_PEM,
  SETUP_SECRET_INPUT_FIELDS,
  SetupFailureDetails,
  failureDetailAtLeast,
  failureLines,
  lastNonEmptyLine,
  scrubFailureText,
  setupSecretValues,
  toSingleLine,
} from '../failure-detail';
import { setupCatalog } from '../operations/index';

// Synthetic fixtures only; none of these are real credentials.
const PEM = [
  '-----BEGIN OPENSSH PRIVATE KEY-----', // gitleaks:allow
  'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW',
  'QyNTUxOQAAACBsyntheticsyntheticsyntheticsyntheticsyntheticAAAA',
  '-----END OPENSSH PRIVATE KEY-----',
].join('\n');

describe('scrubFailureText', () => {
  it('replaces a whole PEM block with one marker', () => {
    const out = scrubFailureText(`load failed:\n${PEM}\nafter`);
    expect(out).toBe(`load failed:\n${REDACTED_PEM}\nafter`);
  });

  it('redacts a PEM block cut off by the tail (no END line)', () => {
    const out = scrubFailureText(`x\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAsynthetic`);
    expect(out).toBe(`x\n${REDACTED_PEM}`);
  });

  it('redacts authorization and bearer headers', () => {
    expect(scrubFailureText('Authorization: Bearer abc.def-ghi_jkl')).toBe(`Authorization: ${REDACTED}`);
    expect(scrubFailureText('curl -H "authorization=Basic dXNlcjpwYXNz"')).not.toContain('dXNlcjpwYXNz');
    expect(scrubFailureText('sent bearer 0123456789abcdefXYZ to hub')).toBe(`sent bearer ${REDACTED} to hub`);
  });

  it('redacts token headers such as X-Vault-Token and X-Nomad-Token', () => {
    expect(scrubFailureText('X-Nomad-Token: 00000000-0000-4000-8000-000000000000')).toBe(`X-Nomad-Token: ${REDACTED}`);
    expect(scrubFailureText('x-vault-token:hvs.CAESIsynthetic')).not.toContain('CAESIsynthetic');
  });

  it.each([
    ['token=abc123', `token=${REDACTED}`],
    ['password=hunter22', `password=${REDACTED}`],
    ['DB_PASSWORD="two words"', `DB_PASSWORD=${REDACTED}`],
    ['client_secret=xyz', `client_secret=${REDACTED}`],
    ['NB_SETUP_KEY=A1B2C3D4-0000-1111-2222-333344445555', `NB_SETUP_KEY=${REDACTED}`],
    ['api_key=k1&other=1', `api_key=${REDACTED}&other=1`],
  ])('redacts the secret-named pair in %s', (input, expected) => {
    expect(scrubFailureText(input)).toBe(expected);
  });

  it('redacts secret-named JSON pairs', () => {
    expect(scrubFailureText('{"secret_id": "s3cr3t-value", "role": "bridge"}')).toBe(
      `{"secret_id": "${REDACTED}", "role": "bridge"}`,
    );
  });

  it('redacts secret-named CLI flags', () => {
    expect(scrubFailureText('netbird up --setup-key A1B2C3D4-EEEE failed')).toBe(
      `netbird up --setup-key ${REDACTED} failed`,
    );
  });

  it('redacts Vault, NetBird and JWT token shapes', () => {
    expect(scrubFailureText('token hvs.CAESIJsyntheticSyntheticSynthetic1 expired')).toBe(`token ${REDACTED} expired`);
    expect(scrubFailureText('legacy s.AbCdEfGhIjKlMnOpQrStUvWx used')).toBe(`legacy ${REDACTED} used`);
    expect(scrubFailureText('pat nbp_AbCdEfGhIjKlMnOpQrStUvWxYz012345')).toBe(`pat ${REDACTED}`);
    expect(scrubFailureText('jwt eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.c2lnbmF0dXJl')).toBe(`jwt ${REDACTED}`);
  });

  it('redacts long hex and mixed-case base64 blobs but keeps paths and package names', () => {
    const hex = 'a'.repeat(20) + '0123456789abcdef0123';
    expect(scrubFailureText(`digest ${hex}`)).toBe(`digest ${REDACTED}`);
    const b64 = 'QWxhZGRpbjpvcGVuIHNlc2FtZQ0Kc3ludGhldGljU3ludGhldGljMTIz';
    expect(scrubFailureText(`gossip ${b64}`)).toBe(`gossip ${REDACTED}`);
    const path = '/var/lib/apt/lists/partial/archiveubuntucomubuntudistsnoble';
    expect(scrubFailureText(path)).toBe(path);
    const apt = 'hashinomad-client : Depends: python3-pip but it is not installable';
    expect(scrubFailureText(apt)).toBe(apt);
  });

  it('redacts every payload secret value by exact match, including lines of a multi-line secret', () => {
    const out = scrubFailureText(`chpasswd: bad value Zx9-pass-Q\nkey line: ${PEM.split('\n')[1]}`, [
      'Zx9-pass-Q',
      PEM,
    ]);
    expect(out).not.toContain('Zx9-pass-Q');
    expect(out).not.toContain(PEM.split('\n')[1]);
  });

  it('redacts a different key whole when the bridge key (armor included) is also a secret', () => {
    // The foreign key's last body line is short: as a loose line it would survive a split block.
    const foreign = [
      '-----BEGIN OPENSSH PRIVATE KEY-----', // gitleaks:allow
      'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMQAAAAtzc2gtZW',
      'syntheticForeignKeyLineTwo',
      'zQ9==',
      '-----END OPENSSH PRIVATE KEY-----',
    ].join('\n');
    const out = scrubFailureText(`ssh: bad key\n${foreign}\nafter`, [PEM]);
    expect(out).toBe(`ssh: bad key\n${REDACTED_PEM}\nafter`);
  });

  it('never uses a PEM armor line of a secret as a search string', () => {
    const armorOnly = '-----END OPENSSH PRIVATE KEY-----';
    expect(scrubFailureText(`stray ${armorOnly}`, [PEM])).toBe(`stray ${armorOnly}`);
    // The key's own body lines are still needles, so a tail that lost its armor stays redacted.
    expect(scrubFailureText(`tail ${PEM.split('\n')[2]}`, [PEM])).not.toContain(PEM.split('\n')[2]);
  });

  it('leaves ordinary diagnostic text untouched', () => {
    const line = 'E: Unable to locate package nomad (exit code 100) at 2026-11-10T09:00:00Z';
    expect(scrubFailureText(line)).toBe(line);
  });
});

describe('setupSecretValues', () => {
  it('returns the secret fields a payload carries', () => {
    expect(setupSecretValues('setup.rotateSecret', { secret: 'user_password', new_value: 'pw-123456' })).toEqual([
      'pw-123456',
    ]);
    expect(setupSecretValues('setup.bootstrapHost', { hostname: 'bridge-aaaaa-bbbbb' })).toEqual([]);
    expect(
      setupSecretValues('setup.bootstrapHost', {
        hostname: 'bridge-aaaaa-bbbbb',
        elastic_agent: {
          fleet_url: 'https://fleet.example',
          enrollment_token: 'synthetic-token-value',
          policy_id: 'p',
          tags: [],
        },
      }),
    ).toEqual(['synthetic-token-value']);
    expect(setupSecretValues('setup.bootstrapHost', { elastic_agent: 'not-an-object' })).toEqual([]);
    expect(setupSecretValues('setup.deliverStaticSecrets', null)).toEqual([]);
  });

  // Every input field is either a secret (redacted by exact match) or listed here as public, so a new
  // field fails this test until someone decides which. Exact match is the only layer for short secrets.
  const PUBLIC_SETUP_INPUT_FIELDS: Readonly<Record<keyof typeof setupCatalog, readonly string[]>> = {
    'setup.bootstrapHost': [
      'zone_uuid',
      'nomad_node_pool',
      'nomad_datacenter',
      'nomad_create_from_role',
      'hostname',
      'vault_address',
      'nomad_hosts',
      'shared_volumes',
      'ca_certificates',
      'client_meta',
      'ssh_user_ca_public_key',
      'elastic_agent.fleet_url',
      'elastic_agent.policy_id',
      'elastic_agent.tags',
      'failure_detail_level',
    ],
    'setup.applyFirewall': [
      'apply',
      'trial_timeout_s',
      'protected_interface',
      'incoming',
      'incoming_default',
      'routed',
      'routed_default',
      'nat_masquerade',
      'forwarding',
      'allow_ssh_lockout',
      'failure_detail_level',
    ],
    'setup.collectNetworkPath': ['hub_address', 'failure_detail_level'],
    'setup.collectNetworkFacts': ['failure_detail_level'],
    'setup.deliverZoneFacts': [
      'zone_uuid',
      'nomad_node_pool',
      'nomad_datacenter',
      'nomad_create_from_role',
      'failure_detail_level',
    ],
    'setup.deliverStaticSecrets': ['ssh_public_key', 'failure_detail_level'],
    'setup.deliverNetbirdSetupKey': ['management_url', 'failure_detail_level'],
    'setup.deliverNomadCerts': ['certificate', 'ca_chain', 'server_ca_chain', 'expires_at', 'failure_detail_level'],
    'setup.deliverZctrlTls': ['certificate', 'ca_chain', 'expires_at', 'failure_detail_level'],
    'setup.deliverNetworkConfig': [
      'netplan_yaml',
      'hosts_entries',
      'apply',
      'protected_netplan_yaml',
      'trial_timeout_s',
      'protected_interface',
      'failure_detail_level',
    ],
    'setup.inspectNetworkConfig': ['failure_detail_level'],
    'setup.rotateSecret': ['secret', 'new_public_value', 'failure_detail_level'],
  };

  function inputKeys(operation: keyof typeof setupCatalog, nested: ReadonlySet<string>): string[] {
    const declaredSchema = setupCatalog[operation].input as z.ZodTypeAny;
    // A refined input (setup.applyFirewall) wraps its object schema.
    const schema =
      declaredSchema instanceof z.ZodEffects ? (declaredSchema.innerType() as z.ZodTypeAny) : declaredSchema;
    const options = schema instanceof z.ZodDiscriminatedUnion ? (schema.options as z.ZodTypeAny[]) : [schema];
    const keys = new Set<string>();
    for (const option of options) {
      for (const [key, field] of Object.entries((option as z.ZodObject<z.ZodRawShape>).shape)) {
        const inner = field instanceof z.ZodOptional ? (field.unwrap() as z.ZodTypeAny) : field;
        if (nested.has(key) && inner instanceof z.ZodObject) {
          for (const child of Object.keys(inner.shape)) keys.add(`${key}.${child}`);
        } else keys.add(key);
      }
    }
    return [...keys].sort();
  }

  it('classifies every setup input field as secret or public, in both directions', () => {
    for (const operation of Object.keys(setupCatalog) as (keyof typeof setupCatalog)[]) {
      const secret = SETUP_SECRET_INPUT_FIELDS[operation] ?? [];
      const declared = [...secret, ...PUBLIC_SETUP_INPUT_FIELDS[operation]].sort();
      const nested = new Set(declared.filter((field) => field.includes('.')).map((field) => field.split('.')[0]!));
      expect(declared, operation).toEqual(inputKeys(operation, nested));
      expect(
        secret.filter((field) => PUBLIC_SETUP_INPUT_FIELDS[operation].includes(field)),
        operation,
      ).toEqual([]);
    }
    for (const operation of Object.keys(SETUP_SECRET_INPUT_FIELDS)) expect(setupCatalog).toHaveProperty([operation]);
  });
});

describe('summary helpers', () => {
  it('lastNonEmptyLine picks the last non-blank line, single-line and bounded', () => {
    expect(lastNonEmptyLine('first\nsecond\n\n  \n')).toBe('second');
    expect(lastNonEmptyLine('\n \n')).toBeUndefined();
    const long = lastNonEmptyLine('x'.repeat(1000));
    expect(long).toHaveLength(FAILURE_SUMMARY_MAX_CHARS);
    expect(long?.endsWith('…')).toBe(true);
  });

  it('failureLines splits on LF, CRLF and a bare CR, and drops blank lines', () => {
    expect(failureLines('a\r\nb\n\n c\t d \rprogress 50%\rprogress 100%\n')).toEqual([
      'a',
      'b',
      'c d',
      'progress 50%',
      'progress 100%',
    ]);
    expect(failureLines(' \n\r')).toEqual([]);
  });

  it('lastNonEmptyLine ends a line at a bare CR, so a progress bar does not hide the last line', () => {
    expect(lastNonEmptyLine('Error: boom\r  \r')).toBe('Error: boom');
    expect(lastNonEmptyLine('step 1\rstep 2')).toBe('step 2');
  });

  it('toSingleLine strips control characters', () => {
    expect(toSingleLine('a\tb\r\nc\u0007d')).toBe('a b c d');
  });

  it('orders levels and defaults to stderr', () => {
    expect(DEFAULT_FAILURE_DETAIL_LEVEL).toBe('stderr');
    expect(failureDetailAtLeast('journal', 'stderr')).toBe(true);
    expect(failureDetailAtLeast('summary', 'stderr')).toBe(false);
  });

  it('SetupFailureDetails accepts old-agent details and passes unknown keys through', () => {
    expect(SetupFailureDetails.parse({ stderr: 'tail', cause: 'x' })).toEqual({ stderr: 'tail', cause: 'x' });
    expect(SetupFailureDetails.safeParse({ level: 'verbose' }).success).toBe(false);
  });
});
