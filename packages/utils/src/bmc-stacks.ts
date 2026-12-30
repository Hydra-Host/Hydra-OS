import { isOneOf } from './type-guards';

// append-only: xcc3, idrac10, ilo5 and cisco-cimc join only after a hardware capture and resolve 'unknown' until then
export const BMC_STACK_IDS = [
  'idrac9',
  'xcc2',
  'ilo4',
  'cisco-cbmc',
  'supermicro',
  'supermicro-openbmc',
  'ami-megarac',
  'aivres-ast2600',
  'aivres-openbmc',
  'unknown',
] as const;

export type BmcStackId = (typeof BMC_STACK_IDS)[number];

export function isBmcStackId(value: unknown): value is BmcStackId {
  return isOneOf(BMC_STACK_IDS, value);
}
