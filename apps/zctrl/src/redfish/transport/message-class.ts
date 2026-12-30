import { isRecord } from '@repo/utils';

import { extendedInfoMessages, messageKey } from './message.js';

export const REDFISH_MESSAGE_CLASSES = [
  'notFound',
  'methodNotAllowed',
  'licenseGated',
  'authorization',
  'serviceUnavailable',
  'internal',
  'invalidRequest',
  'unclassified',
] as const;

export type RedfishMessageClass = (typeof REDFISH_MESSAGE_CLASSES)[number];

// a DMTF key matches under any registry and version, an OEM code such as SYS402 only under its own registry
const MESSAGE_CLASS_BY_KEY: ReadonlyMap<string, RedfishMessageClass> = new Map<string, RedfishMessageClass>([
  ['ResourceMissingAtURI', 'notFound'],
  ['ResourceNotFound', 'notFound'],
  ['IDRAC.SYS403', 'notFound'],
  ['IDRAC.SYS402', 'methodNotAllowed'],
  ['BadActionRequestMethod', 'methodNotAllowed'],
  ['MethodNotAllowed', 'methodNotAllowed'],
  ['OperationNotAllowed', 'methodNotAllowed'],
  ['ActionNotSupported', 'methodNotAllowed'],
  ['IDRAC.LIC501', 'licenseGated'],
  ['OemLicenseNotPassed', 'licenseGated'],
  ['LicenseNotPassed', 'licenseGated'],
  ['InsufficientPrivilege', 'authorization'],
  ['ServiceTemporarilyUnavailable', 'serviceUnavailable'],
  ['GeneralError', 'internal'],
  ['InternalError', 'internal'],
  ['InvalidIndex', 'invalidRequest'],
  ['InvalidObject', 'invalidRequest'],
]);

export function classifyMessageId(messageId: string): RedfishMessageClass {
  const { registry, key } = messageKey(messageId);
  return MESSAGE_CLASS_BY_KEY.get(`${registry}.${key}`) ?? MESSAGE_CLASS_BY_KEY.get(key) ?? 'unclassified';
}

export function primaryMessageClass(messageIds: readonly string[]): RedfishMessageClass {
  for (const messageId of messageIds) {
    const messageClass = classifyMessageId(messageId);
    if (messageClass !== 'unclassified') return messageClass;
  }
  return 'unclassified';
}

export interface RedfishErrorClassification {
  readonly messageIds: readonly string[];
  readonly messageClass: RedfishMessageClass;
}

export function classifyRedfishError(body: unknown): RedfishErrorClassification {
  if (!isRecord(body)) return { messageIds: [], messageClass: 'unclassified' };
  const error = body['error'];
  const source = isRecord(error) ? error : body;
  const listed = extendedInfoMessages(source['@Message.ExtendedInfo']).map((message) => message.MessageId);
  const code = isRecord(error) ? error['code'] : undefined;
  const messageIds = listed.length === 0 && typeof code === 'string' ? [code] : listed;
  return { messageIds, messageClass: primaryMessageClass(messageIds) };
}
