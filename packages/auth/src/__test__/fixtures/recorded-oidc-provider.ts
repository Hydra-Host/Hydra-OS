import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { vi } from 'vitest';
import { z } from 'zod';

const FieldsSchema = z.record(z.unknown());
const ReplySchema = z.object({ status: z.number(), body: FieldsSchema });
const CallbackSchema = z.record(z.string());

export const RecordingSchema = z
  .object({
    discovery: z
      .object({
        issuer: z.string(),
        authorization_endpoint: z.string(),
        token_endpoint: z.string(),
        userinfo_endpoint: z.string(),
        jwks_uri: z.string(),
      })
      .passthrough(),
    jwks: z.object({ keys: z.array(z.object({ kid: z.string() }).passthrough()) }),
    callback: CallbackSchema,
    errorCallback: CallbackSchema,
    token: FieldsSchema,
    idToken: z.object({
      header: z.object({ alg: z.literal('RS256'), kid: z.string() }).passthrough(),
      claims: z
        .object({ iss: z.string(), sub: z.string(), aud: z.union([z.string(), z.array(z.string())]) })
        .passthrough(),
    }),
    userinfo: ReplySchema,
    reusedCode: ReplySchema,
  })
  .strict();

export type Recording = z.infer<typeof RecordingSchema>;

export const readRecording = (name: string): Recording =>
  RecordingSchema.parse(JSON.parse(readFileSync(new URL(`../corpus/sso/${name}.json`, import.meta.url), 'utf8')));

const TIME_CLAIMS = ['iat', 'exp', 'nbf', 'auth_time'];
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function replayRecording(recording: Recording) {
  const { discovery, idToken } = recording;
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const { n, e } = publicKey.export({ format: 'jwk' });
  let nonce: string | null = null;
  let codeUsed = false;

  const signedIdToken = () => {
    const now = Math.floor(Date.now() / 1000);
    const claims = Object.fromEntries(
      Object.entries(idToken.claims).map(([name, value]) => [
        name,
        TIME_CLAIMS.includes(name) && typeof value === 'number' ? now + value : value,
      ]),
    );
    const input = `${encode(idToken.header)}.${encode({ ...claims, nonce: nonce ?? undefined })}`;
    return `${input}.${sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
  };

  const fetchReply = (input: string | URL | Request): Response => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${discovery.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`) return Response.json(discovery);
    if (url === discovery.jwks_uri) {
      return Response.json({
        keys: recording.jwks.keys.map((key) => (key.kid === idToken.header.kid ? { ...key, n, e } : key)),
      });
    }
    if (url === discovery.token_endpoint) {
      if (codeUsed) return Response.json(recording.reusedCode.body, { status: recording.reusedCode.status });
      codeUsed = true;
      return Response.json({ ...recording.token, id_token: signedIdToken() });
    }
    if (url === discovery.userinfo_endpoint) {
      return Response.json(recording.userinfo.body, { status: recording.userinfo.status });
    }
    throw new Error(`the recording holds no reply for ${url}`);
  };

  const fetchStub = vi.fn(async (input: string | URL | Request) => fetchReply(input));
  vi.stubGlobal('fetch', fetchStub);

  return {
    requestedUrls: () => fetchStub.mock.calls.map(([input]) => (input instanceof Request ? input.url : String(input))),
    redirect: (authorizeUrl: URL, reply: Record<string, string>): string => {
      nonce = authorizeUrl.searchParams.get('nonce');
      const back = new URL(authorizeUrl.searchParams.get('redirect_uri') ?? '');
      const state = authorizeUrl.searchParams.get('state') ?? '';
      for (const [name, value] of Object.entries(reply)) back.searchParams.set(name, name === 'state' ? state : value);
      return `${back.pathname}${back.search}`;
    },
  };
}
