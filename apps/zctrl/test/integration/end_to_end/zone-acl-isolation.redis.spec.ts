// Proves on a real Redis that a zone login built from the shared rule tokens reaches only its own keys and channels,
// and that BullMQ still works under it. Each run creates two throwaway ACL users and removes them and their keys.
import { randomUUID } from 'node:crypto';

import { zoneAclRedisCloudRuleTokens, zoneAclRuleTokens } from '@repo/utils';
import { Queue, Worker } from 'bullmq';
import Redis from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.unmock('bullmq');
vi.unmock('ioredis');

const testRedisUrl = process.env.BRIDGE_TEST_REDIS_URL ?? '';

const NOPERM = /^NOPERM/;
const WAIT_MS = 15_000;

interface Zone {
  id: string;
  username: string;
  password: string;
}

interface Harness {
  admin: Redis;
  a: Zone;
  b: Zone;
  sharedProbe: string;
  connections: Redis[];
  closers: (() => Promise<void>)[];
}

const activeHarnesses: Harness[] = [];

function makeZone(): Zone {
  const id = randomUUID();
  return { id, username: `acl-isolation-${id}`, password: randomUUID() };
}

function connect(harness: Harness, zone?: Zone): Redis {
  const url = new URL(testRedisUrl);
  if (zone !== undefined) {
    url.username = zone.username;
    url.password = zone.password;
  }
  const redis = new Redis(url.toString(), { maxRetriesPerRequest: null });
  harness.connections.push(redis);
  return redis;
}

function bullmqConnection(zone?: Zone) {
  const url = new URL(testRedisUrl);
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    db: Number(url.pathname.slice(1) || 0),
    username: zone?.username,
    password: zone?.password,
    maxRetriesPerRequest: null,
  };
}

async function makeHarness(ruleTokens: (zoneId: string) => string[]): Promise<Harness> {
  const harness: Harness = {
    admin: new Redis(testRedisUrl, { maxRetriesPerRequest: null }),
    a: makeZone(),
    b: makeZone(),
    sharedProbe: randomUUID(),
    connections: [],
    closers: [],
  };
  activeHarnesses.push(harness);
  for (const zone of [harness.a, harness.b]) {
    await harness.admin.call(
      'ACL',
      'SETUSER',
      zone.username,
      'reset',
      'on',
      `>${zone.password}`,
      ...ruleTokens(zone.id),
    );
  }
  return harness;
}

async function removeKeys(redis: Redis, match: string): Promise<void> {
  const stream = redis.scanStream({ match, count: 100 });
  for await (const keys of stream) {
    if (keys.length > 0) await redis.del(...keys);
  }
}

async function subscribeOnce(harness: Harness, zone: Zone, channel: string): Promise<unknown> {
  return connect(harness, zone).subscribe(channel);
}

async function consumeOne(harness: Harness, prefix: string, zone?: Zone): Promise<{ done: Promise<string> }> {
  let consumed: (name: string) => void = () => {};
  const done = new Promise<string>((resolve) => {
    consumed = resolve;
  });
  const worker = new Worker(
    'inbox',
    async (job) => {
      consumed(job.name);
    },
    { prefix, connection: bullmqConnection(zone) },
  );
  harness.closers.push(() => worker.close());
  await worker.waitUntilReady();
  return { done };
}

function makeQueue(harness: Harness, prefix: string, zone?: Zone): Queue {
  const queue = new Queue('inbox', { prefix, connection: bullmqConnection(zone) });
  harness.closers.push(() => queue.close());
  return queue;
}

afterEach(async () => {
  for (const harness of activeHarnesses.splice(0)) {
    await Promise.allSettled(harness.closers.map((close) => close()));
    for (const redis of harness.connections) redis.disconnect();
    for (const zone of [harness.a, harness.b]) {
      await harness.admin.call('ACL', 'DELUSER', zone.username);
      await removeKeys(harness.admin, `${zone.id}:*`);
    }
    await removeKeys(harness.admin, `results:inbox:${harness.sharedProbe}*`);
    await harness.admin.quit();
  }
});

