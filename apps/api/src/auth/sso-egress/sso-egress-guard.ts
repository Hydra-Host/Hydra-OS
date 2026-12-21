import { type SsoOidcDiscoveryGuard } from '@repo/sso';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  checkEgressUrl,
  redactEgressUrl,
  resolveEgressPolicy,
  type EgressPolicy,
} from 'src/common/egress/egress-policy';
import {
  createGuardedFetch,
  GuardedFetchError,
  rawUrlOf,
  type FetchInit,
  type FetchInput,
  type GuardedFetch,
  type GuardedFetchRequestRules,
} from 'src/common/egress/guarded-fetch';

import { SsoEgressUnavailableError } from './sso-egress-unavailable.error';

export const SSO_EGRESS_GUARD = 'SSO_EGRESS_GUARD';

/** `discovery` reads the discovery document. `sign-in` makes the token, userinfo and JWKS calls of a sign-in. */
export type SsoEgressPurpose = 'discovery' | 'sign-in';

// the token and userinfo calls carry the client authentication, and a JWKS response has its own content type
const RULES: Record<SsoEgressPurpose, GuardedFetchRequestRules> = {
  discovery: { requireJson: true, forwardAuthorization: false },
  'sign-in': { requireJson: false, forwardAuthorization: true },
};

export interface SsoEgressGuard extends SsoOidcDiscoveryGuard {
  /** Each `fetch` that `action` makes, also inside a library, goes through the guarded fetch. */
  run<T>(purpose: SsoEgressPurpose, action: () => Promise<T>): Promise<T>;
  /** The URL rules that need no network. A refusal writes a log line. */
  allowsUrl(url: string): boolean;
}

export interface SsoEgressGuardOptions {
  policy: EgressPolicy;
  logger: { warn(message: string): void; error(message: string): void };
  /** The organization and the user of the request, for the log line of a refusal. */
  describeActor?: () => string;
  fetch?: GuardedFetch;
}

type GlobalFetch = typeof fetch;

const scope = new AsyncLocalStorage<GlobalFetch>();
let scoped: GlobalFetch | undefined;

// The SSO plugin and its OAuth helpers call the global fetch and take no fetch option. Code that
// instruments fetch must wrap this function, not replace it.
function interposeGlobalFetch(): void {
  if (scoped) return;
  const passthrough = globalThis.fetch;
  scoped = (input: FetchInput, init?: FetchInit) => (scope.getStore() ?? passthrough)(input, init);
  globalThis.fetch = scoped;
}

let replacementReported = false;

/** True once other code replaced the scoped fetch: a request inside a scope would then leave the hub unchecked. */
const scopedFetchWasReplaced = (): boolean => globalThis.fetch !== scoped;

/** For hub code that the plugin calls back, such as provisioning and its plugin events: its requests are no requests to an identity provider. */
export function outsideSsoEgressScope<Args extends unknown[], Result>(
  callback: (...args: Args) => Result,
): (...args: Args) => Result {
  return (...args) => scope.exit(() => callback(...args));
}

export function resolveSsoEgressPolicy(
  env: NodeJS.ProcessEnv,
  options: { trustedOrigins: readonly string[]; allowAll: boolean },
): EgressPolicy {
  return resolveEgressPolicy(env, { ...options, allowedPortsVariable: 'SSO_EGRESS_ALLOWED_PORTS' });
}

export function createSsoEgressGuard(options: SsoEgressGuardOptions): SsoEgressGuard {
  const { policy, logger } = options;
  const describeActor = options.describeActor ?? (() => 'org=none user=none');
  const guardedFetch = options.fetch ?? createGuardedFetch({ policy });

  const logRefusal = (purpose: SsoEgressPurpose, url: string, reason: string, detail: string): void => {
    logger.warn(
      `SSO outbound request refused purpose=${purpose} target=${JSON.stringify(redactEgressUrl(url))} reason=${reason} detail=${JSON.stringify(detail)} ${describeActor()}`,
    );
  };

  interposeGlobalFetch();

  return {
    run: (purpose, action) => {
      if (scopedFetchWasReplaced()) {
        // one error line for the fault, then a warning for each refused request
        if (!replacementReported) {
          replacementReported = true;
          logger.error(
            'The SSO outbound guard is not the global fetch any more: other code replaced it. Each SSO request to an identity provider is refused until the hub restarts.',
          );
        }
        logger.warn(`SSO outbound scope refused purpose=${purpose} reason=guard-replaced ${describeActor()}`);
        return Promise.reject(new SsoEgressUnavailableError());
      }
      replacementReported = false;
      return scope.run(async (input: FetchInput, init?: FetchInit) => {
        try {
          return await guardedFetch(RULES[purpose], input, init);
        } catch (error) {
          if (error instanceof GuardedFetchError) logRefusal(purpose, rawUrlOf(input), error.reason, error.detail);
          throw error;
        }
      }, action);
    },
    allowsUrl: (url) => {
      const check = checkEgressUrl(policy, url);
      if (!('reason' in check)) return true;
      logRefusal('discovery', url, check.reason, check.detail);
      return false;
    },
  };
}

/** The auth routes on which the plugin calls the identity provider: the SSO sign-in start and the callbacks. */
export function isSsoIdentityProviderRoute(requestUrl: string): boolean {
  const { pathname } = new URL(requestUrl);
  return pathname.endsWith('/sign-in/sso') || pathname.includes('/sso/');
}
