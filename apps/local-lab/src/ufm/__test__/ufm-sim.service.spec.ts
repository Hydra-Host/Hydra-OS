// UfmSimService against a local stand-in for the ufm-sim control surface: over http for the read and write paths,
// and over https with an openssl-generated certificate for the CA pin.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { SIM_UFM_ROUTES, simUfmAuthorization, UFM_PLUGIN_ABSENT } from '../../contract';
import {
  ufmPluginPresent,
  ufmSimEnabled,
  UfmSimService,
  ufmSimSettingsFromEnv,
  type UfmSimSettings,
} from '../ufm-sim.service';

const USERNAME = 'sim-ufm-admin';
const PASSWORD = 'sim-ufm-password-nonsecret';
const STATE = {
  version: '6.25.1-7',
  createConflict: 'conflict',
  partitions: [{ pkey: '0x1000', members: [{ guid: '525400bc00010000', membership: 'full', index0: true }] }],
  faults: [],
  requests: [],
};

interface Seen {
  method: string;
  path: string;
  authorization: string | undefined;
  body: string;
}

function standIn(seen: Seen[], answer: (seen: Seen) => { status: number; body: unknown }) {
  return (incoming: IncomingMessage, outgoing: ServerResponse): void => {
    const chunks: Buffer[] = [];
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.on('end', () => {
      const request = {
        method: incoming.method ?? '',
        path: incoming.url ?? '',
        authorization: incoming.headers.authorization,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      seen.push(request);
      const reply = answer(request);
      outgoing.writeHead(reply.status, { 'content-type': 'application/json' });
      outgoing.end(JSON.stringify(reply.body));
    });
  };
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

function settings(url: string, over: Partial<UfmSimSettings> = {}): UfmSimSettings {
  return { available: true, enabled: true, url, caFile: null, username: USERNAME, password: PASSWORD, ...over };
}

// The seed's pytest reads this same table, so the two parsers cannot drift apart (hydrabot, !1446).
const ENABLED_TABLE: Array<{ raw: string | null; enabled: boolean | null }> = JSON.parse(
  readFileSync(join(__dirname, '../../../../local-sim/tests/fixtures/ufm-sim-enabled-table.json'), 'utf8'),
);

describe('ufmSimEnabled', () => {
  it('reads a table with both outcomes and a refusal in it', () => {
    expect(new Set(ENABLED_TABLE.map((row) => row.enabled))).toEqual(new Set([true, false, null]));
  });

  it.each(ENABLED_TABLE.filter((row) => row.enabled !== null))('reads $raw as $enabled', ({ raw, enabled }) => {
    expect(ufmSimEnabled(raw ?? undefined)).toBe(enabled);
  });

  it.each(ENABLED_TABLE.filter((row) => row.enabled === null))('refuses $raw', ({ raw }) => {
    expect(() => ufmSimEnabled(raw ?? undefined)).toThrow(/UFM_SIM_ENABLED must be true or false/);
  });
});

describe('ufmSimSettingsFromEnv', () => {
  it('is off unless UFM_SIM_ENABLED is true, and falls back to the slot port URL', () => {
    expect(ufmSimSettingsFromEnv({}).enabled).toBe(false);
    expect(ufmSimSettingsFromEnv({ UFM_SIM_ENABLED: 'true' }).url).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/);
    expect(
      ufmSimSettingsFromEnv({
        UFM_SIM_ENABLED: 'True',
        UFM_SIM_URL: 'https://127.0.0.1:9443',
        UFM_SIM_CA_FILE: '/x.crt',
      }),
    ).toMatchObject({ enabled: true, url: 'https://127.0.0.1:9443', caFile: '/x.crt' });
  });
});

describe('ufmPluginPresent', () => {
  it('finds the stub UFM the module serves, and nothing in a tree without the plugin', () => {
    const withPlugin = mkdtempSync(join(tmpdir(), 'ufm-plugin-'));
    mkdirSync(join(withPlugin, 'packages/plugins/ufm/test/stub-ufm'), { recursive: true });
    writeFileSync(join(withPlugin, 'packages/plugins/ufm/test/stub-ufm/serve.ts'), '');
    expect(ufmPluginPresent(withPlugin)).toBe(true);
    expect(ufmPluginPresent(mkdtempSync(join(tmpdir(), 'no-ufm-plugin-')))).toBe(false);
    rmSync(withPlugin, { recursive: true, force: true });
  });
});

describe('UfmSimService over http', () => {
  const seen: Seen[] = [];
  let reply: { status: number; body: unknown } = { status: 200, body: STATE };
  const server = createHttpServer(standIn(seen, () => reply));
  let url: string;

  beforeAll(async () => {
    url = `http://127.0.0.1:${await listen(server)}`;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  afterEach(() => {
    seen.length = 0;
    reply = { status: 200, body: STATE };
  });

  it('reports a disabled sim without dialing it, and refuses writes with 409', async () => {
    const service = new UfmSimService(settings(url, { enabled: false }));
    expect(await service.view()).toEqual({ available: true, enabled: false, url: null, state: null, readError: null });
    expect((await service.addFault({ scope: 'writes', status: 503 })).status).toBe(409);
    expect(seen).toEqual([]);
  });

  it('names the missing ufm plugin in a tree without it', async () => {
    const service = new UfmSimService(settings(url, { available: false, enabled: false }));
    expect((await service.view()).available).toBe(false);
    expect(await service.clearFaults()).toEqual({ status: 409, body: { error: UFM_PLUGIN_ABSENT } });
  });

  it('reads the sim state with the sim credential', async () => {
    const view = await new UfmSimService(settings(url)).view();
    expect(view).toEqual({ available: true, enabled: true, url, state: STATE, readError: null });
    expect(seen[0]).toMatchObject({
      ...SIM_UFM_ROUTES.state,
      authorization: simUfmAuthorization(USERNAME, PASSWORD),
    });
  });

  it('turns a refused or malformed read into readError rather than an exception', async () => {
    reply = { status: 401, body: { error: 'Unauthorized' } };
    expect(await new UfmSimService(settings(url)).view()).toMatchObject({ state: null, readError: 'Unauthorized' });
    reply = { status: 200, body: { version: 1 } };
    expect((await new UfmSimService(settings(url)).view()).readError).not.toBeNull();
  });

  it('reports an unreachable sim as readError on read and 502 on write', async () => {
    const service = new UfmSimService(settings('http://127.0.0.1:1'));
    expect((await service.view()).readError).not.toBeNull();
    expect((await service.clearFaults()).status).toBe(502);
  });

  it('relays a fault and returns the one the sim recorded', async () => {
    reply = { status: 200, body: { id: 3, scope: 'writes', status: 503, latencyMs: null, remaining: 2 } };
    const outcome = await new UfmSimService(settings(url)).addFault({ scope: 'writes', status: 503, times: 2 });
    expect(outcome).toEqual({
      status: 200,
      body: { id: 3, scope: 'writes', status: 503, latencyMs: null, remaining: 2 },
    });
    expect(seen[0]).toMatchObject(SIM_UFM_ROUTES.addFault);
    expect(JSON.parse(seen[0]?.body ?? '')).toEqual({ scope: 'writes', status: 503, times: 2 });
  });

  it("passes the sim's 400 through and clears faults with a DELETE", async () => {
    reply = { status: 400, body: { error: 'mode must be conflict or upsert' } };
    const service = new UfmSimService(settings(url));
    expect(await service.setCreateConflict('upsert')).toEqual({
      status: 400,
      body: { error: 'mode must be conflict or upsert' },
    });
    expect(seen[0]).toMatchObject(SIM_UFM_ROUTES.setCreateConflict);

    reply = { status: 200, body: { faults: [] } };
    expect(await service.clearFaults()).toEqual({ status: 200, body: { faults: [] } });
    expect(seen[1]).toMatchObject(SIM_UFM_ROUTES.clearFaults);
  });

  it("parses the sim's clear reply instead of assuming it", async () => {
    reply = { status: 200, body: { cleared: true } };
    await expect(new UfmSimService(settings(url)).clearFaults()).rejects.toThrow(/faults/);
  });
});

describe('UfmSimService over https', () => {
  let dir: string;
  let server: Server;
  let url: string;
  let caFile: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lab-ufm-'));
    caFile = join(dir, 'ufm-sim.crt');
    const keyFile = join(dir, 'ufm-sim.key');
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=ufm-sim.local'].concat([
        '-addext',
        'subjectAltName=IP:127.0.0.1',
        '-keyout',
        keyFile,
        '-out',
        caFile,
      ]),
      { stdio: 'ignore' },
    );
    server = createHttpsServer(
      { cert: readFileSync(caFile, 'utf8'), key: readFileSync(keyFile, 'utf8') },
      standIn([], () => ({ status: 200, body: STATE })),
    );
    url = `https://127.0.0.1:${await listen(server)}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('trusts the sim certificate named by UFM_SIM_CA_FILE', async () => {
    expect((await new UfmSimService(settings(url, { caFile })).view()).state).toEqual(STATE);
  });

  it('reads the certificate again only when its mtime changes', async () => {
    const pinned = join(dir, 'pinned.crt');
    copyFileSync(caFile, pinned);
    utimesSync(pinned, 1_000, 1_000);
    const service = new UfmSimService(settings(url, { caFile: pinned }));
    expect((await service.view()).state).toEqual(STATE);

    writeFileSync(pinned, 'not a certificate');
    utimesSync(pinned, 1_000, 1_000);
    expect((await service.view()).state).toEqual(STATE);

    utimesSync(pinned, 2_000, 2_000);
    expect((await service.view()).readError).not.toBeNull();
  });

  it('refuses the sim certificate without it', async () => {
    const view = await new UfmSimService(settings(url)).view();
    expect(view.state).toBeNull();
    expect(view.readError).toMatch(/certificate/i);
  });
});
