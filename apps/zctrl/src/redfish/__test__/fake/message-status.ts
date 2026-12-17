import { isRecord } from '@repo/utils';

import type { JsonRecord } from '../../vendor/base/base.js';
import type { FakeProvenance } from './personalities.js';

export const MESSAGE_STATUS_PROVENANCE: FakeProvenance = 'assumed';

export const UNCLASSIFIED_ERROR_STATUS = 500;

export const MESSAGE_STATUS: Readonly<Record<string, number>> = {
  ResourceMissingAtURI: 404,
  ResourceNotFound: 404,
  SYS403: 404,
  SYS402: 405,
  BadActionRequestMethod: 405,
  MethodNotAllowed: 405,
  OperationNotAllowed: 405,
  ActionNotSupported: 400,
  LIC501: 403,
  OemLicenseNotPassed: 403,
  InsufficientPrivilege: 403,
  ServiceTemporarilyUnavailable: 503,
  GeneralError: 500,
  InternalError: 500,
  InvalidIndex: 400,
  InvalidObject: 400,
};

export function messageKey(messageId: string): string {
  return messageId.split('.').pop() ?? messageId;
}

export function statusForErrorBody(body: JsonRecord): number {
  const error = isRecord(body['error']) ? body['error'] : {};
  const info = Array.isArray(error['@Message.ExtendedInfo']) ? error['@Message.ExtendedInfo'] : [];
  const first = info.find(isRecord);
  const messageId = first === undefined ? error['code'] : (first['MessageId'] ?? first['MessageID']);
  if (typeof messageId !== 'string') return UNCLASSIFIED_ERROR_STATUS;
  return MESSAGE_STATUS[messageKey(messageId)] ?? UNCLASSIFIED_ERROR_STATUS;
}
