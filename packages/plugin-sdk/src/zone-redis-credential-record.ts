/** Host-provided token for the zone's Redis credential record: the plugin that mints a zone's Redis credential hands
 * it to the host before it uses it, and the host stores it encrypted at rest. The key stays with the host.
 * The host checks no permission; the plugin must call it only from its own trusted paths.
 * @experimental */
export const PLUGIN_ZONE_REDIS_CREDENTIAL_RECORD = Symbol.for(
  '@hydrahost/plugin-sdk/PLUGIN_ZONE_REDIS_CREDENTIAL_RECORD',
);

/** The three values a zone controller reads as REDIS_URL, REDIS_PREFIX and BRIDGE_AT_REST_KEY. Plaintext: memory only.
 * @experimental */
export interface PluginZoneRedisCredential {
  redisUrl: string;
  redisPrefix: string;
  redisEncryptionKey: string;
}

/** `stored`: written now. `exists`: the record already holds a credential, which was left as it was.
 * `no_record`: the zone has no live record; nothing was written.
 * `not_configured`: the host has no key to encrypt with (the feature is off or the key is not set); nothing was
 * written, and the caller keeps its own behaviour without the record.
 * @experimental */
export type PluginZoneRedisCredentialWriteOutcome = 'stored' | 'exists' | 'no_record' | 'not_configured';

/** @experimental */
export interface PluginZoneRedisCredentialRecord {
  /** The stored credential, or null when the zone has no live record or the record holds none. */
  read(zoneId: string): Promise<PluginZoneRedisCredential | null>;
  /** Stores the credential only while the record holds none (a conditional write, so a retry or a second writer
   * never replaces a credential that may already be in use). Resolves before the caller creates the matching user. */
  writeIfEmpty(zoneId: string, credential: PluginZoneRedisCredential): Promise<PluginZoneRedisCredentialWriteOutcome>;
}
