import { z } from 'zod';

// Postgres int4 ceiling: larger values overflow an Int column and surface as a 500.
export const INT4_MAX = 2147483647;

export const OS_SLUG_DESCRIPTION_PREFIX = 'Identifier slug for a base OS layer';

// The OpenAPI generator finds OS slug fields by this pattern, since routes override the description.
export const OPERATING_SYSTEM_SLUG_PATTERN = /^[a-z0-9.-]+$/;

export const OperatingSystemSlugSchema = z
  .string()
  .min(1)
  .regex(OPERATING_SYSTEM_SLUG_PATTERN, 'OS slug must contain only lowercase letters, numbers, dots, and hyphens')
  .describe(`${OS_SLUG_DESCRIPTION_PREFIX} (kind=BASE). Must exist in the Layer catalog.`);

export type OperatingSystemSlug = z.infer<typeof OperatingSystemSlugSchema>;

export { IPXE_CUSTOM_SLUGS, isIpxeCustomOs, type IpxeCustomSlug } from '@repo/utils';

export const BooleanQueryParamSchema = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .transform((value) => value === true || value === 'true' || value === '1')
  .describe('Boolean filter. Accepts true/false or the strings "true"/"false"/"1"/"0".');

const HTTP_URL_PROTOCOLS = ['http:', 'https:'];
export function isHttpUrl(value: string): boolean {
  try {
    return HTTP_URL_PROTOCOLS.includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

export const IpxeBootUrlSchema = z
  .string()
  .url()
  .refine(isHttpUrl, { message: 'iPXE boot URL must use the http or https scheme' })
  .describe('Custom iPXE script URL for network boot. Must be an http or https URL.');
