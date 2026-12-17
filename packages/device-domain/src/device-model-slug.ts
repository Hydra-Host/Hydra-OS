import { slugify } from '@repo/utils';

/** Zone controller `device_type` key of a device model; '' when the names hold no slug characters. */
export function deviceModelSlug(manufacturerName: string, model: string): string {
  return slugify(`${manufacturerName} ${model}`);
}
