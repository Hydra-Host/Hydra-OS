import {
  IpamRoleSchema,
  PrefixStatusSchema,
  isUnchangedPlainText,
  prefixDescriptionInputSchema,
} from '@repo/api-client';
import { z } from 'zod';

const PREFIX_STATUS_LABELS = {
  CONTAINER: 'Container',
  ACTIVE: 'Active',
  RESERVED: 'Reserved',
  DEPRECATED: 'Deprecated',
} as const satisfies Record<z.infer<typeof PrefixStatusSchema>, string>;

const PREFIX_ROLE_LABELS = {
  ALLOCATION: 'Allocation',
  COMMON: 'Common',
  LOOPBACK: 'Loopback',
  MANAGEMENT: 'Management',
  NAT: 'NAT',
  PRIMARY: 'Primary',
  STORAGE: 'Storage',
  CUSTOMER: 'Customer',
  IPMI: 'IPMI',
} as const satisfies Record<z.infer<typeof IpamRoleSchema>, string>;

export const PREFIX_STATUS_OPTIONS = PrefixStatusSchema.options.map((value) => ({
  label: PREFIX_STATUS_LABELS[value],
  value,
}));

export const PREFIX_ROLE_OPTIONS = [
  { label: 'None', value: '' },
  ...IpamRoleSchema.options.map((value) => ({
    label: PREFIX_ROLE_LABELS[value],
    value,
  })),
];

/** Fields both the create and edit pages write; blank selects mean "none". */
export const prefixFormSchema = z.object({
  status: PrefixStatusSchema,
  role: IpamRoleSchema.or(z.literal('')),
  zoneId: z.string(),
  vrfId: z.string(),
  parentId: z.string(),
  prefixRoleId: z.string(),
  description: prefixDescriptionInputSchema(),
});

export type PrefixFormData = z.infer<typeof prefixFormSchema>;

export const PREFIX_FORM_DEFAULTS: PrefixFormData = {
  status: 'ACTIVE',
  role: '',
  zoneId: '',
  vrfId: '',
  parentId: '',
  prefixRoleId: '',
  description: '',
};

export function toPrefixPayload(data: PrefixFormData) {
  return {
    status: data.status,
    role: data.role || null,
    zoneId: data.zoneId || null,
    vrfId: data.vrfId || null,
    parentId: data.parentId || null,
    prefixRoleId: data.prefixRoleId || null,
    description: data.description || null,
  };
}

/** Update payload; the description is only sent when it differs from the stored one, so a legacy value is never resent. */
export function toPrefixEditPayload(data: PrefixFormData, storedDescription: string | null) {
  const { description, ...payload } = toPrefixPayload(data);
  return isUnchangedPlainText(storedDescription)(data.description) ? payload : { ...payload, description };
}
