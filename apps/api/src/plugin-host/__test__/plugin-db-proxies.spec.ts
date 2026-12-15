// proves the two denied db tokens throw on a member read and answer undefined to the probes of Nest, `await` and test
// tooling, and that the narrow schema client passes tagged templates to a stub full client and refuses the rest.
import { BullModule } from '@nestjs/bullmq';
import { EventEmitterModule, EventEmitterReadinessWatcher } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';

import { deniedPrismaClient, missingSchemaDb, narrowSchemaDb } from '../plugin-db-proxies';

const DENIED_FULL =
  'Plugin "hello-world" injects PLUGIN_PRISMA_CLIENT without dataAccess: \'full\' in its manifest and the db:full grant';
const MISSING_SCHEMA = 'Plugin "nomad" has no schemaName, so PLUGIN_SCHEMA_DB is not available';

const PROBES = [
  'then',
  'catch',
  'finally',
  'constructor',
  'toJSON',
  'toString',
  'valueOf',
  'inspect',
  'asymmetricMatch',
  'nodeType',
  '$$typeof',
  'onModuleInit',
  'onModuleDestroy',
  'onApplicationBootstrap',
  'beforeApplicationShutdown',
  'onApplicationShutdown',
];

const OBJECT_MEMBERS = Object.getOwnPropertyNames(Object.prototype);

describe('denied plugin db tokens', () => {
  it('throws the denied message on any client method of the full-client proxy', () => {
    const db = deniedPrismaClient('hello-world');
    expect(() => db.$queryRawUnsafe('SELECT 1')).toThrow(DENIED_FULL);
    expect(() => db.$executeRawUnsafe('SELECT 1')).toThrow(DENIED_FULL);
  });

  it('throws the denied message when a model delegate is read', () => {
    const db: object = deniedPrismaClient('hello-world');
    expect(() => Reflect.get(db, 'user')).toThrow(DENIED_FULL);
    expect(() => Reflect.get(db, 'organization')).toThrow(DENIED_FULL);
  });

  it('throws the missing-schema message on the schema proxy', () => {
    const db = missingSchemaDb('nomad');
    expect(() => db.$queryRaw`SELECT 1`).toThrow(MISSING_SCHEMA);
    expect(() => db.$executeRaw`SELECT 1`).toThrow(MISSING_SCHEMA);
    expect(() => db.$transaction(async () => undefined)).toThrow(MISSING_SCHEMA);
  });

  it.each(PROBES)('answers the %s probe with undefined', (probe) => {
    expect(Reflect.get(deniedPrismaClient('hello-world'), probe)).toBeUndefined();
    expect(Reflect.get(missingSchemaDb('nomad'), probe)).toBeUndefined();
  });

  it.each(OBJECT_MEMBERS)('answers a read of the Object.prototype member %s with undefined', (member) => {
    expect(Reflect.get(deniedPrismaClient('hello-world'), member)).toBeUndefined();
    expect(Reflect.get(missingSchemaDb('nomad'), member)).toBeUndefined();
  });

  it('answers a symbol property with undefined', () => {
    expect(Reflect.get(missingSchemaDb('nomad'), Symbol.toStringTag)).toBeUndefined();
    expect(Reflect.get(deniedPrismaClient('hello-world'), Symbol.iterator)).toBeUndefined();
  });

  it('resolves to itself when awaited', async () => {
    const db = missingSchemaDb('nomad');
    await expect(Promise.resolve(db)).resolves.toBe(db);
    expect(await db).toBe(db);
  });
});

const EXPOSED = 'which exposes only $queryRaw, $executeRaw, $transaction';
const EXPOSED_IN_TRANSACTION = 'which exposes only $queryRaw, $executeRaw';
const NOT_TAGGED = 'as a tagged template, not with a string or a prebuilt query';

function fullClient() {
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ scope: 'tx' }]),
    $executeRaw: vi.fn().mockResolvedValue(2),
    $queryRawUnsafe: vi.fn(),
    user: { findMany: vi.fn() },
  };
  const client = {
    $queryRaw: vi.fn().mockResolvedValue([{ scope: 'client' }]),
    $executeRaw: vi.fn().mockResolvedValue(3),
    $queryRawUnsafe: vi.fn(),
    $executeRawUnsafe: vi.fn(),
    $disconnect: vi.fn(),
    user: { findMany: vi.fn() },
    $transaction: vi.fn(),
  };
  client.$transaction.mockImplementation((fn: (inner: typeof tx) => unknown) => fn(tx));
  return { client, tx };
}

