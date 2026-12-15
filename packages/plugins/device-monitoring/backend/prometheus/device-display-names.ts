import { toHostname } from '@repo/utils';

import { isPlainHostname } from './promql-access-validator';

export interface DeploymentNicknameKeys {
  /** The trimmed nickname, lowercased: the name the caller typed. */
  exact: string;
  /** Its hostname slug, lowercased, when that differs from `exact`. */
  slug: string | null;
}

/** The lowercase keys a deployment nickname answers to, shared by PromQL `hostname` matching and device-metrics lookup. */
export function deploymentNicknameKeys(nickname: string | null | undefined): DeploymentNicknameKeys | null {
  const trimmed = nickname?.trim();
  if (!trimmed) return null;
  const exact = trimmed.toLowerCase();
  const slug = toHostname(trimmed).toLowerCase();
  return { exact, slug: slug === exact ? null : slug };
}

export interface ActiveDeploymentNicknames {
  exact: string[];
  slugs: string[];
}

/** Host-safe lowercase nickname keys of a device's active deployments: the names typed and the slugs derived from them. */
export function activeDeploymentNicknames(
  deployments: ReadonlyArray<{ nickname?: string | null }>,
): ActiveDeploymentNicknames {
  const exact = new Set<string>();
  const slugs = new Set<string>();
  for (const { nickname } of deployments) {
    const keys = deploymentNicknameKeys(nickname);
    if (keys === null) continue;
    if (isPlainHostname(keys.exact)) exact.add(keys.exact);
    if (keys.slug !== null && isPlainHostname(keys.slug)) slugs.add(keys.slug);
  }
  return { exact: [...exact], slugs: [...slugs] };
}

export interface NicknameOwner extends ActiveDeploymentNicknames {
  deviceId: string;
}

export interface NicknameResolution {
  /** For each key, the devices it addresses: those holding it as an exact name, else those whose slug it is. */
  devicesByKey: ReadonlyMap<string, ReadonlySet<string>>;
  /** Keys that address more than one device. */
  ambiguous: ReadonlySet<string>;
}

/** The one place "an exact nickname outranks a slug derived from another device's name" is decided. */
export function resolveNicknameKeys(owners: readonly NicknameOwner[]): NicknameResolution {
  const exactKeys = new Set(owners.flatMap(({ exact }) => exact));
  const devicesByKey = new Map<string, Set<string>>();
  const add = (key: string, deviceId: string) => {
    const devices = devicesByKey.get(key) ?? new Set<string>();
    devices.add(deviceId);
    devicesByKey.set(key, devices);
  };
  for (const { deviceId, exact } of owners) for (const key of exact) add(key, deviceId);
  for (const { deviceId, slugs } of owners) for (const key of slugs) if (!exactKeys.has(key)) add(key, deviceId);
  const ambiguous = new Set([...devicesByKey].filter(([, devices]) => devices.size > 1).map(([key]) => key));
  return { devicesByKey, ambiguous };
}
