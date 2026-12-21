// Proves the S3 object store against a local server: the object address, the signed request, retries and failures.
// The addresses and the retry rules are those measured from the AWS SDK client that the store replaced.
import { createHash, createHmac } from 'crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'http';
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { S3ObjectStore, s3ObjectUrl } from '../s3-object-store';
import { sleep } from '../sleep';

vi.mock('../sleep', () => ({ sleep: vi.fn(() => Promise.resolve()) }));

const BUCKET = 'brokkr-device-data-dev';
const KEY = '12/20261209-1001/lshw.json';
const SECRET = 'test-secret-key';

const ADDRESSES: Array<[endpoint: string, bucket: string, key: string, url: string]> = [
  ['https://acct.r2.cloudflarestorage.com', BUCKET, KEY, `https://${BUCKET}.acct.r2.cloudflarestorage.com/${KEY}`],
  ['https://acct.r2.cloudflarestorage.com/', BUCKET, KEY, `https://${BUCKET}.acct.r2.cloudflarestorage.com/${KEY}`],
  [
    'https://acct.r2.cloudflarestorage.com/prefix',
    BUCKET,
    KEY,
    `https://${BUCKET}.acct.r2.cloudflarestorage.com/prefix/${KEY}`,
  ],
  [
    'https://acct.r2.cloudflarestorage.com/prefix/',
    BUCKET,
    KEY,
    `https://${BUCKET}.acct.r2.cloudflarestorage.com/prefix//${KEY}`,
  ],
  [
    'https://acct.r2.cloudflarestorage.com?x=1#frag',
    BUCKET,
    KEY,
    `https://${BUCKET}.acct.r2.cloudflarestorage.com/${KEY}`,
  ],
  ['http://minio:9000', BUCKET, KEY, `http://${BUCKET}.minio:9000/${KEY}`],
  ['https://S3.Example.COM:443', BUCKET, KEY, `https://${BUCKET}.s3.example.com/${KEY}`],
  ['http://s3.example.com:80', BUCKET, KEY, `http://${BUCKET}.s3.example.com/${KEY}`],
  ['https://s3.example.com:8443', BUCKET, KEY, `https://${BUCKET}.s3.example.com:8443/${KEY}`],
  ['https://user:pw@s3.example.com', BUCKET, KEY, `https://${BUCKET}.s3.example.com/${KEY}`],
  ['http://127.0.0.1:9000', BUCKET, KEY, `http://127.0.0.1:9000/${BUCKET}/${KEY}`],
  ['https://127.0.0.1:9000/base', BUCKET, KEY, `https://127.0.0.1:9000/base/${BUCKET}/${KEY}`],
  ['https://127.0.0.1:9000/base/', BUCKET, KEY, `https://127.0.0.1:9000/base/${BUCKET}/${KEY}`],
  ['http://[::1]:9000', BUCKET, KEY, `http://[::1]:9000/${BUCKET}/${KEY}`],
  ['https://s3.example.com', 'abc', KEY, `https://abc.s3.example.com/${KEY}`],
  ['https://s3.example.com', 'a'.repeat(63), KEY, `https://${'a'.repeat(63)}.s3.example.com/${KEY}`],
  ['https://s3.example.com', 'ab', KEY, `https://s3.example.com/ab/${KEY}`],
  ['https://s3.example.com', 'a'.repeat(64), KEY, `https://s3.example.com/${'a'.repeat(64)}/${KEY}`],
  ['https://s3.example.com', 'my.dotted.bucket', KEY, `https://s3.example.com/my.dotted.bucket/${KEY}`],
  ['https://s3.example.com', 'UPPER', KEY, `https://s3.example.com/UPPER/${KEY}`],
  ['https://s3.example.com', 'bucket_underscore', KEY, `https://s3.example.com/bucket_underscore/${KEY}`],
  ['https://s3.example.com', 'trailing-', KEY, `https://s3.example.com/trailing-/${KEY}`],
  ['https://s3.example.com', '-leading', KEY, `https://s3.example.com/-leading/${KEY}`],
  ['https://s3.example.com', 'has space', KEY, `https://s3.example.com/has%20space/${KEY}`],
  ['https://s3.example.com/prefix', 'UPPER', KEY, `https://s3.example.com/prefix/UPPER/${KEY}`],
  [
    'https://s3.example.com',
    BUCKET,
    'dev uuid/2026/a b+c&d=e?f#g%h.json',
    `https://${BUCKET}.s3.example.com/dev%20uuid/2026/a%20b%2Bc%26d%3De%3Ff%23g%25h.json`,
  ],
  [
    'https://s3.example.com',
    BUCKET,
    'ünï/日本.json',
    `https://${BUCKET}.s3.example.com/%C3%BCn%C3%AF/%E6%97%A5%E6%9C%AC.json`,
  ],
  ['https://s3.example.com', BUCKET, 'a//b.json', `https://${BUCKET}.s3.example.com/a//b.json`],
  ['https://s3.example.com', BUCKET, '/leading.json', `https://${BUCKET}.s3.example.com//leading.json`],
  ['https://s3.example.com', BUCKET, 'trailing/', `https://${BUCKET}.s3.example.com/trailing/`],
  [
    'https://s3.example.com',
    BUCKET,
    "it's (ok)!*~.json",
    `https://${BUCKET}.s3.example.com/it%27s%20%28ok%29%21%2A~.json`,
  ],
  [
    'https://s3.example.com',
    BUCKET,
    'semi;colon,comma:colon@at$dollar.json',
    `https://${BUCKET}.s3.example.com/semi%3Bcolon%2Ccomma%3Acolon%40at%24dollar.json`,
  ],
  [
    'http://127.0.0.1:9000',
    'UPPER',
    "it's (ok)!*~ a+b.json",
    'http://127.0.0.1:9000/UPPER/it%27s%20%28ok%29%21%2A~%20a%2Bb.json',
  ],
];

