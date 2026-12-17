import type { Browser } from '@e2e-dev/web';
import { isRecord } from '@repo/utils';
import type { App, Screen, Secret } from 'e2e';
import { expect } from 'e2e';
import { createHmac } from 'node:crypto';

const ORIGIN = process.env.VERIFY_BASE_URL ?? 'http://localhost:5173';
const MAILPIT = `${process.env.VERIFY_MAILPIT_URL ?? 'http://127.0.0.1:8025'}/api/v1`;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export const OWNER_EMAIL = 'hydraos@hydraos.local';
export const OWNER_PASSWORD = 'hydraos';
export const SUPPLY_EMAIL = 'supply@hydraos.local';
export const SUPPLY_PASSWORD = 'hydraos';
export const TEST_PASSWORD = 'verify-user-password';
export const RESET_PASSWORD = 'verify-reset-password';
export const WRONG_PASSWORD = 'wrong-password-value';

export interface TestUser {
  email: string;
  password: string;
}

export interface AuthApi {
  request(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
  requestText(method: string, path: string, text: string): Promise<{ status: number; body: unknown }>;
}

export function freshEmail(label: string): string {
  return `verify-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@brokkr.local`;
}

export function createApi(): AuthApi {
  const jar = new Map<string, string>();
  return {
    request(method, path, body) {
      return send(method, path, body, jar);
    },
    requestText(method, path, text) {
      return sendText(method, path, text, jar);
    },
  };
}

export async function createUser(): Promise<{ user: TestUser; api: AuthApi }> {
  const user: TestUser = { email: freshEmail('user'), password: TEST_PASSWORD };
  const api = createApi();
  const response = await api.request('POST', '/api/v1/auth/sign-up/email', {
    email: user.email,
    password: user.password,
    name: 'Verify User',
    firstName: 'Verify',
    lastName: 'User',
  });
  const body = isRecord(response.body) ? response.body : null;
  if (response.status !== 200 || typeof body?.token !== 'string' || body.token.length === 0) {
    throw requestFailed('sign-up', response);
  }
  return { user, api };
}

export async function signInApi(user: TestUser): Promise<{ status: number; body: unknown; api: AuthApi }> {
  const api = createApi();
  const response = await api.request('POST', '/api/v1/auth/sign-in/email', {
    email: user.email,
    password: user.password,
  });
  return { status: response.status, body: response.body, api };
}

export async function sessionEmail(api: AuthApi): Promise<string | null> {
  const response = await api.request('GET', '/api/v1/auth/get-session');
  return emailOf(isRecord(response.body) ? response.body.user : null);
}

export function emailOf(body: unknown): string | null {
  if (!isRecord(body) || typeof body.email !== 'string') return null;
  return body.email;
}

export function createdApiKey(body: unknown): { id: string; key: string } {
  if (!isRecord(body) || typeof body.id !== 'string' || typeof body.key !== 'string') {
    throw new Error('api key response did not include an id and a key');
  }
  return { id: body.id, key: body.key };
}

export async function apiKeyRequest(
  key: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  return send(method, path, body, undefined, { 'x-api-key': key });
}

export async function latestResetLink(email: string): Promise<string> {
  const link = await waitForEmailMatch(email, /reset/i, /https?:\/\/[^\s"'<>]+reset-password[^\s"'<>]*/);
  return link.replaceAll('&amp;', '&');
}

// The hub builds email links on its own web origin, which can differ from the app under test.
export async function latestInvitationPath(email: string): Promise<string> {
  const link = await waitForEmailMatch(email, /join your team/i, /https?:\/\/[^\s"'<>()]+/);
  const url = new URL(link.replaceAll('&amp;', '&'));
  return `${url.pathname}${url.search}`;
}

export async function sendVerificationCode(email: string): Promise<void> {
  const response = await send('POST', '/api/v1/auth/email-otp/send-verification-otp', {
    email,
    type: 'email-verification',
  });
  if (response.status !== 200) throw requestFailed('sending the verification code', response);
}

export function latestVerificationCode(email: string): Promise<string> {
  return waitForEmailMatch(email, /verification/i, /\b\d{6}\b/);
}

export async function isEmailVerified(user: TestUser): Promise<boolean> {
  const { api } = await signInApi(user);
  const response = await api.request('GET', '/api/v1/auth/get-session');
  const sessionUser = isRecord(response.body) ? response.body.user : null;
  return isRecord(sessionUser) && sessionUser.emailVerified === true;
}

export async function signIn(
  app: App,
  screen: Screen,
  email: string,
  password: Secret,
  options: { timeout?: number } = {},
): Promise<void> {
  await app.open('/auth/login');
  if (options.timeout !== undefined) {
    await expect(screen.getByLabel('Email Address')).toBeVisible({ timeout: options.timeout });
  }
  await submitLogin(screen, email, password);
}

export async function submitLogin(screen: Screen, email: string, password: Secret): Promise<void> {
  await screen.getByLabel('Email Address').fill(email);
  await screen.getByLabel('Password').fill(password);
  await screen.getByRole('button', 'Login').tap();
}

export async function signOutFromAccountMenu(screen: Screen): Promise<void> {
  await screen.getByRole('button', 'Organization and account menu').tap();
  await screen.getByRole('menuitem', 'Log out').tap();
}

export async function expectBrowserSession(browser: Browser, email: string | null): Promise<void> {
  expect(await browserSessionEmail(browser)).toBe(email);
}

export async function passwordSignsIn(email: string, password: string): Promise<boolean> {
  return (await signInApi({ email, password })).status === 200;
}

export async function readTotpKey(screen: Screen): Promise<string> {
  const key = screen.getByText(/[A-Z2-7]{32,}/);
  await expect(key).toBeVisible();
  return parseTotpSecret((await key.textContent()) ?? '');
}

export async function enterCode(screen: Screen, code: string): Promise<void> {
  const field = screen.getByRole('textbox');
  await field.fill('');
  await field.fill(code);
}

export async function withOwnerApiKey(run: (key: string) => Promise<void>): Promise<void> {
  const signedIn = await signInApi({ email: OWNER_EMAIL, password: OWNER_PASSWORD });
  if (signedIn.status !== 200) throw requestFailed('owner sign-in', signedIn);
  const { api } = signedIn;
  const created = await api.request('POST', '/api/v1/organizations/api-keys', {
    name: `v${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
  });
  if (created.status !== 201) throw requestFailed('api key creation', created);
  const key = createdApiKey(created.body);
  const removeKey = async (): Promise<void> => {
    const removed = await api.request('DELETE', `/api/v1/organizations/api-keys/${key.id}`);
    if (removed.status !== 204) throw requestFailed('api key deletion', removed);
  };
  try {
    await run(key.key);
  } catch (testFailure) {
    try {
      await removeKey();
    } catch (cleanupFailure) {
      throw new AggregateError([testFailure, cleanupFailure], 'the test failed and the api key cleanup failed too');
    }
    throw testFailure;
  }
  await removeKey();
}

export function browserSessionEmail(browser: Browser): Promise<string | null> {
  return browser.evaluate(async () => {
    const response = await fetch('/api/v1/auth/get-session', { credentials: 'same-origin' });
    if (!response.ok) throw new Error(`get-session failed with status ${response.status}`);
    const body: unknown = await response.json();
    if (typeof body !== 'object' || body === null || !('user' in body)) return null;
    const user = body.user;
    if (typeof user !== 'object' || user === null || !('email' in user)) return null;
    return typeof user.email === 'string' ? user.email : null;
  });
}

export function parseTotpSecret(text: string): string {
  const normalized = text.replace(/\s/g, '').replace(/=+$/g, '').toUpperCase();
  if (!/^[A-Z2-7]+$/.test(normalized)) throw new Error('totp secret is not base32');
  return normalized;
}

export function wrongTotp(secret: string, now = Date.now()): string {
  const valid = new Set([-30_000, 0, 30_000].map((offset) => totp(secret, now + offset)));
  const base = totp(secret, now);
  for (let index = 0; index < base.length; index += 1) {
    const digit = Number(base[index]);
    const flipped = `${base.slice(0, index)}${(digit + 1) % 10}${base.slice(index + 1)}`;
    if (!valid.has(flipped)) return flipped;
  }
  throw new Error('could not derive a wrong totp');
}

export function totp(secret: string, now = Date.now()): string {
  const counter = Math.floor(now / 1000 / 30);
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac('sha1', base32Decode(secret)).update(buffer).digest();
  const offset = byte(hmac, hmac.length - 1) & 0xf;
  const binary =
    ((byte(hmac, offset) & 0x7f) << 24) |
    ((byte(hmac, offset + 1) & 0xff) << 16) |
    ((byte(hmac, offset + 2) & 0xff) << 8) |
    (byte(hmac, offset + 3) & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

function base32Decode(secret: string): Buffer {
  const cleaned = secret.replace(/=+$/g, '').toUpperCase();
  let buffer = 0;
  let bits = 0;
  const bytes: number[] = [];
  for (const char of cleaned) {
    const value = BASE32.indexOf(char);
    if (value === -1) throw new Error('totp secret is not base32');
    buffer = (buffer << 5) | value;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

function byte(buffer: Buffer, index: number): number {
  const value = buffer[index];
  if (value === undefined) throw new Error('totp digest was shorter than expected');
  return value;
}

export async function waitForEmailMatch(email: string, subject: RegExp, pattern: RegExp): Promise<string> {
  const deadline = Date.now() + 10_000;
  let lastProblem = 'no matching email arrived';
  while (Date.now() < deadline) {
    try {
      const found = await findInLatestEmail(email, subject, pattern);
      if (found) return found;
    } catch (error) {
      lastProblem = error instanceof Error ? error.message : String(error);
    }
    await delay(250);
  }
  throw new Error(`no email matching ${subject} for ${email}: ${lastProblem}`);
}

async function mailpitJson(path: string): Promise<unknown> {
  const response = await fetch(`${MAILPIT}${path}`);
  if (!response.ok) throw new Error(`mailpit ${path} returned status ${response.status}`);
  const text = await response.text();
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch {
    throw new Error(`mailpit ${path} returned invalid JSON`);
  }
}

async function findInLatestEmail(email: string, subject: RegExp, pattern: RegExp): Promise<string | null> {
  const body = await mailpitJson(`/search?query=${encodeURIComponent(`to:${email}`)}`);
  if (!isRecord(body) || !Array.isArray(body.messages)) return null;
  const message: unknown = body.messages.find(
    (entry: unknown) => isRecord(entry) && typeof entry.Subject === 'string' && subject.test(entry.Subject),
  );
  if (!isRecord(message) || typeof message.ID !== 'string') return null;
  const mail = await mailpitJson(`/message/${message.ID}`);
  if (!isRecord(mail)) return null;
  const html = typeof mail.HTML === 'string' ? mail.HTML : '';
  const text = typeof mail.Text === 'string' ? mail.Text : '';
  return pattern.exec(`${text}\n${html}`)?.[0] ?? null;
}

function send(
  method: string,
  path: string,
  body: unknown,
  jar?: Map<string, string>,
  extra?: Record<string, string>,
): Promise<{ status: number; body: unknown }> {
  return sendText(method, path, body === undefined ? undefined : JSON.stringify(body), jar, extra);
}

async function sendText(
  method: string,
  path: string,
  payload: string | undefined,
  jar?: Map<string, string>,
  extra?: Record<string, string>,
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = { origin: ORIGIN, accept: 'application/json', ...extra };
  const cookie = jar ? [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ') : '';
  if (cookie) headers.cookie = cookie;
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(new URL(path, ORIGIN), {
    method,
    headers,
    body: payload,
    redirect: 'manual',
  });
  if (jar) {
    for (const setCookie of response.headers.getSetCookie()) storeCookie(jar, setCookie);
  }
  const text = await response.text();
  if (text.length === 0) return { status: response.status, body: null };
  return { status: response.status, body: parseJson(text) };
}

function storeCookie(jar: Map<string, string>, setCookie: string): void {
  const pair = setCookie.split(';')[0];
  if (!pair) return;
  const index = pair.indexOf('=');
  if (index <= 0) return;
  jar.set(pair.slice(0, index), pair.slice(index + 1));
}

function parseJson(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch {
    return text;
  }
}

export function requestFailed(action: string, response: { status: number; body: unknown }): Error {
  const message = isRecord(response.body) && typeof response.body.message === 'string' ? response.body.message : null;
  const detail = message ?? JSON.stringify(response.body)?.slice(0, 300) ?? 'no body';
  return new Error(`${action} failed with status ${response.status}: ${detail}`);
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
