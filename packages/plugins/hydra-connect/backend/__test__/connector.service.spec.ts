// ConnectorService register and heartbeat against a stubbed fetch, with in-memory stand-ins for
// the instance row and the plugin Redis client.
import { Logger } from '@nestjs/common';
import { HeartbeatBodySchema } from '@repo/hydra-connect-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HydraConnectConfig } from '../../schemas';
import { ConnectClient } from '../connect.client';
import { REGISTER_LOCK_KEY } from '../connector.constants';
import { ConnectorService } from '../connector.service';
import {
  API_KEY,
  BASE_URL,
  configWith,
  fakeInstances,
  fakeRedis,
  INSTANCE_ID,
  requestsTo,
  stubHydraConnect,
} from './connector-fakes';

const REGISTER = '/api/v1/instances/register';
const HEARTBEAT = '/api/v1/instances/heartbeat';

const registered = () => ({ [REGISTER]: [{ status: 201, body: { instanceId: INSTANCE_ID, apiKey: API_KEY } }] });
const heartbeatOk = () => ({ status: 200, body: { serverTime: new Date().toISOString() } });

const built: ConnectorService[] = [];

function build(overrides: Partial<HydraConnectConfig> = {}) {
  const config = configWith(overrides);
  const instances = fakeInstances();
  const redis = fakeRedis();
  const connector = new ConnectorService(
    config,
    new ConnectClient(config),
    instances,
    redis,
    new Set(['webvm-terminal', 'hydra-connect']),
  );
  built.push(connector);
  return { connector, instances, redis };
}

async function buildRegistered(overrides: Partial<HydraConnectConfig> = {}) {
  const parts = build(overrides);
  stubHydraConnect(registered());
  await parts.connector.ensureRegistered();
  return parts;
}

