export const RECOMMENDED_PRESET = '@hydrahost/preset-recommended';
// the recommended preset plus the grants of the private plugins; only the internal tree holds it
export const INTERNAL_BOSS_PRESET = '@hydrahost/managed-edition/preset-boss';

export type ResolveSpec = (spec: string) => string;

export function openBasePreset(resolve: ResolveSpec): string {
  try {
    resolve(INTERNAL_BOSS_PRESET);
    return INTERNAL_BOSS_PRESET;
  } catch {
    return RECOMMENDED_PRESET;
  }
}

// the alias sets the managed-edition variable, so the status names the variable that the operator set
export const FORCE_BOSS_LABELS: ReadonlyMap<string, string> = new Map([
  ['HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED', 'HH_FORCE_BOSS'],
]);

export function aliasForceBoss(env: NodeJS.ProcessEnv, resolve: ResolveSpec): NodeJS.ProcessEnv {
  if (env.HH_FORCE_BOSS !== 'true' || (env.HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED?.trim() ?? '') !== '') return env;
  return { ...env, HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED: 'false', HYDRAOS_BASE_PRESET: openBasePreset(resolve) };
}
