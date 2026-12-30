import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';
import { MonitoringTierTracker } from '@repo/monitoring-common';
import { MockAgent } from 'undici';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { BmcCredentials, ZctrlProxyClient } from '../../zctrl/zctrl-proxy.client';
import { defaultVendorHints } from '../common/device-vendor-hints';
import { buildScrapePlan, extractPoints } from '../common/scrape-plan.service';
import { BmcCredentialCache, DirectRedfishProbeClient, buildBmcDispatcher } from '../direct-redfish';

const ORIGINAL: BmcCredentials = { bmcIp: '10.0.0.5', username: 'admin', password: 'old' };
const ROTATED: BmcCredentials = { bmcIp: '10.0.0.5', username: 'admin', password: 'new' };

const ALL_TARGETS = { has: () => true, secretsRevOf: () => undefined };

function basic(creds: BmcCredentials): string {
  return `Basic ${Buffer.from(`${creds.username}:${creds.password}`).toString('base64')}`;
}

function opts(signal?: AbortSignal) {
  return { username: '', password: '', jobId: 'dev-1', signal };
}

describe('DirectRedfishProbeClient', () => {
  let agent: MockAgent;
  let zctrl: { bmcCredentials: Mock<ZctrlProxyClient['bmcCredentials']> };
  let tiers: MonitoringTierTracker;
  let probe: DirectRedfishProbeClient;

  beforeEach(() => {
    agent = new MockAgent();
    agent.disableNetConnect();
    zctrl = {
      bmcCredentials: vi.fn<ZctrlProxyClient['bmcCredentials']>(async (_id, refresh) => (refresh ? ROTATED : ORIGINAL)),
    };
    tiers = new MonitoringTierTracker();
    probe = new DirectRedfishProbeClient(new BmcCredentialCache(zctrl, ALL_TARGETS), tiers, agent);
  });

  it('reads the BMC directly with the zone controller-supplied creds', async () => {
    agent
      .get('https://10.0.0.5')
      .intercept({ path: '/redfish/v1/Chassis/1', headers: { authorization: basic(ORIGINAL) } })
      .reply(200, { Id: '1' });

    expect(await probe.get('', '/redfish/v1/Chassis/1', opts())).toEqual({ Id: '1' });
    expect(zctrl.bmcCredentials).toHaveBeenCalledWith('dev-1', false);
    expect(probe.authRejected).toBe(false);
  });

  it('follows a redirect that stays on the BMC and keeps the creds on it', async () => {
    const pool = agent.get('https://10.0.0.5');
    pool
      .intercept({ path: '/redfish/v1/Chassis/1' })
      .reply(308, '', { headers: { location: '/redfish/v1/Chassis/1/' } });
    pool
      .intercept({ path: '/redfish/v1/Chassis/1/', headers: { authorization: basic(ORIGINAL) } })
      .reply(200, { Id: '1' });

    expect(await probe.get('', '/redfish/v1/Chassis/1', opts())).toEqual({ Id: '1' });
  });

  it.each(['https://192.0.2.10/data', 'http://10.0.0.5/data', 'https://10.0.0.5:8443/data', '//192.0.2.10/data'])(
    'does not follow a redirect that leaves the BMC for %s',
    async (location) => {
      agent.get('https://10.0.0.5').intercept({ path: '/redfish/v1/' }).reply(302, '', { headers: { location } });
      const elsewhere = agent.get(new URL(location, 'https://10.0.0.5').origin);
      elsewhere.intercept({ path: '/data' }).reply(200, { Id: 'elsewhere' });
      const debug = vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);

      expect(await probe.get('', '/redfish/v1/', opts())).toBeNull();
      expect(agent.pendingInterceptors()).toHaveLength(1);
      expect(debug.mock.calls.map(([message]) => message)).toEqual([
        `[DirectRedfishProbeClient] redfish /redfish/v1/ on 10.0.0.5: redirect to ${new URL(location, 'https://10.0.0.5').origin} not followed`,
      ]);
      debug.mockRestore();
    },
  );

  it('stops following a BMC that redirects to itself without end', async () => {
    agent
      .get('https://10.0.0.5')
      .intercept({ path: '/redfish/v1/' })
      .reply(302, '', { headers: { location: '/redfish/v1/' } })
      .persist();
    const debug = vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);

    expect(await probe.get('', '/redfish/v1/', opts())).toBeNull();
    expect(debug.mock.calls.map(([message]) => message)).toEqual([
      '[DirectRedfishProbeClient] redfish /redfish/v1/ on 10.0.0.5: gave up after 5 redirects',
    ]);
    debug.mockRestore();
  });

  it.each([
    ['0/data', 'https://10.0.0.50'],
    ['.example.com/data', 'https://10.0.0.5.example.com'],
    [':8443/data', 'https://10.0.0.5:8443'],
  ])('sends nothing for the member path %s, which would change the host', async (path, origin) => {
    agent.get(origin).intercept({ path: '/data' }).reply(200, { Id: 'elsewhere' });

    expect(await probe.get('', path, opts())).toBeNull();
    expect(agent.pendingInterceptors()).toHaveLength(1);
    expect(tiers.tierOf('dev-1', Date.now(), 300_000)).toBe('full');
  });

  it('uses the simulator port only for BMCs inside the configured network', async () => {
    const hardware = { ...ORIGINAL, bmcIp: '10.0.1.5' };
    zctrl.bmcCredentials.mockImplementation(async (id) => (id === 'dev-1' ? ORIGINAL : hardware));
    probe = new DirectRedfishProbeClient(new BmcCredentialCache(zctrl, ALL_TARGETS), tiers, agent, {
      enabled: true,
      cidr: '10.0.0.0/24',
      port: 18443,
    });
    const path = '/redfish/v1/';
    agent
      .get('http://10.0.0.5:18443')
      .intercept({ path, headers: { authorization: basic(ORIGINAL) } })
      .reply(200, {
        Id: 'sim',
      });
    agent
      .get('https://10.0.1.5')
      .intercept({ path, headers: { authorization: basic(hardware) } })
      .reply(200, {
        Id: 'hardware',
      });

    expect(await probe.get('', path, opts())).toEqual({ Id: 'sim' });
    expect(await probe.get('', path, { ...opts(), jobId: 'dev-2' })).toEqual({ Id: 'hardware' });
    agent.assertNoPendingInterceptors();
  });

  it('converts the simulator thermal response into separate socket readings and a chassis inlet reading', async () => {
    probe = new DirectRedfishProbeClient(new BmcCredentialCache(zctrl, ALL_TARGETS), tiers, agent, {
      enabled: true,
      cidr: '10.0.0.0/24',
      port: 8443,
    });
    const path = '/redfish/v1/Chassis/1/Thermal';
    agent
      .get('http://10.0.0.5:8443')
      .intercept({ path })
      .reply(200, {
        Temperatures: [
          { Name: 'CPU Temp', MemberId: '0', PhysicalContext: 'CPU', ReadingCelsius: 41 },
          { Name: 'CPU Temp', MemberId: '1', PhysicalContext: 'CPU', ReadingCelsius: 42 },
          { Name: 'Chassis Intake Temp', MemberId: '2', PhysicalContext: 'Intake', ReadingCelsius: 25 },
        ],
      });

    const thermal = buildScrapePlan(defaultVendorHints()).find((p) => p.url === path);
    if (!thermal) throw new Error('Missing simulator thermal probe');
    expect(thermal.simThermal).toBe(true);
    const body = await probe.get('', path, { ...opts(), simThermal: thermal.simThermal === true });
    if (!body) throw new Error('Missing simulator thermal response');

    expect(extractPoints(body, thermal)).toMatchObject({
      cpu_temperature_celsius: [
        { cpu: '0', value: 41 },
        { cpu: '1', value: 42 },
      ],
      bmc_inlet_temperature_celsius: [{ sensor: 'Chassis Inlet Temp', value: 25 }],
    });
  });

  it('leaves a response alone unless its probe is tagged for the simulator thermal rewrite', async () => {
    probe = new DirectRedfishProbeClient(new BmcCredentialCache(zctrl, ALL_TARGETS), tiers, agent, {
      enabled: true,
      cidr: '10.0.0.0/24',
      port: 8443,
    });
    const path = '/redfish/v1/Chassis/1/Thermal';
    const raw = { Temperatures: [{ Name: 'CPU Temp', MemberId: '0', PhysicalContext: 'CPU', ReadingCelsius: 41 }] };
    agent.get('http://10.0.0.5:8443').intercept({ path }).reply(200, raw);

    expect(await probe.get('', path, opts())).toEqual(raw);
  });

  it('refreshes the creds and retries once when the BMC rejects them', async () => {
    const pool = agent.get('https://10.0.0.5');
    pool.intercept({ path: '/redfish/v1/', headers: { authorization: basic(ORIGINAL) } }).reply(401, {});
    pool.intercept({ path: '/redfish/v1/', headers: { authorization: basic(ROTATED) } }).reply(200, { Id: 'root' });

    expect(await probe.get('', '/redfish/v1/', opts())).toEqual({ Id: 'root' });
    expect(zctrl.bmcCredentials).toHaveBeenLastCalledWith('dev-1', true);
    expect(probe.authRejected).toBe(false);
  });

  it('stops asking the BMC once the refreshed creds are rejected, so a wrong password costs two logins per scrape', async () => {
    agent.get('https://10.0.0.5').intercept({ path: '/redfish/v1/' }).reply(401, {}).times(2);

    for (let i = 0; i < 5; i++) expect(await probe.get('', '/redfish/v1/', opts())).toBeNull();

    expect(probe.authRejected).toBe(true);
    agent.assertNoPendingInterceptors();
    expect(zctrl.bmcCredentials.mock.calls.filter(([, refresh]) => refresh)).toHaveLength(1);
  });

  it('shares one zone controller refresh between the probes in flight when the BMC first rejects them', async () => {
    agent.get('https://10.0.0.5').intercept({ path: '/redfish/v1/' }).reply(401, {}).times(6);

    await Promise.all([0, 1, 2].map(() => probe.get('', '/redfish/v1/', opts())));

    expect(zctrl.bmcCredentials.mock.calls.filter(([, refresh]) => refresh)).toHaveLength(1);
  });

  it('keeps reading other devices on a shared client after one device rejects its creds', async () => {
    zctrl.bmcCredentials.mockImplementation(async (id) => ({
      ...ORIGINAL,
      bmcIp: id === 'dev-1' ? '10.0.0.5' : '10.0.0.6',
    }));
    agent.get('https://10.0.0.5').intercept({ path: '/redfish/v1/' }).reply(401, {}).times(2);
    agent.get('https://10.0.0.6').intercept({ path: '/redfish/v1/' }).reply(200, { Id: 'root' });

    expect(await probe.get('', '/redfish/v1/', opts())).toBeNull();
    expect(await probe.get('', '/redfish/v1/', { ...opts(), jobId: 'dev-2' })).toEqual({ Id: 'root' });

    agent.get('https://10.0.0.5').intercept({ path: '/redfish/v1/' }).reply(200, { Id: 'root' });
    probe.resetAuth('dev-1');
    expect(await probe.get('', '/redfish/v1/', opts())).toEqual({ Id: 'root' });
  });

  it('demotes the device to unauthorized after three rejected scrapes', async () => {
    agent.get('https://10.0.0.5').intercept({ path: '/redfish/v1/' }).reply(401, {}).times(6);

    for (let i = 0; i < 3; i++) {
      probe.resetAuth();
      expect(await probe.get('', '/redfish/v1/', opts())).toBeNull();
    }

    expect(tiers.tierOf('dev-1', Date.now(), 300_000)).toBe('unauthorized');
  });

  it('skips the BMC entirely when the zone controller has no creds', async () => {
    zctrl.bmcCredentials.mockResolvedValue(null);

    for (let i = 0; i < 3; i++) expect(await probe.get('', '/redfish/v1/', opts())).toBeNull();
    expect(tiers.tierOf('dev-1', Date.now(), 300_000)).toBe('full');
  });

  it('suspends a device whose BMC stops answering', async () => {
    agent.get('https://10.0.0.5').intercept({ path: '/redfish/v1/' }).replyWithError(new Error('ECONNRESET')).times(3);

    for (let i = 0; i < 3; i++) expect(await probe.get('', '/redfish/v1/', opts())).toBeNull();

    expect(tiers.tierOf('dev-1', Date.now(), 300_000)).toBe('suspended');
  });

  it('does not count a scrape deadline against a BMC that answered another probe of the same scrape', async () => {
    agent.get('https://10.0.0.5').intercept({ path: '/redfish/v1/' }).reply(200, { Id: 'root' }).times(3);
    const aborted = AbortSignal.abort();

    for (let scrape = 0; scrape < 3; scrape++) {
      probe.resetAuth();
      await probe.get('', '/redfish/v1/', opts());
      for (let i = 0; i < 5; i++) expect(await probe.get('', '/redfish/v1/Slow', opts(aborted))).toBeNull();
    }

    expect(tiers.tierOf('dev-1', Date.now(), 300_000)).toBe('full');
  });

  it('suspends a hung BMC after three scrapes in which it answered nothing before the deadline', async () => {
    const aborted = AbortSignal.abort();

    for (let scrape = 0; scrape < 2; scrape++) {
      probe.resetAuth();
      for (let i = 0; i < 5; i++) expect(await probe.get('', '/redfish/v1/', opts(aborted))).toBeNull();
    }
    expect(tiers.tierOf('dev-1', Date.now(), 300_000)).toBe('degraded');

    probe.resetAuth();
    await probe.get('', '/redfish/v1/', opts(aborted));
    expect(tiers.tierOf('dev-1', Date.now(), 300_000)).toBe('suspended');
  });

  it('stops sending probes to a BMC that left three of them unanswered, so a hung BMC does not hold the scrape', async () => {
    const aborted = AbortSignal.abort();
    for (let i = 0; i < 3; i++) await probe.get('', '/redfish/v1/', opts(aborted));
    agent.get('https://10.0.0.5').intercept({ path: '/redfish/v1/' }).reply(200, { Id: 'root' });

    expect(await probe.get('', '/redfish/v1/', opts())).toBeNull();
    expect(agent.pendingInterceptors()).toHaveLength(1);
  });

  it('returns null for a non-2xx body', async () => {
    agent.get('https://10.0.0.5').intercept({ path: '/redfish/v1/Chassis/9' }).reply(404, { error: 'missing' });

    expect(await probe.get('', '/redfish/v1/Chassis/9', opts())).toBeNull();
    expect(probe.authRejected).toBe(false);
  });
});

