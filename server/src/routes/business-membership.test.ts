import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import express from 'express';
import test from 'node:test';
import { createFirebaseTokenMiddleware } from '../middleware/verify-firebase-token';
import {
  BusinessMembershipError,
  type BusinessMembershipStore,
} from '../services/business-membership-store';
import type { BusinessStore } from '../services/business-store';
import type {
  BusinessInvitation,
  BusinessMember,
  BusinessRecord,
  BusinessRole,
  BusinessWithRole,
  CreateBusinessInput,
  CreatedBusinessInvitation,
  InvitationRole,
} from '../types/business';
import { createBusinessMembershipRouter } from './business-membership';

type TestIdentity = {
  uid: string;
  email: string;
  email_verified: boolean;
};

interface StoredInvitation extends BusinessInvitation {
  token: string;
  status: 'pending' | 'accepted' | 'revoked';
}

class InMemoryMembershipStore implements BusinessStore, BusinessMembershipStore {
  readonly members = new Map<string, Map<string, BusinessMember>>();
  readonly invitations = new Map<string, StoredInvitation>();
  private nextInvitation = 0;

  addMember(businessId: string, uid: string, role: BusinessRole): void {
    let businessMembers = this.members.get(businessId);
    if (!businessMembers) {
      businessMembers = new Map();
      this.members.set(businessId, businessMembers);
    }
    businessMembers.set(uid, { uid, role, createdAt: new Date().toISOString() });
  }

  expireInvitation(invitationId: string): void {
    const invitation = [...this.invitations.values()].find(
      (candidate) => candidate.invitationId === invitationId,
    );
    assert.ok(invitation);
    invitation.expiresAt = new Date(Date.now() - 1000).toISOString();
  }

  private memberMap(businessId: string): Map<string, BusinessMember> {
    let result = this.members.get(businessId);
    if (!result) {
      result = new Map();
      this.members.set(businessId, result);
    }
    return result;
  }

  private requireRole(
    businessId: string,
    actorUid: string,
    roles: BusinessRole[],
  ): BusinessRole {
    const role = this.members.get(businessId)?.get(actorUid)?.role;
    if (!role || !roles.includes(role)) {
      throw new BusinessMembershipError('Insufficient business role.', 403);
    }
    return role;
  }

  async createBusiness(_uid: string, _input: CreateBusinessInput): Promise<BusinessRecord> {
    throw new Error('Not used by membership route tests.');
  }

  async listBusinessesForUser(_uid: string): Promise<BusinessWithRole[]> {
    return [];
  }

  async getBusiness(_businessId: string): Promise<BusinessRecord | null> {
    return null;
  }

  async getMembershipRole(businessId: string, uid: string): Promise<BusinessRole | null> {
    return this.members.get(businessId)?.get(uid)?.role ?? null;
  }

  async listMembers(businessId: string): Promise<BusinessMember[]> {
    return [...(this.members.get(businessId)?.values() ?? [])];
  }

  async createInvitation(
    businessId: string,
    actorUid: string,
    email: string,
    role: InvitationRole,
  ): Promise<CreatedBusinessInvitation> {
    this.requireRole(businessId, actorUid, ['owner', 'admin']);
    if (role !== 'staff' && role !== 'viewer') {
      throw new BusinessMembershipError('Only Staff or Viewer invitations may be created.', 403);
    }
    const now = new Date();
    const invitationId = `invitation-${++this.nextInvitation}`;
    const token = this.nextInvitation.toString(16).padStart(64, '0');
    const invitation: StoredInvitation = {
      invitationId,
      email: email.trim().toLowerCase(),
      role,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      token,
      status: 'pending',
    };
    this.invitations.set(`${businessId}:${invitationId}`, invitation);
    return {
      invitationId,
      email: invitation.email,
      role,
      createdAt: invitation.createdAt,
      expiresAt: invitation.expiresAt,
      token,
    };
  }

  async listPendingInvitations(businessId: string): Promise<BusinessInvitation[]> {
    const now = Date.now();
    return [...this.invitations.values()]
      .filter((invitation) =>
        invitation.status === 'pending' &&
        Date.parse(invitation.expiresAt) > now &&
        this.invitations.get(`${businessId}:${invitation.invitationId}`) === invitation,
      )
      .map(({ token: _token, status: _status, ...invitation }) => invitation);
  }

