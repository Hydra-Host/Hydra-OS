// Pins what EmailService hands to the transport for every template over an input matrix.
// Each snapshot shows a readable view; the sha256 beside it covers the exact UTF-16 units of the value.
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { createHash } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { EMAIL_SENDER, type EmailMessage, type EmailSender } from '../email-sender';
import type { EmailService } from '../email.service';

type Env = Record<string, string | undefined>;
type Send = EmailService['send'];
type InputOf<Name extends keyof Send> = Parameters<Send[Name]>[0];

interface RenderCase<Input> {
  name: string;
  brand?: string;
  env?: Env;
  input: Input;
}

const BASE_ENV: Env = { BASE_URL: 'https://app.example.com' };
const WEB_ENV: Env = { BASE_URL: 'https://api.example.com/', WEB_BASE_URL: '  https://web.example.com/hub/  ' };
const QUERY_ENV: Env = { BASE_URL: `https://app.example.com/hub?tenant=a&next="b"#frag%20'c'` };
const SCRIPT_ENV: Env = { BASE_URL: 'javascript:alert(1)//' };
const HOSTILE_BRAND = `R&D <Labs>  "Q"\tO'Neil 🚀`;

const META = `<b>Tom & "Jerry's"</b> <script>alert('x')</script> &amp; &lt; &#39; ]]> >`;
const UNICODE =
  'Zoë Åström — 東京 مرحبا नमस्ते straße ﬁre e\u0301 “quoted” … 🎉 \u{1F469}\u200D\u{1F469}\u200D\u{1F467} 🇯🇵';
const WHITESPACE =
  '  two  spaces\tand a tab\nsecond line\r\nthird line\n\n\nafter blank lines \u00A0nbsp\u200Bzwsp\fform feed\u2028separator  ';
const CONTROL =
  'nul\u0000 bell\u0007 esc\u001B[31m del\u007F nel\u0085 high\uD83D low\uDE00 swapped\uDE00\uD83D bom\uFEFF end';
const LONG_UNBROKEN = Array.from({ length: 160 }, (_, index) => `w${index}é🚀`).join('');
const LONG_SPACED = Array.from({ length: 160 }, (_, index) => `word${index}`).join(' ');
const LONG_ADDRESS = `${'a'.repeat(320)}@${'b'.repeat(320)}.example.com`;
const DIGITS = '0123456789'.repeat(16);

const PREVIEW_FILLER = '\u00A0\u200C\u200B\u200D\u200E\u200F\uFEFF';
const FILLER_RUN = new RegExp(`(?:${PREVIEW_FILLER})+`, 'g');
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Zs}\uFFFD]/gu;
const SHORT_ESCAPES: Record<string, string> = { ' ': ' ', '\n': '\\n\n', '\r': '\\r', '\t': '\\t' };

function visible(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replace(FILLER_RUN, (run) => `\\{filler*${run.length / PREVIEW_FILLER.length}}`)
    .replace(HIDDEN, (char) => SHORT_ESCAPES[char] ?? `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`);
}

const inline = (value: string): string => `"${visible(value).replaceAll('\n', '')}"`;
const htmlView = (html: string): string => `${visible(html).replaceAll('>', '>\n')}\\{end}`;
const textView = (text: string): string => `${visible(text)}\\{end}`;

function sha256(value: string): string {
  return createHash('sha256').update(Buffer.from(value, 'utf16le')).digest('hex');
}

function describeBody(label: string, value: string | undefined, view: (value: string) => string): string[] {
  if (value === undefined) return [`${label}: (none)`];
  return [`${label}: ${value.length} units, sha256 ${sha256(value)}`, view(value)];
}

function describeMessage(message: EmailMessage): string[] {
  const { to, from, subject, html, text } = message;
  return [
    `keys: ${Object.keys(message).sort().join(', ')}`,
    `to: ${Array.isArray(to) ? `[${to.map(inline).join(', ')}]` : inline(to)}`,
    `from: ${from === undefined ? '(none)' : inline(from)}`,
    `subject: ${inline(subject)}`,
    ...describeBody('html', html, htmlView),
    ...describeBody('text', text, textView),
  ];
}

function describeEnv(env: Env): string {
  const entries = Object.entries(env).map(
    ([key, value]) => `${key}=${value === undefined ? '(unset)' : inline(value)}`,
  );
  return entries.length > 0 ? entries.join(' ') : '(no base url)';
}

