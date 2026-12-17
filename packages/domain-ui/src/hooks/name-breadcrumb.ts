import { isRecord } from '@repo/utils';

/** Breadcrumb from the loader's `name` field, falling back to the entity noun while it loads. */
export function nameBreadcrumb(fallback: string) {
  return (loaderData: unknown) =>
    isRecord(loaderData) && typeof loaderData.name === 'string' ? loaderData.name : fallback;
}