describe('narrowSchemaDb', () => {
  it('throws on a model delegate read and names the plugin and the member', () => {
    const db = narrowSchemaDb('hello-world', fullClient().client);
    expect(() => Reflect.get(db, 'user')).toThrow(
      `Plugin "hello-world" reads "user" on PLUGIN_SCHEMA_DB, ${EXPOSED}`,
    );
  });

  it.each(['$queryRawUnsafe', '$executeRawUnsafe', '$disconnect', '$extends'])('throws on a read of %s', (member) => {
    const db = narrowSchemaDb('hello-world', fullClient().client);
    expect(() => Reflect.get(db, member)).toThrow(
      `Plugin "hello-world" reads "${member}" on PLUGIN_SCHEMA_DB, ${EXPOSED}`,
    );
  });

  it('refuses a plain string and a prebuilt query object on both raw calls', () => {
    const { client } = fullClient();
    const db = narrowSchemaDb('hello-world', client);
    const prebuilt = { strings: ['SELECT 1'], values: [] };
    expect(() => Reflect.apply(db.$queryRaw, db, ['SELECT 1'])).toThrow(
      `Plugin "hello-world" must call PLUGIN_SCHEMA_DB.$queryRaw ${NOT_TAGGED}`,
    );
    expect(() => Reflect.apply(db.$queryRaw, db, [prebuilt])).toThrow(NOT_TAGGED);
    expect(() => Reflect.apply(db.$executeRaw, db, ['DELETE FROM greetings'])).toThrow(
      `Plugin "hello-world" must call PLUGIN_SCHEMA_DB.$executeRaw ${NOT_TAGGED}`,
    );
    expect(() => Reflect.apply(db.$executeRaw, db, [['DELETE FROM greetings']])).toThrow(NOT_TAGGED);
    expect(client.$queryRaw).not.toHaveBeenCalled();
    expect(client.$executeRaw).not.toHaveBeenCalled();
  });

  it('passes a tagged template and its values to the underlying client', async () => {
    const { client } = fullClient();
    const db = narrowSchemaDb('hello-world', client);
    await expect(db.$queryRaw`SELECT * FROM greetings WHERE id = ${7}`).resolves.toEqual([{ scope: 'client' }]);
    await expect(db.$executeRaw`DELETE FROM greetings WHERE id = ${9}`).resolves.toBe(3);
    expect(client.$queryRaw.mock.calls).toEqual([[['SELECT * FROM greetings WHERE id = ', ''], 7]]);
    expect(client.$executeRaw.mock.calls).toEqual([[['DELETE FROM greetings WHERE id = ', ''], 9]]);
  });

  it('gives the transaction callback the same narrow shape without $transaction', async () => {
    const { client, tx } = fullClient();
    const db = narrowSchemaDb('hello-world', client);
    const options = { maxWait: 100, timeout: 200 };
    const result = await db.$transaction(async (inner) => {
      expect(() => Reflect.get(inner, '$transaction')).toThrow(
        `Plugin "hello-world" reads "$transaction" on PLUGIN_SCHEMA_DB, ${EXPOSED_IN_TRANSACTION}`,
      );
      expect(() => Reflect.get(inner, 'user')).toThrow(EXPOSED_IN_TRANSACTION);
      expect(() => Reflect.get(inner, '$queryRawUnsafe')).toThrow(EXPOSED_IN_TRANSACTION);
      expect(() => Reflect.apply(inner.$queryRaw, inner, ['SELECT 1'])).toThrow(NOT_TAGGED);
      await inner.$executeRaw`DELETE FROM greetings`;
      return inner.$queryRaw`SELECT ${1}`;
    }, options);
    expect(result).toEqual([{ scope: 'tx' }]);
    expect(tx.$queryRaw.mock.calls).toEqual([[['SELECT ', ''], 1]]);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(client.$transaction).toHaveBeenCalledWith(expect.any(Function), options);
    expect(client.$queryRaw).not.toHaveBeenCalled();
  });

  it.each(PROBES)('answers the %s probe with undefined', (probe) => {
    expect(Reflect.get(narrowSchemaDb('hello-world', fullClient().client), probe)).toBeUndefined();
  });

  it.each(OBJECT_MEMBERS)('answers a read of the Object.prototype member %s with undefined', async (member) => {
    const db = narrowSchemaDb('hello-world', fullClient().client);
    expect(Reflect.get(db, member)).toBeUndefined();
    await db.$transaction(async (inner) => expect(Reflect.get(inner, member)).toBeUndefined());
  });

  it('answers a symbol property with undefined', () => {
    const db = narrowSchemaDb('hello-world', fullClient().client);
    expect(Reflect.get(db, Symbol.toStringTag)).toBeUndefined();
    expect(Reflect.get(db, Symbol.iterator)).toBeUndefined();
  });

  it('resolves to itself when awaited', async () => {
    const db = narrowSchemaDb('hello-world', fullClient().client);
    expect(await db).toBe(db);
  });
});

describe('provider explorers', () => {
  it('boots a module that holds each db token under the schedule, event and queue explorers', async () => {
    const narrow = narrowSchemaDb('hello-world', fullClient().client);
    const [inTransaction] = await narrow.$transaction(async (tx) => [tx]);
    const moduleRef = await Test.createTestingModule({
      imports: [
        ScheduleModule.forRoot(),
        EventEmitterModule.forRoot({ wildcard: true }),
        BullModule.forRoot({ connection: {} }),
        BullModule.registerQueue(),
      ],
      providers: [
        { provide: 'narrow', useValue: narrow },
        { provide: 'inTransaction', useValue: inTransaction },
        { provide: 'deniedFull', useValue: deniedPrismaClient('hello-world') },
        { provide: 'missingSchema', useValue: missingSchemaDb('nomad') },
      ],
    }).compile();

    await expect(moduleRef.init()).resolves.toBe(moduleRef);
    await expect(moduleRef.get(EventEmitterReadinessWatcher).waitUntilReady()).resolves.toBeUndefined();
    await moduleRef.close();
  });
});
