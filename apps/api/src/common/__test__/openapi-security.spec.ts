import pluginsConfig from '@hydrahost/plugins-config';
import { API_PREFIX } from '@repo/api-client';
import { describe, expect, it } from 'vitest';
import { warmPublicOpenApi } from '../../../test/setup/warm-public-openapi';
import { generateApiDocument } from '../openapi';
import { publicContractOperationKeys } from '../public-openapi-routes';

warmPublicOpenApi();

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

const pluginEnabled = (id: string) => pluginsConfig.some((entry) => entry.enabled && entry.plugin.id === id);

const PUBLIC_OPERATION_IDS = [
  'getHello',
  'getInventory',
  'getCategoryPrices',
  'getCategoryAvailability',
  'getEnabledPlugins',
  ...(pluginEnabled('bid-ask')
    ? ['getOffers', 'getFilterOptions', 'getOfferById', 'getPublicProperties', 'submitAnonymousDemand']
    : []),
];

describe('generateApiDocument security', () => {
  it('leaves public operations without an api key requirement', async () => {
    const doc = await generateApiDocument(null, ['public']);
    const publicKeys = await publicContractOperationKeys();

    expect(doc.info.description).not.toMatch(/all api requests must be authenticated/i);
    expect(doc.info.description).toContain('except operations that declare no security requirement');

    const cleared: string[] = [];
    const authenticated: string[] = [];
    for (const [path, item] of Object.entries(doc.paths ?? {})) {
      if (!item) continue;
      for (const method of METHODS) {
        const op = item[method];
        const operationId: unknown = op?.operationId;
        if (typeof operationId !== 'string') continue;
        const key = `${method.toUpperCase()} ${path}`;
        if (publicKeys.has(key)) {
          expect(op?.security, operationId).toEqual([]);
          cleared.push(operationId);
        } else {
          const effective = op?.security ?? doc.security ?? [];
          expect(
            effective.some((requirement) => 'ApiKey' in requirement),
            operationId,
          ).toBe(true);
          authenticated.push(operationId);
        }
      }
    }

    expect(cleared.sort()).toEqual([...PUBLIC_OPERATION_IDS].sort());
    expect(authenticated).toEqual(expect.arrayContaining(['getMe', 'getRegions', 'getInventoryById']));
    expect(cleared).not.toContain('getRegions');
    expect(doc.paths?.[`${API_PREFIX}/me`]?.get?.security).toBeUndefined();
    expect(doc.security).toEqual([{ ApiKey: [] }]);
  });
});
