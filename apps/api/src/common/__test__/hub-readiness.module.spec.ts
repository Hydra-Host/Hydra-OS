// Proves the limits of the readiness connection against a TCP server that speaks just enough of the
// Postgres protocol: it never answers, or accepts the login only, or also answers each query with one row.
import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createHubReadinessDatabase, HUB_READINESS_IDLE_LIMIT_MS } from '../hub-readiness.module';
import type { HubReadinessDatabase } from '../hub-readiness.service';

const LIMIT_MS = 300;
const SLACK_MS = 1500;

type FakeDatabaseMode = 'silent' | 'login-only' | 'answers';

function int16(value: number): Buffer {
  const buffer = Buffer.alloc(2);
  buffer.writeInt16BE(value);
  return buffer;
}

function int32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value);
  return buffer;
}

function message(type: string, body: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.concat([Buffer.from(type, 'latin1'), int32(body.length + 4), body]);
}

const LOGIN_ACCEPTED = Buffer.concat([message('R', int32(0)), message('Z', Buffer.from('I'))]);
const ONE_ROW = Buffer.concat([
  message(
    'T',
    Buffer.concat([int16(1), Buffer.from('?column?\0'), int32(0), int16(0), int32(23), int16(4), int32(-1), int16(0)]),
  ),
  message('D', Buffer.concat([int16(1), int32(1), Buffer.from('1')])),
  message('C', Buffer.from('SELECT 1\0')),
  message('Z', Buffer.from('I')),
]);
const SIMPLE_QUERY = 'Q'.charCodeAt(0);
const PARSE = 'P'.charCodeAt(0);

interface FakeDatabase {
  url: string;
  opened: () => number;
  closedByClient: () => number;
  firstBytes: () => string;
  stop: () => Promise<void>;
}

async function startFakeDatabase(mode: FakeDatabaseMode): Promise<FakeDatabase> {
  const sockets = new Set<Socket>();
  let opened = 0;
  let closedByClient = 0;
  let firstBytes = '';
  const server: Server = createServer((socket) => {
    opened += 1;
    sockets.add(socket);
    let loggedIn = false;
    socket.on('data', (chunk) => {
      if (firstBytes === '') firstBytes = chunk.toString('latin1');
      if (mode === 'silent') return;
      if (!loggedIn) {
        loggedIn = true;
        socket.write(LOGIN_ACCEPTED);
      } else if (mode === 'answers' && chunk[0] === SIMPLE_QUERY) {
        socket.write(ONE_ROW);
      } else if (mode === 'answers' && chunk[0] === PARSE) {
        socket.write(Buffer.concat([message('1'), message('2'), ONE_ROW]));
      }
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      closedByClient += 1;
      sockets.delete(socket);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    url: `postgresql://hub:secret@127.0.0.1:${port}/hub`,
    opened: () => opened,
    closedByClient: () => closedByClient,
    firstBytes: () => firstBytes,
    stop: async () => {
      sockets.forEach((socket) => socket.destroy());
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function elapsedUntilRejected(query: Promise<unknown>): Promise<number> {
  const started = Date.now();
  await expect(query).rejects.toBeDefined();
  return Date.now() - started;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('createHubReadinessDatabase', () => {
  let fake: FakeDatabase | undefined;
  let database: HubReadinessDatabase | undefined;

  afterEach(async () => {
    await database?.$disconnect();
    await fake?.stop();
    database = undefined;
    fake = undefined;
  });

  it('gives up the connect at the limit when the server never answers', async () => {
    fake = await startFakeDatabase('silent');
    database = createHubReadinessDatabase(fake.url, LIMIT_MS);

    const elapsed = await elapsedUntilRejected(database.$queryRaw`SELECT 1`);

    expect(elapsed).toBeGreaterThanOrEqual(LIMIT_MS - 50);
    expect(elapsed).toBeLessThan(LIMIT_MS + SLACK_MS);
  });

  it('gives up a query at the limit and closes the connection that ran it', async () => {
    fake = await startFakeDatabase('login-only');
    database = createHubReadinessDatabase(fake.url, LIMIT_MS);

    const elapsed = await elapsedUntilRejected(database.$queryRaw`SELECT 1`);

    expect(elapsed).toBeGreaterThanOrEqual(LIMIT_MS - 50);
    expect(elapsed).toBeLessThan(LIMIT_MS + SLACK_MS);
    await expect.poll(() => fake?.closedByClient(), { timeout: SLACK_MS }).toBe(1);
  });

  it('holds one connection when two queries run at one time', async () => {
    fake = await startFakeDatabase('login-only');
    database = createHubReadinessDatabase(fake.url, LIMIT_MS);

    const queries = [database.$queryRaw`SELECT 1`, database.$queryRaw`SELECT 1`].map((query) =>
      expect(query).rejects.toBeDefined(),
    );
    await pause(LIMIT_MS / 2);

    expect(fake.opened()).toBe(1);
    await Promise.all(queries);
  });

  it('names its connection, so the database shows which one is the probe', async () => {
    fake = await startFakeDatabase('login-only');
    database = createHubReadinessDatabase(fake.url, LIMIT_MS);

    await elapsedUntilRejected(database.$queryRaw`SELECT 1`);

    expect(fake.firstBytes()).toContain('application_name\u0000hydraos-hub-readiness\u0000');
  });

  it('runs each probe on the same open connection while the probes come inside the idle limit', async () => {
    fake = await startFakeDatabase('answers');
    database = createHubReadinessDatabase(fake.url, LIMIT_MS, 2000);

    await expect(database.$queryRaw`SELECT 1`).resolves.toEqual([{ '?column?': 1 }]);
    await pause(300);
    await expect(database.$queryRaw`SELECT 1`).resolves.toEqual([{ '?column?': 1 }]);

    expect(fake.opened()).toBe(1);
    expect(fake.closedByClient()).toBe(0);
  });

  it('closes the connection when no probe comes for the idle limit', async () => {
    fake = await startFakeDatabase('answers');
    database = createHubReadinessDatabase(fake.url, LIMIT_MS, 200);

    await database.$queryRaw`SELECT 1`;
    expect(fake.closedByClient()).toBe(0);

    await expect.poll(() => fake?.closedByClient(), { timeout: SLACK_MS }).toBe(1);
  });

  it('sets the idle limit to 60 s', () => {
    expect(HUB_READINESS_IDLE_LIMIT_MS).toBe(60_000);
  });
});