describe('BmcCredentialCache', () => {
  it('shares one zone controller lookup across a scrape and holds the credentials, since they rarely change', async () => {
    let now = 0;
    const zctrl = { bmcCredentials: vi.fn<ZctrlProxyClient['bmcCredentials']>(async () => ORIGINAL) };
    const cache = new BmcCredentialCache(zctrl, ALL_TARGETS, () => now);

    await Promise.all([cache.get('dev-1'), cache.get('dev-1'), cache.get('dev-1')]);
    now += 24 * 60 * 60 * 1000;
    await cache.get('dev-1');

    expect(zctrl.bmcCredentials).toHaveBeenCalledTimes(1);
  });

  it('loads again when the zone controller reports a change to the device', async () => {
    let rev: number | undefined = undefined;
    const zctrl = { bmcCredentials: vi.fn<ZctrlProxyClient['bmcCredentials']>(async () => ORIGINAL) };
    const cache = new BmcCredentialCache(zctrl, { has: () => true, secretsRevOf: () => rev });
    await cache.get('dev-1');

    rev = 1;
    await cache.get('dev-1');
    await cache.get('dev-1');

    expect(zctrl.bmcCredentials).toHaveBeenCalledTimes(2);
  });

  it("drops a departed device's secret instead of holding it until restart", async () => {
    let now = 0;
    const known = new Set(['departed', 'dev-1']);
    const cache = new BmcCredentialCache(
      { bmcCredentials: async () => ORIGINAL },
      { has: (id) => known.has(id), secretsRevOf: () => undefined },
      () => now,
    );
    await cache.get('departed');

    known.delete('departed');
    now += 60_000;
    await cache.get('dev-1');

    expect([...cache['entries'].keys()]).toEqual(['dev-1']);
  });

  it('asks again on the next call when the zone controller had nothing', async () => {
    const zctrl = {
      bmcCredentials: vi
        .fn<ZctrlProxyClient['bmcCredentials']>()
        .mockResolvedValueOnce(null)
        .mockResolvedValue(ORIGINAL),
    };
    const cache = new BmcCredentialCache(zctrl, ALL_TARGETS);

    expect(await cache.get('dev-1')).toBeNull();
    expect(await cache.get('dev-1')).toEqual(ORIGINAL);
  });
});

