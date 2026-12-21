import { SSO_EGRESS_GUARD, type SsoEgressGuard } from '../sso-egress/sso-egress-guard';

export const passthroughSsoEgress: SsoEgressGuard = {
  run: (_purpose, action) => action(),
  allowsUrl: () => true,
};

export const passthroughSsoEgressProvider = { provide: SSO_EGRESS_GUARD, useValue: passthroughSsoEgress };