type Answer = { status: number; body?: string; headers?: Record<string, string> } | 'close';

interface ReceivedRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

function errorDocument(code: string, message?: string): string {
  const messageTag = message === undefined ? '' : `<Message>${message}</Message>`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code>${messageTag}<RequestId>R1</RequestId></Error>`;
}

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

function signatureOf(request: ReceivedRequest, signedHeaders: string, scope: string): string {
  const [date = '', region = '', service = ''] = scope.split('/');
  const headerLines = signedHeaders.split(';').map((name) => `${name}:${String(request.headers[name]).trim()}\n`);
  const canonicalRequest = [
    request.method,
    request.path,
    '',
    headerLines.join(''),
    signedHeaders,
    request.headers['x-amz-content-sha256'],
  ].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', request.headers['x-amz-date'], scope, sha256(canonicalRequest)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${SECRET}`, date), region), service), 'aws4_request');
  return hmac(signingKey, stringToSign).toString('hex');
}

describe('s3ObjectUrl', () => {
  it.each(ADDRESSES)('addresses endpoint %s, bucket %s, key %s as the AWS SDK did', (endpoint, bucket, key, url) => {
    expect(s3ObjectUrl(endpoint, bucket, key)).toBe(url);
  });

  it('refuses an endpoint with no scheme', () => {
    expect(() => s3ObjectUrl('s3.example.com', BUCKET, KEY)).toThrow('Invalid URL');
  });

  it('refuses an endpoint of another scheme', () => {
    expect(() => s3ObjectUrl('ftp://s3.example.com', BUCKET, KEY)).toThrow(
      'Custom endpoint `ftp://s3.example.com/` was not a valid URI',
    );
  });

  it.each(['a/../b.json', 'a/./b.json', './dot/../dots.json', '..'])('refuses the key %s', (key) => {
    expect(() => s3ObjectUrl('https://s3.example.com', BUCKET, key)).toThrow(
      `Object key ${key} has a segment that a URL cannot carry`,
    );
  });
});