// a real tls handshake, not a MockAgent: the opt-in only matters if it actually refuses a self-signed bmc
describe('DirectRedfishProbeClient tls verification', () => {
  const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', name));
  let server: Server;
  let address: string;

  beforeAll(async () => {
    server = createServer(
      { cert: fixture('bmc-self-signed.crt'), key: fixture('bmc-self-signed-key.txt') },
      (_req, res) => {
        res.setHeader('content-type', 'application/json');
        res.end('{"Id":"1"}');
      },
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const bound = server.address();
    address = `127.0.0.1:${typeof bound === 'object' && bound !== null ? bound.port : 0}`;
  });

  afterAll(() => {
    server.close();
  });

  const clientFor = (tlsVerify: boolean) =>
    new DirectRedfishProbeClient(
      new BmcCredentialCache(
        { bmcCredentials: async () => ({ bmcIp: address, username: 'u', password: 'p' }) },
        ALL_TARGETS,
      ),
      new MonitoringTierTracker(),
      buildBmcDispatcher(tlsVerify),
    );

  it('reads a self-signed bmc with verification off, the fleet default', async () => {
    expect(await clientFor(false).get('', '/redfish/v1/', opts())).toEqual({ Id: '1' });
  });

  it('refuses a self-signed bmc with REDFISH_TLS_VERIFY on and says why at warning level', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    expect(await clientFor(true).get('', '/redfish/v1/', opts())).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('certificate verification failed'));
    warn.mockRestore();
  });
});