describe.runIf(testRedisUrl !== '').each([
  ['self-managed Redis', zoneAclRuleTokens],
  ['Redis Cloud', zoneAclRedisCloudRuleTokens],
])('zone Redis login under the %s rule tokens', (_name, ruleTokens) => {
  it('is denied the keys of another zone, the shared results keys and KEYS', async () => {
    const harness = await makeHarness(ruleTokens);
    const zoneA = connect(harness, harness.a);
    const foreignKeys = [`${harness.b.id}:inbox:probe`, `results:inbox:${harness.sharedProbe}`];
    for (const key of foreignKeys) await harness.admin.hset(key, 'field', 'kept');

    for (const key of foreignKeys) {
      await expect(zoneA.hset(key, 'field', 'overwritten')).rejects.toThrow(NOPERM);
      await expect(zoneA.del(key)).rejects.toThrow(NOPERM);
      await expect(harness.admin.hget(key, 'field')).resolves.toBe('kept');
    }
    await expect(zoneA.call('KEYS', '*')).rejects.toThrow(NOPERM);
    await expect(zoneA.hset(`${harness.a.id}:inbox:probe`, 'field', 'own')).resolves.toBe(1);
  });

  it('is denied every pub/sub channel but its own', async () => {
    const harness = await makeHarness(ruleTokens);
    const zoneA = connect(harness, harness.a);
    const ownChannel = `${harness.a.id}:work:result:channel`;

    for (const channel of ['results:x', 'sse:notifications', `${harness.b.id}:work:result:channel`]) {
      await expect(zoneA.publish(channel, 'forged')).rejects.toThrow(NOPERM);
      await expect(subscribeOnce(harness, harness.a, channel)).rejects.toThrow(NOPERM);
    }

    const subscriber = connect(harness, harness.a);
    const received = new Promise<string>((resolve) => {
      subscriber.on('message', (channel: string, message: string) => resolve(`${channel}=${message}`));
    });
    await expect(subscriber.subscribe(ownChannel)).resolves.toBe(1);
    await expect(zoneA.publish(ownChannel, 'result')).resolves.toBe(1);
    await expect(received).resolves.toBe(`${ownChannel}=result`);
  });

  it(
    'runs a BullMQ queue and worker on its own inbox',
    async () => {
      const harness = await makeHarness(ruleTokens);
      const consumed = await consumeOne(harness, harness.a.id, harness.a);

      await makeQueue(harness, harness.a.id, harness.a).add('job.result', { ok: true });

      await expect(consumed.done).resolves.toBe('job.result');
    },
    WAIT_MS,
  );

  it(
    'cannot stop the inbox of another zone by pausing its own',
    async () => {
      const harness = await makeHarness(ruleTokens);
      const ownQueue = makeQueue(harness, harness.a.id, harness.a);
      await ownQueue.pause();
      await expect(ownQueue.isPaused()).resolves.toBe(true);
      const consumed = await consumeOne(harness, harness.b.id);

      await makeQueue(harness, harness.b.id, harness.b).add('job.result', { ok: true });

      await expect(consumed.done).resolves.toBe('job.result');
    },
    WAIT_MS,
  );
});

describe.runIf(testRedisUrl !== '')('Redis Cloud rule tokens applied over a login that has every channel', () => {
  async function applyOverAllChannels(harness: Harness, zone: Zone, tokens: string[]): Promise<Redis> {
    await harness.admin.call('ACL', 'SETUSER', zone.username, 'reset', 'on', `>${zone.password}`, 'allchannels');
    await harness.admin.call('ACL', 'SETUSER', zone.username, ...tokens);
    return connect(harness, zone);
  }

  it('close every foreign channel and keep the own one', async () => {
    const harness = await makeHarness(zoneAclRedisCloudRuleTokens);
    const zoneA = await applyOverAllChannels(harness, harness.a, zoneAclRedisCloudRuleTokens(harness.a.id));

    await expect(zoneA.publish('sse:notifications', 'forged')).rejects.toThrow(NOPERM);
    await expect(zoneA.publish(`${harness.b.id}:work:result:channel`, 'forged')).rejects.toThrow(NOPERM);
    await expect(zoneA.publish(`${harness.a.id}:work:result:channel`, 'result')).resolves.toBe(0);
  });

  it('are refused by Redis when resetchannels is missing', async () => {
    const harness = await makeHarness(zoneAclRedisCloudRuleTokens);
    const withoutReset = zoneAclRedisCloudRuleTokens(harness.b.id).filter((token) => token !== 'resetchannels');

    await expect(applyOverAllChannels(harness, harness.b, withoutReset)).rejects.toThrow(/resetchannels/);
  });
});
