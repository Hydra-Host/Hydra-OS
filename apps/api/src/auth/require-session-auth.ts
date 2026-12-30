import { HttpException, HttpStatus } from '@nestjs/common';
import type { ContextService } from 'src/common/context/context.service';
import { AuthType } from './identity-context';

const API_KEY_UNSUPPORTED_MESSAGE =
  'This operation requires a browser session and cannot be performed with an API key. Sign in with your email and password.';

export function requireSessionAuth(contextService: ContextService): void {
  // Session-only routes leave `identity` unset, and the guard proved a real session there — absence is never an API key.
  if (contextService.identity?.authType === AuthType.ApiKey) {
    throw new HttpException(API_KEY_UNSUPPORTED_MESSAGE, HttpStatus.FORBIDDEN);
  }
}
