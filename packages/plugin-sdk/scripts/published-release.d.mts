export const REGISTRY: string;
export const COMPARED_MANIFEST_FIELDS: readonly string[];
export const IGNORED_MANIFEST_FIELDS: readonly string[];
export interface PublishedLookupOptions {
  fetch?: (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;
  tries?: number;
  waitMs?: number;
  timeoutMs?: number;
}
export function changelogHeadingFailure(changelog: string, version: string): string | undefined;
export function versionStepFailure(version: string, latest: string): string | undefined;
export function manifestFieldFailure(manifest: Record<string, unknown>): string | undefined;
export function releaseFingerprint(packageDir: string): Map<string, string>;
export function releaseDrift(published: Map<string, string>, packed: Map<string, string>): string[];
export function publishedTarballUrl(
  name: string,
  version: string,
  options?: PublishedLookupOptions,
): Promise<string | undefined>;
export function latestPublishedVersion(name: string, options?: PublishedLookupOptions): Promise<string | undefined>;
