import { envDefault, envParsed } from '@hydrahost/plugin-sdk';
import { isSandbox } from '@repo/utils';
import { z } from 'zod';

export * from './api-schemas';

export const HYDRA_CONNECT_PROD_URL = 'https://connect.hydrahost.com';

function parseEnabled(raw: string): boolean | undefined {
  const value = raw.trim().toLowerCase();
  if (value === 'false') return false;
  if (value === 'true') return true;
  return undefined;
}

function isHttpUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const { protocol } = new URL(value);
  return protocol === 'https:' || protocol === 'http:';
}

function normalizeUrl(value: string): string {
  const url = new URL(value);
  return url.origin + url.pathname.replace(/\/+$/, '');
}

// enable: true, so a parse failure here fails boot with the plugin named
export const HydraConnectConfigSchema = z
  .object({
    url: z
      .string()
      .trim()
      .refine(isHttpUrl, 'url must be an http(s) URL')
      .transform(normalizeUrl)
      .default(envDefault('HYDRA_CONNECT_URL', HYDRA_CONNECT_PROD_URL))
      .describe(`Base URL of the Hydra Connect server. Defaults to ${HYDRA_CONNECT_PROD_URL}.`),
    enabled: z
      .boolean()
      .transform((enabled) => enabled && !isSandbox(process.env))
      .default(envParsed('HYDRA_CONNECT_ENABLED', parseEnabled, true))
      .describe(
        'Anonymous usage reporting, on by default. HYDRA_CONNECT_ENABLED=false turns it off: no registration, heartbeat or events. HYDRAOS_SANDBOX=true always turns it off, whatever this setting says.',
      ),
  })
  .describe('hydra-connect plugin settings.');

export type HydraConnectConfig = z.infer<typeof HydraConnectConfigSchema>;
