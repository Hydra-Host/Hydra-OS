import type { Logger } from '@nestjs/common';

import { formatAuditActor, type PluginRequestContext } from './request-context';

/** One audit line per plugin mutation, suffixed with the acting user. Sanitize caller-supplied values in `message`. */
export function logPluginMutation(
  logger: Pick<Logger, 'log'>,
  ctx: Pick<PluginRequestContext, 'buildAuditPayload'>,
  message: string,
): void {
  logger.log(`${message} | ${formatAuditActor(ctx.buildAuditPayload())}`);
}