describe('S3ObjectStore', () => {
  let server: Server;
  let answers: Answer[];
  let received: ReceivedRequest[];
  let store: S3ObjectStore;

  const storeAt = (endpoint: string): S3ObjectStore =>
    new S3ObjectStore({ endpoint, bucket: 'bucket', accessKeyId: 'access', secretAccessKey: SECRET });

  const firstRequest = (): ReceivedRequest => {
    const [request] = received;
    if (request === undefined) throw new Error('The store received no request');
    return request;
  };

  const waits = (): number[] => vi.mocked(sleep).mock.calls.map(([ms]) => ms);

  beforeAll(async () => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      const answer: Answer = answers[Math.min(received.length, answers.length - 1)] ?? { status: 500 };
      const entry = {
        method: request.method ?? '',
        path: request.url ?? '',
        headers: request.headers,
        body: Buffer.alloc(0),
      };
      received.push(entry);
      if (answer === 'close') {
        request.socket.destroy();
        return;
      }
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        entry.body = Buffer.concat(chunks);
        response.writeHead(answer.status, { 'content-type': 'application/xml', ...answer.headers });
        response.end(answer.body ?? '');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    answers = [{ status: 200 }];
    received = [];
    vi.mocked(sleep).mockClear();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const { port } = server.address() as AddressInfo;
    store = storeAt(`http://127.0.0.1:${port}`);
  });

  describe('the request', () => {
    it('puts the body under the bucket and the key', async () => {
      await store.putObject(KEY, '{"a":1}', 'application/json');

      expect(received).toHaveLength(1);
      expect(firstRequest().method).toBe('PUT');
      expect(firstRequest().path).toBe(`/bucket/${KEY}`);
      expect(firstRequest().body.toString()).toBe('{"a":1}');
      expect(firstRequest().headers).toMatchObject({
        'content-type': 'application/json',
        'content-length': '7',
        'x-amz-content-sha256': sha256('{"a":1}'),
      });
    });

    it('sends text as UTF-8 and names the hash of those bytes', async () => {
      const text = 'héllo ☃ 😀';

      await store.putObject(KEY, text, 'application/json');

      expect(firstRequest().body).toEqual(Buffer.from(text, 'utf8'));
      expect(firstRequest().headers['content-length']).toBe(String(Buffer.byteLength(text)));
      expect(firstRequest().headers['x-amz-content-sha256']).toBe(sha256(Buffer.from(text, 'utf8')));
    });

    it('sends an empty body', async () => {
      await store.putObject(KEY, '', 'application/json');

      expect(firstRequest().body).toHaveLength(0);
      expect(firstRequest().headers['x-amz-content-sha256']).toBe(sha256(''));
    });

    it.each([KEY, "it's (ok)!*~ a+b&c=d?e#f%g.json", 'ünï/日本.json'])(
      'signs the request for key %s with SigV4, service s3, region auto',
      async (key) => {
        await store.putObject(key, '{"a":1}', 'application/json');

        const authorization =
          /^AWS4-HMAC-SHA256 Credential=access\/(\S+), SignedHeaders=(\S+), Signature=([0-9a-f]{64})$/.exec(
            firstRequest().headers.authorization ?? '',
          );
        const [, scope = '', signedHeaders = '', signature = ''] = authorization ?? [];
        expect(scope).toMatch(/^\d{8}\/auto\/s3\/aws4_request$/);
        expect(firstRequest().headers['x-amz-date']).toMatch(new RegExp(`^${scope.slice(0, 8)}T\\d{6}Z$`));
        expect(signedHeaders.split(';')).toEqual(
          expect.arrayContaining(['content-type', 'host', 'x-amz-content-sha256', 'x-amz-date']),
        );
        expect(signature).toBe(signatureOf(firstRequest(), signedHeaders, scope));
      },
    );

    it('makes no request for a key that a URL cannot carry', async () => {
      await expect(store.putObject('a/../b.json', '{}', 'application/json')).rejects.toThrow(
        'Object key a/../b.json has a segment that a URL cannot carry',
      );
      expect(received).toHaveLength(0);
    });
  });

  describe('the answer', () => {
    it.each([200, 201, 204])('takes a %i as stored', async (status) => {
      answers = [{ status }];

      await expect(store.putObject(KEY, '{}', 'application/json')).resolves.toBeUndefined();
      expect(received).toHaveLength(1);
    });

    it('takes a 200 with a body that is no error document as stored', async () => {
      answers = [{ status: 200, body: '<PutObjectResult/>' }];

      await expect(store.putObject(KEY, '{}', 'application/json')).resolves.toBeUndefined();
    });

    it('does not follow a redirect', async () => {
      answers = [
        {
          status: 307,
          headers: { location: '/elsewhere' },
          body: errorDocument('TemporaryRedirect', 'Please re-send.'),
        },
        { status: 200 },
      ];

      await expect(store.putObject(KEY, '{}', 'application/json')).rejects.toThrow('Please re-send.');
      expect(received).toHaveLength(1);
    });

    it.each([400, 403, 404, 409, 412, 501])('does not retry a %i', async (status) => {
      answers = [{ status, body: errorDocument('SomeCode', `Some message ${status}`) }];

      await expect(store.putObject(KEY, '{}', 'application/json')).rejects.toThrow(`Some message ${status}`);
      expect(received).toHaveLength(1);
      expect(sleep).not.toHaveBeenCalled();
    });
  });

  describe('retries', () => {
    it.each([500, 502, 503, 504])('makes three attempts on a %i, with a growing wait', async (status) => {
      answers = [{ status, body: errorDocument('SomeCode', `Some message ${status}`) }];

      await expect(store.putObject(KEY, '{}', 'application/json')).rejects.toThrow(`Some message ${status}`);
      expect(received).toHaveLength(3);
      expect(waits()).toEqual([50, 100]);
    });

    it('waits five times longer when the store throttles with a 429', async () => {
      answers = [{ status: 429, body: errorDocument('TooManyRequests', 'Slow down.') }];

      await expect(store.putObject(KEY, '{}', 'application/json')).rejects.toThrow('Slow down.');
      expect(received).toHaveLength(3);
      expect(waits()).toEqual([250, 500]);
    });

    it.each(['SlowDown', 'Throttling', 'RequestThrottled'])(
      'takes the error code %s as throttling under any status',
      async (code) => {
        answers = [{ status: 400, body: errorDocument(code, 'Reduce your request rate.') }];

        await expect(store.putObject(KEY, '{}', 'application/json')).rejects.toThrow('Reduce your request rate.');
        expect(received).toHaveLength(3);
        expect(waits()).toEqual([250, 500]);
      },
    );

    it.each(['RequestTimeout', 'RequestTimeoutException', 'TimeoutError'])(
      'retries the error code %s under any status',
      async (code) => {
        answers = [{ status: 400, body: errorDocument(code, 'Socket not read in time.') }];

        await expect(store.putObject(KEY, '{}', 'application/json')).rejects.toThrow('Socket not read in time.');
        expect(received).toHaveLength(3);
        expect(waits()).toEqual([50, 100]);
      },
    );

    it('stops at the first attempt that the store accepts', async () => {
      answers = [{ status: 503, body: errorDocument('ServiceUnavailable', 'Busy.') }, { status: 200 }];

      await expect(store.putObject(KEY, '{"a":1}', 'application/json')).resolves.toBeUndefined();
      expect(received.map((request) => request.body.toString())).toEqual(['{"a":1}', '{"a":1}']);
      expect(waits()).toEqual([50]);
    });

    it('reads a success status with an error document as a failure that can pass', async () => {
      answers = [{ status: 200, body: errorDocument('InternalError', 'We encountered an internal error.') }];

      await expect(store.putObject(KEY, '{}', 'application/json')).rejects.toThrow('We encountered an internal error.');
      expect(received).toHaveLength(3);
    });

    it('stores on the attempt after a success status with an error document', async () => {
      answers = [{ status: 200, body: errorDocument('InternalError', 'Late failure.') }, { status: 200 }];

      await expect(store.putObject(KEY, '{}', 'application/json')).resolves.toBeUndefined();
      expect(received).toHaveLength(2);
    });

    it('retries when the store closes the connection', async () => {
      answers = ['close', 'close', { status: 200 }];

      await expect(store.putObject(KEY, '{}', 'application/json')).resolves.toBeUndefined();
      expect(received).toHaveLength(3);
      expect(waits()).toEqual([50, 100]);
    });

    it('gives up after three closed connections', async () => {
      answers = ['close'];

      await expect(store.putObject(KEY, '{}', 'application/json')).rejects.toThrow('socket hang up');
      expect(received).toHaveLength(3);
    });

    it('makes three attempts when nothing listens', async () => {
      const idle = createServer();
      await new Promise<void>((resolve) => idle.listen(0, '127.0.0.1', resolve));
      const { port } = idle.address() as AddressInfo;
      await new Promise((resolve) => idle.close(resolve));

      await expect(storeAt(`http://127.0.0.1:${port}`).putObject(KEY, '{}', 'application/json')).rejects.toThrow(
        `connect ECONNREFUSED 127.0.0.1:${port}`,
      );
      expect(waits()).toEqual([50, 100]);
    });

    it('waits as long as the store asks in seconds', async () => {
      answers = [
        { status: 503, headers: { 'retry-after': '2' }, body: errorDocument('SlowDown', 'Busy.') },
        { status: 200 },
      ];

      await store.putObject(KEY, '{}', 'application/json');

      expect(waits()).toEqual([2000]);
    });

    it('waits until the date that the store names', async () => {
      const date = new Date(Date.now() + 4000).toUTCString();
      answers = [
        { status: 503, headers: { 'retry-after': date }, body: errorDocument('ServiceUnavailable', 'Busy.') },
        { status: 200 },
      ];

      await store.putObject(KEY, '{}', 'application/json');

      expect(waits()[0]).toBeGreaterThan(2000);
      expect(waits()[0]).toBeLessThanOrEqual(4000);
    });

    it('waits at most five seconds over its own backoff', async () => {
      answers = [
        { status: 429, headers: { 'retry-after': '60' }, body: errorDocument('TooManyRequests', 'Busy.') },
        { status: 200 },
      ];

      await store.putObject(KEY, '{}', 'application/json');

      expect(waits()).toEqual([5250]);
    });

    it.each(['soon', '-5', 'Wed, 21 Oct 2015 07:28:00 GMT'])('keeps its own backoff for the wait %s', async (value) => {
      answers = [
        { status: 503, headers: { 'retry-after': value }, body: errorDocument('ServiceUnavailable', 'Busy.') },
        { status: 200 },
      ];

      await store.putObject(KEY, '{}', 'application/json');

      expect(waits()).toEqual([50]);
    });
  });

  describe('the failure message', () => {
    it('is the message of the error document, with its entities decoded once', async () => {
      const message = 'The &#39;x-amz&#39; &lt;header&gt; &quot;q&quot; &apos;a&apos; &amp;amp; &#x26; &#8364;';
      answers = [{ status: 400, body: errorDocument('InvalidRequest', message) }];

      await expect(store.putObject(KEY, '{}', 'application/json')).rejects.toThrow(
        new Error(`The 'x-amz' <header> "q" 'a' &amp; & €`),
      );
    });

    it.each([
      ['an error document with no message', errorDocument('AccessDenied')],
      ['an error document with an empty message', errorDocument('AccessDenied', '')],
    ])('is the error code for %s', async (_case, body) => {
      answers = [{ status: 403, body }];

      await expect(store.putObject(KEY, '{}', 'application/json')).rejects.toThrow(new Error('AccessDenied'));
    });

    it.each([
      ['no body', ''],
      ['a page of a proxy', '<html><body><h1>403 Forbidden</h1></body></html>'],
      ['plain text', 'Forbidden'],
      ['JSON', '{"message":"no"}'],
    ])('is the status for %s', async (_case, body) => {
      answers = [{ status: 403, body }];

      await expect(store.putObject(KEY, '{}', 'application/json')).rejects.toThrow(new Error('HTTP 403'));
    });
  });

  describe('getObject', () => {
    it('gets the object bytes from the bucket and the key with a signed request', async () => {
      answers = [{ status: 200, body: '{"a":1}' }];

      const bytes = await store.getObject(KEY);

      expect(new TextDecoder().decode(bytes ?? new Uint8Array())).toBe('{"a":1}');
      expect(received).toHaveLength(1);
      expect(firstRequest().method).toBe('GET');
      expect(firstRequest().path).toBe(`/bucket/${KEY}`);
      expect(firstRequest().headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=access\//);
    });

    it('is null for a 404', async () => {
      answers = [{ status: 404, body: '' }];

      await expect(store.getObject(KEY)).resolves.toBeNull();
      expect(received).toHaveLength(1);
    });

    it('is null for a NoSuchKey document under any status', async () => {
      answers = [{ status: 403, body: errorDocument('NoSuchKey', 'The specified key does not exist.') }];

      await expect(store.getObject(KEY)).resolves.toBeNull();
      expect(received).toHaveLength(1);
    });

    it('retries a 503 and returns the object of the next attempt', async () => {
      answers = [{ status: 503, body: errorDocument('ServiceUnavailable', 'Busy.') }, { status: 200, body: 'ok' }];

      const bytes = await store.getObject(KEY);

      expect(new TextDecoder().decode(bytes ?? new Uint8Array())).toBe('ok');
      expect(waits()).toEqual([50]);
    });

    it('does not retry a 403', async () => {
      answers = [{ status: 403, body: errorDocument('AccessDenied', 'Denied.') }];

      await expect(store.getObject(KEY)).rejects.toThrow('Denied.');
      expect(received).toHaveLength(1);
    });

    it('waits as long as the store asks in Retry-After', async () => {
      answers = [
        { status: 503, headers: { 'retry-after': '2' }, body: errorDocument('SlowDown', 'Busy.') },
        { status: 200, body: 'ok' },
      ];

      await store.getObject(KEY);

      expect(waits()).toEqual([2000]);
    });

    it('reads a success status with an error document as a failure that can pass', async () => {
      answers = [{ status: 200, body: errorDocument('InternalError', 'Late failure.') }];

      await expect(store.getObject(KEY)).rejects.toThrow('Late failure.');
      expect(received).toHaveLength(3);
    });
  });
});