  async acceptInvitation(
    businessId: string,
    invitationId: string,
    token: string,
    identity: { uid: string; email: string; emailVerified: boolean },
  ): Promise<BusinessMember> {
    if (!identity.emailVerified) {
      throw new BusinessMembershipError('A verified invited email is required.', 403);
    }
    const invitation = this.invitations.get(`${businessId}:${invitationId}`);
    if (!invitation) throw new BusinessMembershipError('Invitation not found.', 404);
    if (
      invitation.token !== token ||
      invitation.email !== identity.email.trim().toLowerCase()
    ) {
      throw new BusinessMembershipError('Invitation is invalid for this account.', 403);
    }
    if (invitation.status !== 'pending') {
      throw new BusinessMembershipError('Invitation is no longer available.', 409);
    }
    if (Date.parse(invitation.expiresAt) <= Date.now()) {
      throw new BusinessMembershipError('Invitation has expired.', 409);
    }
    const members = this.memberMap(businessId);
    if (members.has(identity.uid)) {
      throw new BusinessMembershipError('This account is already a business member.', 409);
    }
    const member: BusinessMember = {
      uid: identity.uid,
      role: invitation.role,
      createdAt: new Date().toISOString(),
    };
    members.set(identity.uid, member);
    invitation.status = 'accepted';
    return member;
  }

  async revokeInvitation(
    businessId: string,
    invitationId: string,
    actorUid: string,
  ): Promise<void> {
    this.requireRole(businessId, actorUid, ['owner', 'admin']);
    const invitation = this.invitations.get(`${businessId}:${invitationId}`);
    if (!invitation) throw new BusinessMembershipError('Invitation not found.', 404);
    if (invitation.status !== 'pending') {
      throw new BusinessMembershipError('Invitation is no longer available.', 409);
    }
    invitation.status = 'revoked';
  }

  async changeMemberRole(
    businessId: string,
    targetUid: string,
    role: BusinessRole,
    actorUid: string,
  ): Promise<BusinessMember> {
    this.requireRole(businessId, actorUid, ['owner']);
    const members = this.memberMap(businessId);
    const target = members.get(targetUid);
    if (!target) throw new BusinessMembershipError('Business member not found.', 404);
    if (targetUid === actorUid && role === 'owner' && target.role !== 'owner') {
      throw new BusinessMembershipError('You cannot increase your own business role.', 403);
    }
    const ownerCount = [...members.values()].filter((member) => member.role === 'owner').length;
    if (target.role === 'owner' && role !== 'owner' && ownerCount <= 1) {
      throw new BusinessMembershipError('The last business owner cannot be demoted.', 409);
    }
    const updated = { ...target, role, updatedAt: new Date().toISOString() };
    members.set(targetUid, updated);
    return updated;
  }

  async removeMember(businessId: string, targetUid: string, actorUid: string): Promise<void> {
    this.requireRole(businessId, actorUid, ['owner']);
    const members = this.memberMap(businessId);
    const target = members.get(targetUid);
    if (!target) throw new BusinessMembershipError('Business member not found.', 404);
    const ownerCount = [...members.values()].filter((member) => member.role === 'owner').length;
    if (target.role === 'owner' && ownerCount <= 1) {
      throw new BusinessMembershipError('The last business owner cannot be removed.', 409);
    }
    members.delete(targetUid);
  }
}

interface TestServer {
  baseUrl: string;
  close: () => Promise<void>;
}

const identities: Record<string, TestIdentity> = {
  owner: { uid: 'owner-uid', email: 'owner@example.test', email_verified: true },
  admin: { uid: 'admin-uid', email: 'admin@example.test', email_verified: true },
  staff: { uid: 'staff-uid', email: 'staff@example.test', email_verified: true },
  viewer: { uid: 'viewer-uid', email: 'viewer@example.test', email_verified: true },
  invitee: { uid: 'invitee-uid', email: 'invitee@example.test', email_verified: true },
  wrongEmail: { uid: 'wrong-uid', email: 'wrong@example.test', email_verified: true },
  unverified: { uid: 'unverified-uid', email: 'invitee@example.test', email_verified: false },
};

function tokenFor(identityName: keyof typeof identities): string {
  return `header.payload.${identityName}`;
}