async function loadEmailService(brand: string | undefined): Promise<typeof EmailService> {
  vi.stubEnv('BRAND_NAME', brand);
  vi.resetModules();
  const loaded = await import('../email.service');
  return loaded.EmailService;
}

async function deliver<Input>(
  Service: typeof EmailService,
  env: Env,
  send: (service: EmailService, input: Input) => Promise<void>,
  input: Input,
): Promise<{ outcome: string; sent: EmailMessage[] }> {
  const sent: EmailMessage[] = [];
  const sender: EmailSender = {
    enabled: true,
    send: async (message) => {
      sent.push(message);
    },
  };
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const moduleRef = await Test.createTestingModule({
    providers: [
      Service,
      { provide: ConfigService, useValue: { get: (key: string) => env[key] } },
      { provide: EMAIL_SENDER, useValue: sender },
      { provide: `LoggerService${Service.name}`, useValue: logger },
    ],
  }).compile();
  const outcome = await send(moduleRef.get(Service), input).then(
    () => 'sent',
    (error: unknown) => `rejected with ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
  );
  return { outcome, sent };
}

async function renderDocument<Input>(
  sender: keyof Send,
  send: (service: EmailService, input: Input) => Promise<void>,
  cases: readonly RenderCase<Input>[],
): Promise<string> {
  const lines = [
    `# What EmailService.send.${sender} hands to the transport, one section per input case.`,
    '# View: a line break follows every ">" in html and every \\n; \\\\ \\n \\r \\t \\u{hex} are escapes;',
    '# \\{filler*N} is N repeats of the preview filler; \\{end} closes a value. The sha256 is over UTF-16LE.',
  ];
  let loaded: { brand: string | undefined; Service: typeof EmailService } | undefined;
  for (const [index, { name, brand, env = BASE_ENV, input }] of cases.entries()) {
    if (!loaded || loaded.brand !== brand) loaded = { brand, Service: await loadEmailService(brand) };
    const { outcome, sent } = await deliver(loaded.Service, env, send, input);
    lines.push(
      '',
      `=== ${index + 1}. ${name}`,
      `brand: ${brand === undefined ? '(default)' : inline(brand)}`,
      `config: ${describeEnv(env)}`,
      `outcome: ${outcome}, ${sent.length} message(s)`,
      ...sent.flatMap(describeMessage),
    );
  }
  return `${lines.join('\n')}\n`;
}

const invite: InputOf<'organizationInvite'> = {
  email: 'ada+team@example.com',
  invitationId: 'inv_01HZX4',
  inviterName: 'Ada Lovelace',
  organizationName: 'Acme Corp',
};

const organizationInviteCases: RenderCase<InputOf<'organizationInvite'>>[] = [
  { name: 'ordinary values', input: invite },
  {
    name: 'html metacharacters in every field',
    input: { email: `<a&b>"c'@example.com`, invitationId: `<id>&"x'`, inviterName: META, organizationName: META },
  },
  {
    name: 'unicode and emoji in every field',
    input: { email: 'zoë@exämple.com', invitationId: 'inv_東京_🎉', inviterName: UNICODE, organizationName: UNICODE },
  },
  {
    name: 'long strings without spaces',
    input: {
      email: LONG_ADDRESS,
      invitationId: LONG_UNBROKEN,
      inviterName: LONG_UNBROKEN,
      organizationName: LONG_UNBROKEN,
    },
  },
  {
    name: 'long strings with spaces',
    input: { ...invite, invitationId: LONG_SPACED, inviterName: LONG_SPACED, organizationName: LONG_SPACED },
  },
  {
    name: 'newlines, tabs and runs of spaces',
    input: {
      email: ' ada @example.com\n',
      invitationId: WHITESPACE,
      inviterName: WHITESPACE,
      organizationName: WHITESPACE,
    },
  },
  { name: 'empty strings', input: { email: '', invitationId: '', inviterName: '', organizationName: '' } },
  {
    name: 'url-significant characters in the id and the address',
    input: { ...invite, email: `a&b=c#d%20e"f'g?h/i@example.com`, invitationId: `../x?a=1&b=2#frag%20"q'` },
  },
  {
    name: 'control characters and lone surrogates in the names',
    input: { ...invite, inviterName: CONTROL, organizationName: CONTROL },
  },
  { name: 'lone surrogate in the invitation id', input: { ...invite, invitationId: 'inv_\uD83D' } },
  { name: 'lone surrogate in the address', input: { ...invite, email: 'a\uDE00@example.com' } },
  { name: 'web base url with padding and a trailing slash', env: WEB_ENV, input: invite },
  { name: 'base url with a query string, quotes and a fragment', env: QUERY_ENV, input: invite },
  { name: 'javascript base url', env: SCRIPT_ENV, input: invite },
  { name: 'hostile brand', brand: HOSTILE_BRAND, input: invite },
];

