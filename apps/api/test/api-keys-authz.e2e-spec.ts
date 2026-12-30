import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AuthClient } from '@repo/auth';
import { requireSystemRoleId } from '@repo/auth/rbac';
import { OrganizationMembershipRole } from '@repo/database';
import type { Server } from 'http';
import request from 'supertest';
import { composeHubModule } from '../src/hub-module';
import { PrismaClient } from '../src/prisma/prisma.client';
import { makeAuthzFixtures } from './support/authz-fixtures';

describe('API key authorization (e2e, live guards)', () => {
  let app: INestApplication;
  let server: Server;
  let prisma: PrismaClient;
  let authClient: AuthClient;

  const { Owner, Admin, Member } = OrganizationMembershipRole;
  let fx: ReturnType<typeof makeAuthzFixtures>;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [await composeHubModule({ applyPluginMigrations: false })],
    }).compile();
    app = moduleFixture.createNestApplication();
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer() as Server;
    prisma = app.get(PrismaClient);
    authClient = app.get('AUTH_CLIENT');
    fx = makeAuthzFixtures(prisma, authClient);
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const mkOrg = () => fx.mkOrg();
  const mkUser = () => fx.mkUser();
  const mkMember = (userId: string, organizationId: string, role: OrganizationMembershipRole) =>
    fx.mkMember(userId, organizationId, role);
  const mkKey = (userId: string, organizationId: string, flatPerms?: string[]) =>
    fx.mkKey(userId, organizationId, flatPerms);
  const actor = (role: OrganizationMembershipRole, keyScope?: string[]) => fx.actor(role, keyScope);
  const uniq = () => fx.uniq();

  const listKeys = (key: string) => request(server).get('/api/v1/organizations/api-keys').set('x-api-key', key);
  const getKey = (key: string, id: string) =>
    request(server).get(`/api/v1/organizations/api-keys/${id}`).set('x-api-key', key);
  const createKey = (key: string, body: object) =>
    request(server).post('/api/v1/organizations/api-keys').set('x-api-key', key).send(body);
  const updateKey = (key: string, id: string, body: object) =>
    request(server).patch(`/api/v1/organizations/api-keys/${id}`).set('x-api-key', key).send(body);
  const deleteKey = (key: string, id: string) =>
    request(server).delete(`/api/v1/organizations/api-keys/${id}`).set('x-api-key', key);

  describe('happy paths', () => {
    it('admin can create an API key', async () => {
      const admin = await actor(Admin);
      await createKey(admin.authKey.key, { name: 'new' }).expect(201);
    });

    it('member can create their own API key', async () => {
      const member = await actor(Member);
      await createKey(member.authKey.key, { name: 'mine' }).expect(201);
    });

    it('member can list keys in their org', async () => {
      const member = await actor(Member);
      await listKeys(member.authKey.key).expect(200);
    });

    it('an admin can edit a key they own', async () => {
      const admin = await actor(Admin);
      const own = await mkKey(admin.userId, admin.orgId);
      await updateKey(admin.authKey.key, own.id, { permissions: null }).expect(200);
    });

    it('an admin can edit another member’s key', async () => {
      const org = await mkOrg();
      const admin = await mkUser();
      const bob = await mkUser();
      await mkMember(admin.id, org.id, Admin);
      await mkMember(bob.id, org.id, Member);
      const adminKey = await mkKey(admin.id, org.id);
      const bobKey = await mkKey(bob.id, org.id);
      await updateKey(adminKey.key, bobKey.id, { permissions: null }).expect(200);
    });

    it('an admin can DELETE another member’s key (the delete-via-Prisma fix)', async () => {
      const org = await mkOrg();
      const admin = await mkUser();
      const bob = await mkUser();
      await mkMember(admin.id, org.id, Admin);
      await mkMember(bob.id, org.id, Member);
      const adminKey = await mkKey(admin.id, org.id);
      const bobKey = await mkKey(bob.id, org.id);
      await deleteKey(adminKey.key, bobKey.id).expect(204);
      expect(await prisma.apiKey.findUnique({ where: { id: bobKey.id } })).toBeNull();
    });

    it('an admin can delete their own key', async () => {
      const admin = await actor(Admin);
      const own = await mkKey(admin.userId, admin.orgId);
      await deleteKey(admin.authKey.key, own.id).expect(204);
      expect(await prisma.apiKey.findUnique({ where: { id: own.id } })).toBeNull();
    });
  });

  describe('sad paths — the guard blocks the attempt', () => {
    it('a member API key CANNOT edit a key they own → 403', async () => {
      const member = await actor(Member);
      const before = await prisma.apiKey.findUnique({ where: { id: member.authKey.id } });
      await updateKey(member.authKey.key, member.authKey.id, { permissions: null }).expect(403);
      const after = await prisma.apiKey.findUnique({ where: { id: member.authKey.id } });
      expect(before).not.toBeNull();
      expect(after?.permissions).toEqual(before?.permissions);
    });

    it('a member API key CANNOT delete their own key → 403', async () => {
      const member = await actor(Member);
      const own = await mkKey(member.userId, member.orgId);
      await deleteKey(member.authKey.key, own.id).expect(403);
      expect(await prisma.apiKey.findUnique({ where: { id: own.id } })).not.toBeNull();
    });

    it('member CANNOT edit another user’s key → 403', async () => {
      const org = await mkOrg();
      const alice = await mkUser();
      const bob = await mkUser();
      await mkMember(alice.id, org.id, Member);
      await mkMember(bob.id, org.id, Member);
      const aliceKey = await mkKey(alice.id, org.id);
      const bobKey = await mkKey(bob.id, org.id);
      await updateKey(aliceKey.key, bobKey.id, { permissions: null }).expect(403);
    });

    it('member CANNOT delete another user’s key → 403', async () => {
      const org = await mkOrg();
      const alice = await mkUser();
      const bob = await mkUser();
      await mkMember(alice.id, org.id, Member);
      await mkMember(bob.id, org.id, Member);
      const aliceKey = await mkKey(alice.id, org.id);
      const bobKey = await mkKey(bob.id, org.id);
      await deleteKey(aliceKey.key, bobKey.id).expect(403);
      expect(await prisma.apiKey.findUnique({ where: { id: bobKey.id } })).not.toBeNull();
    });

    it('CANNOT create a key scoped to a permission the actor lacks (escalation) → 403', async () => {
      const member = await actor(Member);
      await createKey(member.authKey.key, { name: 'escalate', permissions: ['api-key:delete'] }).expect(403);
    });

    it('CANNOT update a key to escalate beyond the actor’s own permissions → 403', async () => {
      const member = await actor(Member);
      await updateKey(member.authKey.key, member.authKey.id, { permissions: ['api-key:delete'] }).expect(403);
    });

    it('an admin CANNOT scope a member’s key beyond the OWNER’s permissions → 403', async () => {
      const org = await mkOrg();
      const admin = await mkUser();
      const bob = await mkUser();
      await mkMember(admin.id, org.id, Admin);
      await mkMember(bob.id, org.id, Member);
      const adminKey = await mkKey(admin.id, org.id);
      const bobKey = await mkKey(bob.id, org.id);
      await updateKey(adminKey.key, bobKey.id, { permissions: ['api-key:delete'] }).expect(403);
      const ok = await updateKey(adminKey.key, bobKey.id, { permissions: ['api-key:read'] }).expect(200);
      expect(ok.body.permissions).toEqual(['api-key:read']);
    });

    it('CANNOT create a key flagged as restricted with an empty scope → 400, and nothing is stored', async () => {
      const admin = await actor(Admin);
      const name = `zeroperm-${uniq().slice(0, 8)}`;
      await createKey(admin.authKey.key, { name, permissions: [] }).expect(400);
      expect(await prisma.apiKey.findFirst({ where: { name } })).toBeNull();
    });

    it('CANNOT update a key to an empty scope → 400, and the stored scope is untouched', async () => {
      const org = await mkOrg();
      const admin = await mkUser();
      const bob = await mkUser();
      await mkMember(admin.id, org.id, Admin);
      await mkMember(bob.id, org.id, Member);
      const adminKey = await mkKey(admin.id, org.id);
      const bobKey = await mkKey(bob.id, org.id);
      const scoped = await updateKey(adminKey.key, bobKey.id, { permissions: ['api-key:read'] }).expect(200);
      expect(scoped.body.permissions).toEqual(['api-key:read']);
      await updateKey(adminKey.key, bobKey.id, { permissions: [] }).expect(400);
      const after = await getKey(adminKey.key, bobKey.id).expect(200);
      expect(after.body.permissions).toEqual(['api-key:read']);
    });

    it('a scoped key cannot exceed its own scope even if the owner’s role could → 403', async () => {
      const owner = await actor(Owner, ['api-key:read']);
      await createKey(owner.authKey.key, { name: 'nope' }).expect(403);
      await listKeys(owner.authKey.key).expect(200);
    });
  });

  describe('cross-org isolation (IDOR) — foreign keys are invisible', () => {
    it('GET a key from another org → 404', async () => {
      const a = await actor(Admin);
      const b = await actor(Admin);
      const bKey = await mkKey(b.userId, b.orgId);
      await getKey(a.authKey.key, bKey.id).expect(404);
    });

    it('UPDATE a key from another org → 404', async () => {
      const a = await actor(Admin);
      const b = await actor(Admin);
      const bKey = await mkKey(b.userId, b.orgId);
      await updateKey(a.authKey.key, bKey.id, { permissions: null }).expect(404);
    });

    it('DELETE a key from another org → 404 (and the row survives)', async () => {
      const a = await actor(Admin);
      const b = await actor(Admin);
      const bKey = await mkKey(b.userId, b.orgId);
      await deleteKey(a.authKey.key, bKey.id).expect(404);
      expect(await prisma.apiKey.findUnique({ where: { id: bKey.id } })).not.toBeNull();
    });
  });

  describe('live role changes narrow keys immediately', () => {
    it('a full-inherit key minted as Admin loses admin powers the moment the owner is demoted', async () => {
      const org = await mkOrg();
      const alice = await mkUser();
      const bob = await mkUser();
      const aliceMember = await mkMember(alice.id, org.id, Admin);
      await mkMember(bob.id, org.id, Member);
      const aliceKey = await mkKey(alice.id, org.id);
      const target1 = await mkKey(bob.id, org.id);
      const target2 = await mkKey(bob.id, org.id);

      await deleteKey(aliceKey.key, target1.id).expect(204);

      const memberRoleId = await requireSystemRoleId(prisma, Member);
      await prisma.member.update({
        where: { id: aliceMember.id },
        data: { role: Member, assignedRoleId: memberRoleId },
      });

      await deleteKey(aliceKey.key, target2.id).expect(403);
      expect(await prisma.apiKey.findUnique({ where: { id: target2.id } })).not.toBeNull();
    });
  });

  describe('authentication boundary', () => {
    it('no API key → 401', async () => {
      await request(server).get('/api/v1/organizations/api-keys').expect(401);
    });

    it('invalid API key → 401', async () => {
      await listKeys('brk_this-is-not-a-real-key').expect(401);
    });

    it('a key whose owner was removed from the org → 401', async () => {
      const org = await mkOrg();
      const user = await mkUser();
      const member = await mkMember(user.id, org.id, Member);
      const key = await mkKey(user.id, org.id);
      await listKeys(key.key).expect(200);
      await prisma.member.update({ where: { id: member.id }, data: { deletedAt: new Date() } });
      await listKeys(key.key).expect(401);
    });
  });

  describe('cross-tenant isolation (active-record)', () => {
    it('the zones list returns only the caller’s org, never another org’s rows', async () => {
      const a = await actor(Admin);
      const b = await actor(Admin);
      const zoneA = await prisma.zone.create({ data: { name: `za-${uniq()}`, organizationId: a.orgId } });
      const zoneB = await prisma.zone.create({ data: { name: `zb-${uniq()}`, organizationId: b.orgId } });

      const res = await listZones(a.authKey.key).expect(200);
      const ids = res.body.data.map((z: { id: string }) => z.id);
      expect(ids).toContain(zoneA.id);
      expect(ids).not.toContain(zoneB.id);
    });
  });

  describe('self-service account changes need a signed-in session', () => {
    const patchProfile = (key: string, body: object) =>
      request(server).patch('/api/v1/users/profile').set('x-api-key', key).send(body);
    const setDefaultOrg = (key: string, organizationId: string) =>
      request(server).post('/api/v1/users/default-organization').set('x-api-key', key).send({ organizationId });

    it.each([
      ['a full-scope key', undefined],
      ['a key scoped to one unrelated permission', ['ssh-key:read']],
    ])('%s gets 403 on the profile update and the user row stays unchanged', async (_name, scope) => {
      const owner = await actor(Owner, scope);
      const before = await prisma.user.findUniqueOrThrow({ where: { id: owner.userId } });

      await patchProfile(owner.authKey.key, { firstName: 'Renamed', lastName: 'Owner' }).expect(403);

      const after = await prisma.user.findUniqueOrThrow({ where: { id: owner.userId } });
      expect(after.firstName).toEqual(before.firstName);
      expect(after.lastName).toEqual(before.lastName);
      expect(after.name).toEqual(before.name);
    });

    it.each([
      ['a full-scope key', undefined],
      ['a key scoped to one unrelated permission', ['ssh-key:read']],
    ])('%s gets 403 on the default organization change and the memberships stay unchanged', async (_name, scope) => {
      const owner = await actor(Owner, scope);
      const other = await mkOrg();
      await mkMember(owner.userId, other.id, Member);
      const before = await prisma.member.findMany({
        where: { userId: owner.userId },
        select: { organizationId: true, isDefaultOrg: true },
        orderBy: { organizationId: 'asc' },
      });

      await setDefaultOrg(owner.authKey.key, other.id).expect(403);

      const after = await prisma.member.findMany({
        where: { userId: owner.userId },
        select: { organizationId: true, isDefaultOrg: true },
        orderBy: { organizationId: 'asc' },
      });
      expect(after).toEqual(before);
    });
  });

  const listZones = (key: string) => request(server).get('/api/v1/zones').set('x-api-key', key);
});
