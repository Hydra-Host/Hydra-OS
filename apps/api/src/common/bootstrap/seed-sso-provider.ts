import { INestApplicationContext } from '@nestjs/common';
import { requireSystemRoleId } from '@repo/auth/rbac';
import { OrganizationMembershipRole } from '@repo/database';
import { type SsoOidcDiscovery } from '@repo/sso';
import { getSsoSecretPepper } from '../../auth/sso-secret-pepper';
import { OrganizationSsoProviderWriter } from '../../organizations/sso/organization-sso-provider.writer';
import { OrganizationSsoRepository } from '../../organizations/sso/organization-sso.repository';
import { reconcileSeededSsoProvider } from '../../organizations/sso/sso-provider-seed';
import { PrismaClient } from '../../prisma/prisma.client';
import { resolveAuthBypassPolicy } from '../local-simulation';

const SSO_ORG_ID = '00000000-0000-0000-0000-000000000003';
const SSO_REQUIRED_ORG_ID = '00000000-0000-0000-0000-000000000004';
const SSO_OWNER_EMAIL = 'sso-owner@hydraos.local';
const SSO_INVITEE_EMAIL = 'sso-invitee@sso.hydraos.local';
const INVITATION_TTL_MS = 48 * 60 * 60 * 1000;

interface SsoProviderSpec {
  organizationId: string;
  domain: string;
  required: boolean;
}

const SSO_PROVIDER_SPECS: SsoProviderSpec[] = [
  { organizationId: SSO_ORG_ID, domain: 'sso.hydraos.local', required: false },
  { organizationId: SSO_REQUIRED_ORG_ID, domain: 'sso-required.hydraos.local', required: true },
];

// the Dex layout is answered here, with no request, so the hub boots while Dex is down
const localDexDiscovery: SsoOidcDiscovery = (issuer) =>
  Promise.resolve({
    issuer,
    discoveryEndpoint: `${issuer}/.well-known/openid-configuration`,
    authorizationEndpoint: `${issuer}/auth`,
    tokenEndpoint: `${issuer}/token`,
    jwksEndpoint: `${issuer}/keys`,
    userInfoEndpoint: `${issuer}/userinfo`,
    tokenEndpointAuthentication: 'client_secret_basic',
  });

async function seedInviteeInvitation(prisma: PrismaClient): Promise<void> {
  const invitee = await prisma.user.findUnique({ where: { email: SSO_INVITEE_EMAIL } });
  if (invitee) {
    console.info(`[bootstrap] sso invitee ${SSO_INVITEE_EMAIL} already exists — skip invitation`);
    return;
  }

  const inviter = await prisma.user.findUnique({ where: { email: SSO_OWNER_EMAIL } });
  if (!inviter) {
    console.info(`[bootstrap] sso owner ${SSO_OWNER_EMAIL} missing — skip invitation`);
    return;
  }

  const assignedRoleId = await requireSystemRoleId(prisma, OrganizationMembershipRole.Member);
  const pending = await prisma.invitation.findFirst({
    where: { email: SSO_INVITEE_EMAIL, organizationId: SSO_ORG_ID, status: 'pending' },
  });
  const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);

  if (!pending) {
    await prisma.invitation.create({
      data: {
        email: SSO_INVITEE_EMAIL,
        organizationId: SSO_ORG_ID,
        assignedRoleId,
        status: 'pending',
        inviterId: inviter.id,
        expiresAt,
      },
    });
    console.info(`[bootstrap] created pending sso invitation for ${SSO_INVITEE_EMAIL}`);
    return;
  }

  if (pending.expiresAt <= new Date()) {
    await prisma.invitation.update({ where: { id: pending.id }, data: { expiresAt } });
    console.info(`[bootstrap] refreshed expired sso invitation for ${SSO_INVITEE_EMAIL}`);
  }
}

export async function seedSsoProviders(app: INestApplicationContext): Promise<void> {
  if (!resolveAuthBypassPolicy().seedBypassUser) return;

  const prisma = app.get(PrismaClient);
  const repository = app.get(OrganizationSsoRepository);
  const issuer = process.env.LOCAL_SSO_ISSUER || 'http://127.0.0.1:5556/dex';
  const clientId = process.env.LOCAL_SSO_CLIENT_ID || 'brokkr-local';
  const clientSecret = process.env.LOCAL_SSO_CLIENT_SECRET || 'brokkr-local-secret';
  // the http issuer is allowed here alone, and only past the simulation posture check above
  const writer = new OrganizationSsoProviderWriter(
    repository,
    localDexDiscovery,
    { warn: (message) => console.warn(`[bootstrap] ${message}`) },
    getSsoSecretPepper(),
    { allowHttpIssuer: true },
  );

  for (const spec of SSO_PROVIDER_SPECS) {
    const outcome = await reconcileSeededSsoProvider(
      { writer, repository },
      { organizationId: spec.organizationId, issuer, clientId, clientSecret, domain: spec.domain },
    );
    if (outcome.status === 'created-elsewhere') continue;
    await repository.update(outcome.providerId, { enabled: true, required: spec.required });
    console.info(`[bootstrap] sso provider ${outcome.providerId} reconciled for domain ${spec.domain}`);
  }

  await seedInviteeInvitation(prisma);
}