const reservation: InputOf<'reservationInvite'> = {
  emails: ['ada@example.com', 'grace@example.com'],
  reservationEndDate: '1/1/25',
  from: 'Reservations <reservations@example.com>',
};

const reservationInviteCases: RenderCase<InputOf<'reservationInvite'>>[] = [
  { name: 'ordinary values', input: reservation },
  {
    name: 'html metacharacters in every field',
    input: { emails: [`<a&b>"c'@example.com`], reservationEndDate: META, from: `"R&D" <r&d@example.com>` },
  },
  {
    name: 'unicode and emoji in every field',
    input: { emails: ['zoë@exämple.com'], reservationEndDate: UNICODE, from: 'Zoë <zoë@exämple.com>' },
  },
  {
    name: 'long strings without spaces',
    input: { emails: [LONG_ADDRESS], reservationEndDate: LONG_UNBROKEN, from: LONG_ADDRESS },
  },
  { name: 'long strings with spaces', input: { ...reservation, reservationEndDate: LONG_SPACED } },
  {
    name: 'newlines, tabs and runs of spaces',
    input: { emails: [' ada @example.com\n'], reservationEndDate: WHITESPACE, from: WHITESPACE },
  },
  { name: 'empty strings and no recipients', input: { emails: [], reservationEndDate: '', from: '' } },
  { name: 'control characters and lone surrogates', input: { ...reservation, reservationEndDate: CONTROL } },
  { name: 'web base url with padding and a trailing slash', env: WEB_ENV, input: reservation },
  { name: 'base url with a query string, quotes and a fragment', env: QUERY_ENV, input: reservation },
  { name: 'javascript base url', env: SCRIPT_ENV, input: reservation },
  { name: 'hostile brand', brand: HOSTILE_BRAND, input: reservation },
];

const verification: InputOf<'emailVerification'> = {
  code: '123456',
  email: 'alex@example.com',
  expirationDate: 'June 15, 2023 at 3:45 PM UTC',
  firstName: 'Alex',
};

const emailVerificationCases: RenderCase<InputOf<'emailVerification'>>[] = [
  { name: 'ordinary values', input: verification },
  {
    name: 'html metacharacters in every field',
    input: { code: `<1&2>"3'`, email: `<a&b>"c'@example.com`, expirationDate: META, firstName: META },
  },
  {
    name: 'unicode and emoji in every field',
    input: { code: '１２３４５６', email: 'zoë@exämple.com', expirationDate: UNICODE, firstName: UNICODE },
  },
  {
    name: 'long strings without spaces',
    input: { code: LONG_UNBROKEN, email: LONG_ADDRESS, expirationDate: LONG_UNBROKEN, firstName: LONG_UNBROKEN },
  },
  {
    name: 'long strings with spaces',
    input: { ...verification, code: LONG_SPACED, expirationDate: LONG_SPACED, firstName: LONG_SPACED },
  },
  {
    name: 'newlines, tabs and runs of spaces',
    input: { code: ' 12 34\t56\n', email: ' alex @example.com\n', expirationDate: WHITESPACE, firstName: WHITESPACE },
  },
  { name: 'empty strings', input: { code: '', email: '', expirationDate: '', firstName: '' } },
  {
    name: 'control characters and lone surrogates',
    input: { ...verification, code: CONTROL, expirationDate: CONTROL, firstName: CONTROL },
  },
  { name: 'hostile brand', brand: HOSTILE_BRAND, input: verification },
];

const signUp: InputOf<'signUpCode'> = {
  code: '654321',
  email: 'alex@example.com',
  expirationDate: 'Wed, 23 Sep 2026 12:05:00 GMT',
};