async function startTestServer(store: InMemoryMembershipStore): Promise<TestServer> {
  const authenticate = createFirebaseTokenMiddleware(async (token) => {
    const identityName = token.split('.').at(-1) ?? '';
    const identity = identities[identityName];
    if (!identity) throw new Error('Invalid test token.');
    return identity;
  });
  const app = express();
  app.use(express.json());
  app.use(
    '/api/businesses/:businessId',
    createBusinessMembershipRouter(store, store, authenticate),
  );
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/api/businesses`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

async function request(
  baseUrl: string,
  identityName: keyof typeof identities | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (identityName) headers.Authorization = `Bearer ${tokenFor(identityName)}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return fetch(`${baseUrl}/${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function createTestStore(): InMemoryMembershipStore {
  const store = new InMemoryMembershipStore();
  for (const [uid, role] of [
    ['owner-uid', 'owner'],
    ['admin-uid', 'admin'],
    ['staff-uid', 'staff'],
    ['viewer-uid', 'viewer'],
  ] as const) {
    store.addMember('business-one', uid, role);
  }
  store.addMember('business-two', 'other-owner', 'owner');
  return store;
}

test('all business roles can list scoped member summaries without email details', async (t) => {
  const store = createTestStore();
  const server = await startTestServer(store);
  t.after(server.close);

  for (const identityName of ['owner', 'admin', 'staff', 'viewer'] as const) {
    const response = await request(
      server.baseUrl,
      identityName,
      'GET',
      'business-one/members',
    );
    const body = await response.json() as { members: Array<Record<string, unknown>> };
    assert.equal(response.status, 200);
    assert.equal(body.members.length, 4);
    assert.equal('email' in body.members[0], false);
  }
});

test('every membership endpoint requires Firebase authentication', async (t) => {
  const store = createTestStore();
  const server = await startTestServer(store);
  t.after(server.close);
  const token = 'a'.repeat(64);
  const paths: Array<[string, string, unknown?]> = [
    ['GET', 'business-one/members'],
    ['GET', 'business-one/invitations'],
    ['POST', 'business-one/invitations', { email: 'new@example.test', role: 'viewer' }],
    ['POST', `business-one/invitations/${'i'.repeat(20)}/accept`, { token }],
    ['POST', `business-one/invitations/${'i'.repeat(20)}/revoke`, {}],
    ['PATCH', 'business-one/members/staff-uid/role', { role: 'viewer' }],
    ['DELETE', 'business-one/members/staff-uid'],
  ];

  for (const [method, path, body] of paths) {
    const response = await request(server.baseUrl, null, method, path, body);
    assert.equal(response.status, 401, `${method} ${path} should require authentication`);
  }
});

test('owners and admins may invite Staff and Viewer without returning token hashes', async (t) => {
  const store = createTestStore();
  const server = await startTestServer(store);
  t.after(server.close);

  for (const identityName of ['owner', 'admin'] as const) {
    for (const role of ['staff', 'viewer'] as const) {
      const response = await request(
        server.baseUrl,
        identityName,
        'POST',
        'business-one/invitations',
        { email: ` ${role}@Example.Test `, role },
      );
      const body = await response.json() as {
        invitation: Record<string, unknown>;
      };
      assert.equal(response.status, 201);
      assert.match(String(body.invitation.token), /^[a-f0-9]{64}$/);
      assert.equal(body.invitation.email, `${role}@example.test`);
      assert.equal('tokenHash' in body.invitation, false);
    }
  }

  const listResponse = await request(
    server.baseUrl,
    'admin',
    'GET',
    'business-one/invitations',
  );
  const listed = await listResponse.json() as {
    invitations: Array<Record<string, unknown>>;
  };
  assert.equal(listResponse.status, 200);
  assert.equal(listed.invitations.length, 4);
  assert.equal('token' in listed.invitations[0], false);
});

test('Staff and Viewer cannot create, list, or revoke invitations', async (t) => {
  const store = createTestStore();
  const server = await startTestServer(store);
  t.after(server.close);
  const invitation = await store.createInvitation(
    'business-one',
    'owner-uid',
    'invitee@example.test',
    'staff',
  );

  for (const identityName of ['staff', 'viewer'] as const) {
    const createResponse = await request(
      server.baseUrl,
      identityName,
      'POST',
      'business-one/invitations',
      { email: 'new@example.test', role: 'viewer' },
    );
    const listResponse = await request(
      server.baseUrl,
      identityName,
      'GET',
      'business-one/invitations',
    );
    const revokeResponse = await request(
      server.baseUrl,
      identityName,
      'POST',
      `business-one/invitations/${invitation.invitationId}/revoke`,
      {},
    );
    assert.equal(createResponse.status, 403);
    assert.equal(listResponse.status, 403);
    assert.equal(revokeResponse.status, 403);
  }
});

test('invitation bodies reject privileged roles and caller-supplied identity fields', async (t) => {
  const store = createTestStore();
  const server = await startTestServer(store);
  t.after(server.close);

  for (const role of ['admin', 'owner', 'unexpected']) {
    const response = await request(
      server.baseUrl,
      'owner',
      'POST',
      'business-one/invitations',
      { email: 'new@example.test', role },
    );
    assert.equal(response.status, 400);
  }
  const extraIdentity = await request(
    server.baseUrl,
    'owner',
    'POST',
    'business-one/invitations',
    { email: 'new@example.test', role: 'staff', uid: 'attacker-uid' },
  );
  assert.equal(extraIdentity.status, 400);
});

test('acceptance requires the verified Firebase email to match the invitation', async (t) => {
  const store = createTestStore();
  const server = await startTestServer(store);
  t.after(server.close);
  const invitation = await store.createInvitation(
    'business-one',
    'owner-uid',
    'invitee@example.test',
    'staff',
  );

  const mismatch = await request(
    server.baseUrl,
    'wrongEmail',
    'POST',
    `business-one/invitations/${invitation.invitationId}/accept`,
    { token: invitation.token },
  );
  const unverified = await request(
    server.baseUrl,
    'unverified',
    'POST',
    `business-one/invitations/${invitation.invitationId}/accept`,
    { token: invitation.token },
  );
  const callerSuppliedIdentity = await request(
    server.baseUrl,
    'invitee',
    'POST',
    `business-one/invitations/${invitation.invitationId}/accept`,
    { token: invitation.token, uid: 'owner-uid', email: 'owner@example.test' },
  );

  assert.equal(mismatch.status, 403);
  assert.equal(unverified.status, 403);
  assert.equal(callerSuppliedIdentity.status, 400);
  assert.equal(await store.getMembershipRole('business-one', 'wrong-uid'), null);
});

test('expired invitations cannot be accepted and can be revoked by an admin', async (t) => {
  const store = createTestStore();
  const server = await startTestServer(store);
  t.after(server.close);
  const invitation = await store.createInvitation(
    'business-one',
    'owner-uid',
    'invitee@example.test',
    'viewer',
  );
  store.expireInvitation(invitation.invitationId);

  const acceptance = await request(
    server.baseUrl,
    'invitee',
    'POST',
    `business-one/invitations/${invitation.invitationId}/accept`,
    { token: invitation.token },
  );
  const revocation = await request(
    server.baseUrl,
    'admin',
    'POST',
    `business-one/invitations/${invitation.invitationId}/revoke`,
    {},
  );
  assert.equal(acceptance.status, 409);
  assert.equal(revocation.status, 200);
  assert.equal(await store.getMembershipRole('business-one', 'invitee-uid'), null);
});

test('accepted invitations are single-use and reject replay', async (t) => {
  const store = createTestStore();
  const server = await startTestServer(store);
  t.after(server.close);
  const invitation = await store.createInvitation(
    'business-one',
    'owner-uid',
    'invitee@example.test',
    'staff',
  );
  const path = `business-one/invitations/${invitation.invitationId}/accept`;

  const first = await request(server.baseUrl, 'invitee', 'POST', path, {
    token: invitation.token,
  });
  const replay = await request(server.baseUrl, 'invitee', 'POST', path, {
    token: invitation.token,
  });
  const body = await first.json() as { member: BusinessMember };

  assert.equal(first.status, 200);
  assert.equal(replay.status, 409);
  assert.equal(body.member.uid, 'invitee-uid');
  assert.equal(body.member.role, 'staff');
});

test('only Owners may change roles or remove members, including against Admin escalation', async (t) => {
  const store = createTestStore();
  const server = await startTestServer(store);
  t.after(server.close);

  const adminRoleChange = await request(
    server.baseUrl,
    'admin',
    'PATCH',
    'business-one/members/staff-uid/role',
    { role: 'owner' },
  );
  const adminRemove = await request(
    server.baseUrl,
    'admin',
    'DELETE',
    'business-one/members/staff-uid',
  );
  const invalidRole = await request(
    server.baseUrl,
    'owner',
    'PATCH',
    'business-one/members/staff-uid/role',
    { role: 'superuser' },
  );
  const ownerChange = await request(
    server.baseUrl,
    'owner',
    'PATCH',
    'business-one/members/staff-uid/role',
    { role: 'admin' },
  );

  assert.equal(adminRoleChange.status, 403);
  assert.equal(adminRemove.status, 403);
  assert.equal(invalidRole.status, 400);
  assert.equal(ownerChange.status, 200);
  assert.equal(await store.getMembershipRole('business-one', 'staff-uid'), 'admin');
});

test('Viewer cannot change a member role through the route', async (t) => {
  const store = createTestStore();
  const server = await startTestServer(store);
  t.after(server.close);

  const response = await request(
    server.baseUrl,
    'viewer',
    'PATCH',
    'business-one/members/staff-uid/role',
    { role: 'admin' },
  );

  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), {
    success: false,
    message: 'Insufficient business role',
  });
  assert.equal(await store.getMembershipRole('business-one', 'staff-uid'), 'staff');
});

test('Viewer cannot remove a member through the route', async (t) => {
  const store = createTestStore();
  const server = await startTestServer(store);
  t.after(server.close);

  const response = await request(
    server.baseUrl,
    'viewer',
    'DELETE',
    'business-one/members/staff-uid',
  );

  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), {
    success: false,
    message: 'Insufficient business role',
  });
  assert.equal(await store.getMembershipRole('business-one', 'staff-uid'), 'staff');
});

test('the last Owner cannot demote or remove themselves', async (t) => {
  const store = createTestStore();
  store.members.get('business-one')?.delete('admin-uid');
  store.members.get('business-one')?.delete('staff-uid');
  store.members.get('business-one')?.delete('viewer-uid');
  const server = await startTestServer(store);
  t.after(server.close);

  const demote = await request(
    server.baseUrl,
    'owner',
    'PATCH',
    'business-one/members/owner-uid/role',
    { role: 'viewer' },
  );
  const remove = await request(
    server.baseUrl,
    'owner',
    'DELETE',
    'business-one/members/owner-uid',
  );

  assert.equal(demote.status, 409);
  assert.equal(remove.status, 409);
  assert.equal(await store.getMembershipRole('business-one', 'owner-uid'), 'owner');
});

test('cross-business member access and invitation acceptance are isolated', async (t) => {
  const store = createTestStore();
  const server = await startTestServer(store);
  t.after(server.close);
  const invitation = await store.createInvitation(
    'business-one',
    'owner-uid',
    'invitee@example.test',
    'viewer',
  );

  const memberList = await request(
    server.baseUrl,
    'owner',
    'GET',
    'business-two/members',
  );
  const wrongBusinessAcceptance = await request(
    server.baseUrl,
    'invitee',
    'POST',
    `business-two/invitations/${invitation.invitationId}/accept`,
    { token: invitation.token },
  );

  assert.equal(memberList.status, 403);
  assert.equal(wrongBusinessAcceptance.status, 404);
  assert.equal(await store.getMembershipRole('business-one', 'invitee-uid'), null);
  assert.equal(await store.getMembershipRole('business-two', 'invitee-uid'), null);
});

test('concurrent invitation acceptance creates at most one membership', async (t) => {
  const store = createTestStore();
  const server = await startTestServer(store);
  t.after(server.close);
  const invitation = await store.createInvitation(
    'business-one',
    'owner-uid',
    'invitee@example.test',
    'staff',
  );
  const path = `business-one/invitations/${invitation.invitationId}/accept`;
  const accept = () => request(server.baseUrl, 'invitee', 'POST', path, {
    token: invitation.token,
  });

  const responses = await Promise.all([accept(), accept()]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
  assert.equal(await store.getMembershipRole('business-one', 'invitee-uid'), 'staff');
  assert.equal(
    [...(store.members.get('business-one')?.values() ?? [])]
      .filter((member) => member.uid === 'invitee-uid').length,
    1,
  );
});

test('Staff cannot change a member role through the route', async (t) => {
  const store = createTestStore();
  const server = await startTestServer(store);
  t.after(server.close);

  const response = await request(
    server.baseUrl,
    'staff',
    'PATCH',
    'business-one/members/admin-uid/role',
    { role: 'owner' },
  );

  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), {
    success: false,
    message: 'Insufficient business role',
  });
  assert.equal(await store.getMembershipRole('business-one', 'admin-uid'), 'admin');
});

test('Staff cannot remove a member through the route', async (t) => {
  const store = createTestStore();
  const server = await startTestServer(store);
  t.after(server.close);

  const response = await request(
    server.baseUrl,
    'staff',
    'DELETE',
    'business-one/members/viewer-uid',
  );

  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), {
    success: false,
    message: 'Insufficient business role',
  });
  assert.equal(await store.getMembershipRole('business-one', 'viewer-uid'), 'viewer');
});
