import { classifyRedfishError, type RedfishMessageClass } from '../../transport/message-class.js';
import type { JsonRecord } from '../../vendor/base/base.js';

const STATUS_BY_CLASS: Readonly<Record<RedfishMessageClass, number>> = {
  notFound: 404,
  methodNotAllowed: 405,
  licenseGated: 403,
  authorization: 403,
  serviceUnavailable: 503,
  internal: 500,
  invalidRequest: 400,
  unclassified: 500,
};

export function statusForErrorBody(body: JsonRecord): number {
  return STATUS_BY_CLASS[classifyRedfishError(body).messageClass];
}