const signUpCodeCases: RenderCase<InputOf<'signUpCode'>>[] = [
  { name: 'ordinary values', input: signUp },
  {
    name: 'html metacharacters in every field',
    input: { code: `<1&2>"3'`, email: `<a&b>"c'@example.com`, expirationDate: META },
  },
  {
    name: 'unicode and emoji in every field',
    input: { code: '１２３４５６', email: 'zoë@exämple.com', expirationDate: UNICODE },
  },
  {
    name: 'long strings without spaces',
    input: { code: LONG_UNBROKEN, email: LONG_ADDRESS, expirationDate: LONG_UNBROKEN },
  },
  { name: 'long strings with spaces', input: { ...signUp, code: LONG_SPACED, expirationDate: LONG_SPACED } },
  {
    name: 'newlines, tabs and runs of spaces',
    input: { code: ' 12 34\t56\n', email: ' alex @example.com\n', expirationDate: WHITESPACE },
  },
  { name: 'empty strings', input: { code: '', email: '', expirationDate: '' } },
  { name: 'control characters and lone surrogates', input: { ...signUp, code: CONTROL, expirationDate: CONTROL } },
  { name: 'hostile brand', brand: HOSTILE_BRAND, input: signUp },
];

const reset: InputOf<'passwordReset'> = {
  email: 'alex@example.com',
  firstName: 'Alex',
  url: 'https://app.example.com/reset-password/rp_01HZX4?callbackURL=%2Fauth%2Fsign-in',
};

const passwordResetCases: RenderCase<InputOf<'passwordReset'>>[] = [
  { name: 'ordinary values', input: reset },
  {
    name: 'html metacharacters in every field',
    input: { email: `<a&b>"c'@example.com`, firstName: META, url: META },
  },
  {
    name: 'unicode and emoji in every field',
    input: { email: 'zoë@exämple.com', firstName: UNICODE, url: 'https://exämple.com/zurücksetzen/東京?q=🎉 e\u0301' },
  },
  {
    name: 'long strings without spaces',
    input: {
      email: LONG_ADDRESS,
      firstName: LONG_UNBROKEN,
      url: `https://app.example.com/${'segment/'.repeat(150)}`,
    },
  },
  { name: 'long strings with spaces', input: { ...reset, firstName: LONG_SPACED, url: LONG_SPACED } },
  {
    name: 'newlines, tabs and runs of spaces',
    input: { email: ' alex @example.com\n', firstName: WHITESPACE, url: ' https://app.example.com/reset?a=1\n&b=2\t ' },
  },
  { name: 'empty strings', input: { email: '', firstName: '', url: '' } },
  {
    name: 'url with a query string, an encoded space, quotes and a fragment',
    input: {
      ...reset,
      url: `https://app.example.com/reset?code=a&next=/x=y&q="double"&s='single'&lt=<&gt=>#frag%20one`,
    },
  },
  { name: 'javascript url', input: { ...reset, url: 'javascript:alert(1)' } },
  {
    name: 'javascript url hidden behind control characters, tabs and case',
    input: { ...reset, url: '\u0001 \tJaVa\nScRiPt\t:alert("x")' },
  },
  { name: 'url that only resembles a javascript url', input: { ...reset, url: '\u00A0java script:alert(1)' } },
  { name: 'data url', input: { ...reset, url: 'data:text/html,<script>alert(1)</script>' } },
  { name: 'relative url with a fragment', input: { ...reset, url: '/reset?step=2#form' } },
  {
    name: 'control characters and lone surrogates',
    input: { ...reset, firstName: CONTROL, url: `https://app.example.com/${CONTROL}` },
  },
  { name: 'hostile brand', brand: HOSTILE_BRAND, input: reset },
];

const existing: InputOf<'existingAccountSignUp'> = { email: 'ada@example.com', firstName: 'Ada' };

const existingAccountSignUpCases: RenderCase<InputOf<'existingAccountSignUp'>>[] = [
  { name: 'ordinary values', input: existing },
  { name: 'html metacharacters in every field', input: { email: `<a&b>"c'@example.com`, firstName: META } },
  { name: 'unicode and emoji in every field', input: { email: 'zoë@exämple.com', firstName: UNICODE } },
  { name: 'long strings without spaces', input: { email: LONG_ADDRESS, firstName: LONG_UNBROKEN } },
  { name: 'long strings with spaces', input: { ...existing, firstName: LONG_SPACED } },
  { name: 'newlines, tabs and runs of spaces', input: { email: ' ada @example.com\n', firstName: WHITESPACE } },
  { name: 'empty strings', input: { email: '', firstName: '' } },
  { name: 'control characters and lone surrogates', input: { ...existing, firstName: CONTROL } },
  { name: 'web base url with padding and a trailing slash', env: WEB_ENV, input: existing },
  { name: 'base url with a query string, quotes and a fragment', env: QUERY_ENV, input: existing },
  { name: 'javascript base url', env: SCRIPT_ENV, input: existing },
  { name: 'hostile brand', brand: HOSTILE_BRAND, input: existing },
];

