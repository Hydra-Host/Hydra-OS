// Proves the doctor fetcher maps each hub answer to the status body or to the exit text that the doctor prints.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCliClient } from '../../client.js';
import { getPluginStatus, PLUGIN_STATUS_MIN_HUB_VERSION } from '../status.js';

const HUB = 'https://hub.example.com';

const STATUS = {
  sdkVersion: '1.0.0',
  configLayers: [{ kind: 'operator-file', spec: '/etc/hydraos/hydraos.config.json' }],
  plugins: [],
};

function hubAnswers(status: number, body: unknown): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })),
  );
}

function client() {
  return createCliClient(HUB, { apiKey: 'key' });
}

describe('getPluginStatus', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the status body from a hub that answers 200', async () => {
    hubAnswers(200, STATUS);

    await expect(getPluginStatus(client(), HUB)).resolves.toEqual(STATUS);
  });

  it('names the operator organization and staff when the hub answers 403', async () => {
    hubAnswers(403, { statusCode: 403, message: 'This action is restricted to the instance operator and staff' });

    await expect(getPluginStatus(client(), HUB)).rejects.toThrow(
      'This hub shows plugin status only to the instance operator and staff. Log in with an account whose active organization is the operator organization, or with a staff account: hydraos login',
    );
  });

  it('asks for a hub upgrade when the hub answers 404', async () => {
    hubAnswers(404, { statusCode: 404, message: 'Cannot GET /api/v1/plugins/status' });

    await expect(getPluginStatus(client(), HUB)).rejects.toThrow(
      `This hub has no plugin status route. Upgrade the hub to ${PLUGIN_STATUS_MIN_HUB_VERSION} or later.`,
    );
  });

  it('points at the boot log when the hub does not answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );

    await expect(getPluginStatus(client(), HUB)).rejects.toThrow(
      `The hub at ${HUB} did not answer. Read its boot log. A contract binding problem stops the boot and prints the fix.`,
    );
  });

  it('names any other status code', async () => {
    hubAnswers(500, { statusCode: 500, message: 'Internal server error' });

    await expect(getPluginStatus(client(), HUB)).rejects.toThrow('Failed to get plugin status (500)');
  });
});