describe('ConnectorService', () => {
  let logged: string[];

  beforeEach(() => {
    logged = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((message: unknown) => {
        logged.push(String(message));
      });
    }
  });

  afterEach(() => {
    for (const connector of built.splice(0)) connector.onApplicationShutdown();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('does nothing while dormant', async () => {
    const fetchMock = stubHydraConnect({});
    const { connector, instances } = build({ enabled: false });

    connector.onApplicationBootstrap();
    await connector.heartbeat();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(instances.find).not.toHaveBeenCalled();
  });

  it('registers with only the Hydra OS version and stores the credential', async () => {
    vi.stubEnv('HYDRAOS_VERSION', '2.7.1');
    const fetchMock = stubHydraConnect(registered());
    const { connector, instances, redis } = build();

    const instance = await connector.ensureRegistered();

    expect(instance).toMatchObject({ instanceId: INSTANCE_ID, apiKey: API_KEY });
    expect(instances.state.row).toMatchObject({ instanceId: INSTANCE_ID, apiKey: API_KEY });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(`${BASE_URL}/api/v1/instances/register`);
    expect(JSON.parse(String(init?.body))).toEqual({ hydraosVersion: '2.7.1' });
    expect(redis.store.size).toBe(0);
    vi.unstubAllEnvs();
  });

  it('returns the stored credential without calling Hydra Connect again', async () => {
    const fetchMock = stubHydraConnect(registered());
    const { connector } = build();

    await connector.ensureRegistered();
    await connector.ensureRegistered();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('leaves registration to the replica holding the lock', async () => {
    const fetchMock = stubHydraConnect(registered());
    const { connector, redis } = build();
    redis.store.set(REGISTER_LOCK_KEY, '1');

    await expect(connector.ensureRegistered()).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('survives a Hydra Connect 500 and releases the lock', async () => {
    stubHydraConnect({ [REGISTER]: [{ status: 500, body: { statusCode: 500, message: 'boom' } }] });
    const { connector, instances, redis } = build();

    await expect(connector.ensureRegistered()).resolves.toBeNull();
    expect(instances.state.row).toBeNull();
    expect(redis.store.size).toBe(0);
  });

  it('retries with backoff after a 500 and a timeout until registration succeeds', async () => {
    vi.useFakeTimers();
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const fetchMock = stubHydraConnect({
      [REGISTER]: [{ status: 500 }, timeout, { status: 201, body: { instanceId: INSTANCE_ID, apiKey: API_KEY } }],
    });
    const { connector, instances } = build();

    connector.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(instances.state.row).toMatchObject({ instanceId: INSTANCE_ID });
  });

  it('stops retrying registration on shutdown', async () => {
    vi.useFakeTimers();
    const fetchMock = stubHydraConnect({ [REGISTER]: [{ status: 500 }, { status: 500 }] });
    const { connector } = build();

    connector.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    connector.onApplicationShutdown();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  describe('heartbeat', () => {
    it('sends the version, the enabled plugins and the sim flag', async () => {
      vi.stubEnv('LOCAL_SIMULATION_ENABLED', '');
      const { connector } = await buildRegistered();
      const fetchMock = stubHydraConnect({ [HEARTBEAT]: [heartbeatOk()] });

      await connector.heartbeat();

      const [url, init] = fetchMock.mock.calls[0] ?? [];
      expect(url).toBe(`${BASE_URL}/api/v1/instances/heartbeat`);
      expect(new Headers(init?.headers).get('x-api-key')).toBe(API_KEY);
      expect(HeartbeatBodySchema.parse(JSON.parse(String(init?.body)))).toEqual({
        hydraosVersion: expect.any(String),
        sim: false,
        plugins: [
          { name: 'hydra-connect', version: '0.1.0', enabled: true },
          { name: 'webvm-terminal', version: 'unknown', enabled: true },
        ],
      });
    });

    it('marks a hub running with LOCAL_SIMULATION_ENABLED=true as sim', async () => {
      vi.stubEnv('LOCAL_SIMULATION_ENABLED', 'true');
      const { connector } = await buildRegistered();
      const fetchMock = stubHydraConnect({ [HEARTBEAT]: [heartbeatOk()] });

      await connector.heartbeat();

      const [, init] = fetchMock.mock.calls[0] ?? [];
      expect(HeartbeatBodySchema.parse(JSON.parse(String(init?.body))).sim).toBe(true);
    });

    it('stores the heartbeat time', async () => {
      const { connector, instances } = await buildRegistered();
      stubHydraConnect({ [HEARTBEAT]: [heartbeatOk()] });

      await connector.heartbeat();

      expect(instances.state.row?.lastHeartbeatAt).toBeInstanceOf(Date);
    });

    it('leaves the heartbeat time unset when Hydra Connect refuses the heartbeat', async () => {
      const { connector, instances } = await buildRegistered();
      stubHydraConnect({ [HEARTBEAT]: [{ status: 503, body: {} }] });

      await connector.heartbeat();

      expect(instances.state.row?.lastHeartbeatAt).toBeNull();
    });

    it('survives a Hydra Connect timeout', async () => {
      const { connector } = await buildRegistered();
      stubHydraConnect({ [HEARTBEAT]: [new DOMException('timed out', 'TimeoutError')] });

      await expect(connector.heartbeat()).resolves.toBeUndefined();
    });

    it('registers instead when there is no registration yet', async () => {
      const fetchMock = stubHydraConnect(registered());
      const { connector, instances } = build();

      await connector.heartbeat();
      await vi.waitFor(() => expect(instances.state.row).not.toBeNull());

      expect(requestsTo(fetchMock, HEARTBEAT)).toHaveLength(0);
    });

    it('drops a rejected key and registers again', async () => {
      const { connector, instances } = await buildRegistered();
      const fetchMock = stubHydraConnect({
        [HEARTBEAT]: [{ status: 401, body: { statusCode: 401, message: 'Unauthorized' } }],
        [REGISTER]: [{ status: 201, body: { instanceId: INSTANCE_ID, apiKey: 'hck_replacement' } }],
      });

      await connector.heartbeat();
      await vi.waitFor(() => expect(instances.state.row?.apiKey).toBe('hck_replacement'));

      expect(requestsTo(fetchMock, REGISTER)).toHaveLength(1);
    });

    it('never logs the instance key', async () => {
      const { connector } = await buildRegistered();
      stubHydraConnect({
        [HEARTBEAT]: [heartbeatOk(), { status: 401 }],
        [REGISTER]: [{ status: 500 }],
      });

      await connector.heartbeat();
      await connector.heartbeat();
      await vi.waitFor(() => expect(logged).toContainEqual(expect.stringMatching(/register returned/)));

      const all = logged.join('\n');
      expect(all).toContain(INSTANCE_ID);
      expect(all).not.toContain(API_KEY);
    });
  });
});
