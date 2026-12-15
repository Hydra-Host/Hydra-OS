import { DeviceTokenContext } from '@repo/database';
import type { ContextService } from 'src/common/context/context.service';
import { extractBearerToken } from 'src/device-tokens/bearer-token.utils';
import type { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import type { DeviceIdentityContext } from 'src/device-tokens/device-tokens.types';

export async function authenticatePhoneHomeBearer(
  deviceTokens: DeviceTokensService,
  context: ContextService,
  input: {
    authorization: string | string[] | undefined;
    ip: string | null | undefined;
    userAgent: string | null;
    route?: string;
    skipFailureAudit?: boolean;
  },
): Promise<DeviceIdentityContext> {
  const identity = await deviceTokens.verifyPlaintextToken({
    plaintext: extractBearerToken(input.authorization),
    allowedContexts: [DeviceTokenContext.BROKKR_LIVE, DeviceTokenContext.DEPLOYMENT_OS],
    ip: input.ip,
    userAgent: input.userAgent,
    route: input.route,
    skipFailureAudit: input.skipFailureAudit,
  });
  context.deviceIdentity = identity;
  return identity;
}