const notice: InputOf<'inAppNotification'> = {
  email: 'ada@example.com',
  title: 'Provisioning failed',
  body: 'Provisioning of host-1 failed: zone controller timed out.',
};

const fullNotice: InputOf<'inAppNotification'> = {
  ...notice,
  alertSeverity: 'error',
  organizationName: 'Acme Corp',
  details: [
    { label: 'Server', value: 'host-1' },
    { label: 'Deployment', value: 'dep-1' },
    { label: 'Reason', value: 'zone controller timed out' },
  ],
  href: '/deployments/dep-1',
};

const inAppNotificationCases: RenderCase<InputOf<'inAppNotification'>>[] = [
  { name: 'only the required fields', input: notice },
  { name: 'every optional field, error severity', input: fullNotice },
  { name: 'warning severity', input: { ...notice, alertSeverity: 'warning' } },
  { name: 'link without a leading slash', input: { ...notice, href: 'plugins/operator-hub/provision-approvals' } },
  { name: 'empty link', input: { ...notice, href: '' } },
  { name: 'empty organization name', input: { ...notice, organizationName: '' } },
  { name: 'empty details list', input: { ...notice, details: [] } },
  { name: 'one detail', input: { ...notice, details: [{ label: 'Server', value: 'host-1' }] } },
  {
    name: 'details with repeated labels and empty or blank parts',
    input: {
      ...notice,
      details: [
        { label: 'Server', value: 'host-1' },
        { label: 'Server', value: 'host-2' },
        { label: '', value: 'no label' },
        { label: 'No value', value: '' },
        { label: '', value: '' },
        { label: '  ', value: ' \t ' },
        { label: 'Spaced  label\t', value: '  spaced\nvalue  ' },
      ],
    },
  },
  { name: 'no base url, so neither link is rendered', env: {}, input: fullNotice },
  {
    name: 'html metacharacters in every field',
    input: {
      email: `<a&b>"c'@example.com`,
      title: META,
      body: META,
      alertSeverity: 'warning',
      organizationName: META,
      details: [{ label: META, value: META }],
      href: `/search?q=<b>&x="y"&z='w'`,
    },
  },
  {
    name: 'unicode and emoji in every field',
    input: {
      email: 'zoë@exämple.com',
      title: UNICODE,
      body: UNICODE,
      organizationName: UNICODE,
      details: [{ label: UNICODE, value: UNICODE }],
      href: '/zurücksetzen/東京?q=🎉',
    },
  },
  {
    name: 'long strings without spaces',
    input: {
      email: LONG_ADDRESS,
      title: LONG_UNBROKEN,
      body: LONG_UNBROKEN,
      organizationName: LONG_UNBROKEN,
      details: [{ label: LONG_UNBROKEN, value: LONG_UNBROKEN }],
      href: `/${'segment/'.repeat(150)}`,
    },
  },
  {
    name: 'long strings with spaces',
    input: {
      ...notice,
      title: LONG_SPACED,
      body: LONG_SPACED,
      organizationName: LONG_SPACED,
      details: [{ label: LONG_SPACED, value: LONG_SPACED }],
      href: `/${LONG_SPACED}`,
    },
  },
  {
    name: 'newlines, tabs and runs of spaces',
    input: {
      email: ' ada @example.com\n',
      title: WHITESPACE,
      body: WHITESPACE,
      organizationName: WHITESPACE,
      details: [{ label: WHITESPACE, value: WHITESPACE }],
      href: '/a b\tc\nd  e ',
    },
  },
  {
    name: 'empty strings',
    input: {
      email: '',
      title: '',
      body: '',
      organizationName: '',
      details: [{ label: '', value: '' }],
      href: '',
    },
  },
  { name: 'blank title and body', input: { ...notice, title: '   ', body: ' \n\t ' } },
  {
    name: 'link with a query string, an encoded space, quotes and a fragment',
    input: { ...notice, href: `/search?q=a&b=c%20d&e="f"&g='h'#frag` },
  },
  { name: 'link that is only a fragment', input: { ...notice, href: '#top' } },
  { name: 'link that starts with two slashes', input: { ...notice, href: '//other.example.com/x' } },
  { name: 'web base url with padding and a trailing slash', env: WEB_ENV, input: fullNotice },
  { name: 'base url with a query string, quotes and a fragment', env: QUERY_ENV, input: fullNotice },
  { name: 'mailto base url', env: { BASE_URL: 'mailto:ops@example.com' }, input: fullNotice },
  { name: 'fragment base url', env: { BASE_URL: '#hub' }, input: fullNotice },
  { name: 'javascript base url', env: SCRIPT_ENV, input: fullNotice },
  { name: 'base url with spaces', env: { BASE_URL: ' https://app.example.com/a b\tc ' }, input: fullNotice },
  { name: 'body one unit short of the preview limit', input: { ...notice, body: DIGITS.slice(0, 149) } },
  { name: 'body exactly at the preview limit', input: { ...notice, body: DIGITS.slice(0, 150) } },
  { name: 'body one unit over the preview limit', input: { ...notice, body: DIGITS.slice(0, 151) } },
  {
    name: 'preview limit that splits a surrogate pair',
    input: { ...notice, body: `${DIGITS.slice(0, 149)}🚀 after the cut` },
  },
  {
    name: 'preview limit that falls between metacharacters',
    input: { ...notice, body: `${DIGITS.slice(0, 148)}&<tail> after the cut` },
  },
  {
    name: 'control characters and lone surrogates in every field',
    input: {
      ...notice,
      title: CONTROL,
      body: CONTROL,
      organizationName: CONTROL,
      details: [{ label: CONTROL, value: CONTROL }],
      href: `/${CONTROL}`,
    },
  },
  { name: 'hostile brand, only the required fields', brand: HOSTILE_BRAND, input: notice },
  { name: 'hostile brand, every optional field', brand: HOSTILE_BRAND, input: fullNotice },
  {
    name: 'brand and base url that make the link text equal its address',
    brand: 'x/a',
    env: { BASE_URL: 'Openinx' },
    input: { ...notice, href: '/a' },
  },
];

