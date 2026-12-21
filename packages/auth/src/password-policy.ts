import { Logger } from '@nestjs/common';
import { isAPIError } from 'better-auth/api';
import { haveIBeenPwned } from 'better-auth/plugins';

import { PASSWORD_COMPROMISED_CODE, SIGN_UP_COMPLETE_PATH } from './sign-up-schemas.ts';

// NIST SP 800-63B screens secrets against known breaches and advises against composition rules, so
// length plus the breach check below is the whole policy — deliberately no character-class rules.
export const MIN_PASSWORD_LENGTH = 12;

export const BREACHED_PASSWORD_MESSAGE =
  'This password has appeared in a known data breach. Please choose a different password.';

// The plugin calls betterFetch with no signal, so a TCP-established-but-silent api.pwnedpasswords.com
// leaves the lookup unsettled forever and stalls sign-up. Cap our own wait and fall back unscreened.
const BREACH_LOOKUP_TIMEOUT_MS = 5_000;

const logger = new Logger('PasswordPolicy');

// ponytail: this stops us waiting, but the plugin exposes no signal, so the abandoned socket lingers
// until the OS TCP timeout. Thread a signal through if the plugin ever accepts one.
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`breach lookup timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

type PwnedPlugin = ReturnType<typeof haveIBeenPwned>;
type PluginAuthContext = Parameters<PwnedPlugin['init']>[0];

function isBreachedPasswordError(error: unknown): boolean {
  return isAPIError(error) && (error.body as { code?: string } | undefined)?.code === PASSWORD_COMPROMISED_CODE;
}

// The plugin fails closed, so an api.pwnedpasswords.com outage would block every sign-up and reset.
// Wrapping its own `init` (rather than registering it alongside) keeps the unscreened hash to fall back to.
export const SCREENED_PASSWORD_PATHS = [
  '/sign-up/email',
  SIGN_UP_COMPLETE_PATH,
  '/change-password',
  '/reset-password',
  '/phone-number/reset-password',
  '/admin/create-user',
  '/admin/set-user-password',
];

export const breachedPasswordCheck = () => {
  const plugin = haveIBeenPwned({
    customPasswordCompromisedMessage: BREACHED_PASSWORD_MESSAGE,
    paths: SCREENED_PASSWORD_PATHS,
  });
  return {
    ...plugin,
    init: (ctx: PluginAuthContext) => {
      const screened = plugin.init(ctx).context.password;
      const unscreenedHash = ctx.password.hash;
      return {
        context: {
          password: {
            ...screened,
            hash: async (password: string) => {
              try {
                return await withTimeout(screened.hash(password), BREACH_LOOKUP_TIMEOUT_MS);
              } catch (error) {
                if (isBreachedPasswordError(error)) throw error;
                logger.warn(
                  `breach lookup failed, accepting password unscreened: ${error instanceof Error ? error.message : String(error)}`,
                );
                return unscreenedHash(password);
              }
            },
          },
        },
      };
    },
  };
};
