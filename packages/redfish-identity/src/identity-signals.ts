import { extractNestedValue } from '@repo/utils';

import { oemKeys } from './identity-documents';
import type { IdentitySignal } from './identity-rule.types';

function matches(value: string | null, pattern: RegExp): boolean {
  return value !== null && pattern.test(value);
}

export const NEVER: IdentitySignal = () => null;

export function anyOf(first: IdentitySignal, ...rest: readonly IdentitySignal[]): IdentitySignal {
  return (documents) => {
    for (const signal of [first, ...rest]) {
      const label = signal(documents);
      if (label !== null) return label;
    }
    return null;
  };
}

export function vendorIs(vendor: string): IdentitySignal {
  return ({ serviceRoot }) => (serviceRoot.Vendor === vendor ? `serviceRoot.Vendor=${vendor}` : null);
}

export function vendorMatches(pattern: RegExp): IdentitySignal {
  return ({ serviceRoot }) => (matches(serviceRoot.Vendor, pattern) ? `serviceRoot.Vendor~${pattern.source}` : null);
}

export function productIs(product: string): IdentitySignal {
  return ({ serviceRoot }) => (serviceRoot.Product === product ? `serviceRoot.Product=${product}` : null);
}

export function serviceRootOem(key: string): IdentitySignal {
  return ({ serviceRoot }) => (oemKeys(serviceRoot.Oem).includes(key) ? `serviceRoot.Oem.${key}` : null);
}

export function serviceRootOemValue(path: string, pattern: RegExp): IdentitySignal {
  return ({ serviceRoot }) => {
    const value = extractNestedValue(serviceRoot.Oem, path, '.');
    return typeof value === 'string' && pattern.test(value) ? `serviceRoot.Oem.${path}~${pattern.source}` : null;
  };
}

export function managerOem(key: string): IdentitySignal {
  return ({ manager }) => (oemKeys(manager.Oem).includes(key) ? `manager.Oem.${key}` : null);
}

export function managerModel(pattern: RegExp): IdentitySignal {
  return ({ manager }) => (matches(manager.Model, pattern) ? `manager.Model~${pattern.source}` : null);
}

export function managerFirmware(pattern: RegExp): IdentitySignal {
  return ({ manager }) =>
    matches(manager.FirmwareVersion, pattern) ? `manager.FirmwareVersion~${pattern.source}` : null;
}