describe('EmailService rendering', () => {
  afterAll(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('organization invite', async () => {
    const document = await renderDocument(
      'organizationInvite',
      (service, input) => service.send.organizationInvite(input),
      organizationInviteCases,
    );
    await expect(document).toMatchFileSnapshot('./__snapshots__/organization-invite.txt');
  }, 60_000);

  it('reservation invite', async () => {
    const document = await renderDocument(
      'reservationInvite',
      (service, input) => service.send.reservationInvite(input),
      reservationInviteCases,
    );
    await expect(document).toMatchFileSnapshot('./__snapshots__/reservation-invite.txt');
  }, 60_000);

  it('email verification', async () => {
    const document = await renderDocument(
      'emailVerification',
      (service, input) => service.send.emailVerification(input),
      emailVerificationCases,
    );
    await expect(document).toMatchFileSnapshot('./__snapshots__/email-verification.txt');
  }, 60_000);

  it('sign-up code', async () => {
    const document = await renderDocument(
      'signUpCode',
      (service, input) => service.send.signUpCode(input),
      signUpCodeCases,
    );
    await expect(document).toMatchFileSnapshot('./__snapshots__/sign-up-code.txt');
  }, 60_000);

  it('password reset', async () => {
    const document = await renderDocument(
      'passwordReset',
      (service, input) => service.send.passwordReset(input),
      passwordResetCases,
    );
    await expect(document).toMatchFileSnapshot('./__snapshots__/password-reset.txt');
  }, 60_000);

  it('existing-account sign-up notice', async () => {
    const document = await renderDocument(
      'existingAccountSignUp',
      (service, input) => service.send.existingAccountSignUp(input),
      existingAccountSignUpCases,
    );
    await expect(document).toMatchFileSnapshot('./__snapshots__/existing-account-sign-up.txt');
  }, 60_000);

  it('in-app notification', async () => {
    const document = await renderDocument(
      'inAppNotification',
      (service, input) => service.send.inAppNotification(input),
      inAppNotificationCases,
    );
    await expect(document).toMatchFileSnapshot('./__snapshots__/in-app-notification.txt');
  }, 60_000);
});
