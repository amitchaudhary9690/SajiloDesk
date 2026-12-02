import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import {
  BusinessMembershipError,
  FirestoreBusinessMembershipStore,
} from './business-membership-store';

const DEMO_PROJECT_ID = 'demo-sajilodesk';

function assertEmulatorEnvironment(): void {
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
  if (!emulatorHost) {
    throw new Error(
      'FIRESTORE_EMULATOR_HOST is required; run this test through Firebase CLI emulators:exec.',
    );
  }
  if (!/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(emulatorHost)) {
    throw new Error('Membership emulator tests only allow a local Firestore Emulator host.');
  }
  for (const projectId of [
    process.env.GCLOUD_PROJECT,
    process.env.GOOGLE_CLOUD_PROJECT,
  ]) {
    if (projectId !== undefined && projectId !== DEMO_PROJECT_ID) {
      throw new Error(`Membership emulator tests require project ${DEMO_PROJECT_ID}.`);
    }
  }
  if (process.env.FIREBASE_CONFIG) {
    let config: unknown;
    try {
      config = JSON.parse(process.env.FIREBASE_CONFIG) as unknown;
    } catch {
      throw new Error('FIREBASE_CONFIG must be valid JSON for emulator tests.');
    }
    if (typeof config === 'object' && config !== null) {
      const projectId = Reflect.get(config, 'projectId') ?? Reflect.get(config, 'project_id');
      if (projectId !== undefined && projectId !== DEMO_PROJECT_ID) {
        throw new Error(`Membership emulator tests require project ${DEMO_PROJECT_ID}.`);
      }
    }
  }
}

assertEmulatorEnvironment();

interface EmulatorFixture {
  businessId: string;
  db: ReturnType<typeof getFirestore>;
  store: FirestoreBusinessMembershipStore;
}

async function createFixture(
  context: TestContext,
  members: Array<{ uid: string; role: string }> = [{ uid: 'owner-uid', role: 'owner' }],
): Promise<EmulatorFixture> {
  const app = initializeApp(
    { projectId: DEMO_PROJECT_ID },
    `membership-emulator-${randomUUID()}`,
  );
  const db = getFirestore(app, 'default');
  if (db.databaseId !== 'default') {
    await deleteApp(app);
    throw new Error('Membership emulator tests require the default Firestore database.');
  }

  const businessId = `membership-emulator-${randomUUID()}`;
  const businessRef = db.collection('businesses').doc(businessId);
  const memberCollection = businessRef.collection('members');
  const invitationCollection = businessRef.collection('invitations');
  const auditCollection = businessRef.collection('membershipAudit');
  await businessRef.set({ businessId, name: 'Test Business' });
  await Promise.all(members.map(({ uid, role }) =>
    memberCollection.doc(uid).set({
      uid,
      role,
      createdAt: Timestamp.now(),
    }),
  ));

  context.after(async () => {
    try {
      const [memberDocs, invitationDocs, auditDocs] = await Promise.all([
        memberCollection.get(),
        invitationCollection.get(),
        auditCollection.get(),
      ]);
      const batch = db.batch();
      for (const snapshot of [
        ...memberDocs.docs,
        ...invitationDocs.docs,
        ...auditDocs.docs,
      ]) {
        batch.delete(snapshot.ref);
      }
      batch.delete(businessRef);
      await batch.commit();
    } finally {
      await deleteApp(app);
    }
  });

  return {
    businessId,
    db,
    store: new FirestoreBusinessMembershipStore(db, DEMO_PROJECT_ID),
  };
}

function assertMembershipError(
  error: unknown,
  status: 403 | 404 | 409,
): void {
  assert.ok(error instanceof BusinessMembershipError);
  assert.equal(error.status, status);
}

test('Firestore stores only the invitation token hash and accepts a verified matching email once', async (t) => {
  const fixture = await createFixture(t);
  const invitation = await fixture.store.createInvitation(
    fixture.businessId,
    'owner-uid',
    'Member@Example.Test',
    'staff',
  );
  const invitationRef = fixture.db
    .collection('businesses')
    .doc(fixture.businessId)
    .collection('invitations')
    .doc(invitation.invitationId);
  const storedInvitation = await invitationRef.get();

  assert.equal(typeof storedInvitation.get('tokenHash'), 'string');
  assert.notEqual(storedInvitation.get('tokenHash'), invitation.token);
  assert.equal(storedInvitation.get('token'), undefined);
  const pending = await fixture.store.listPendingInvitations(fixture.businessId);
  assert.equal(pending.length, 1);
  assert.equal('tokenHash' in pending[0], false);
  assert.equal('token' in pending[0], false);

  const member = await fixture.store.acceptInvitation(
    fixture.businessId,
    invitation.invitationId,
    invitation.token,
    {
      uid: 'accepted-user-uid',
      email: 'member@example.test',
      emailVerified: true,
    },
  );
  assert.equal(member.role, 'staff');
  assert.equal(
    (await fixture.db.collection('businesses')
      .doc(fixture.businessId)
      .collection('members')
      .doc('accepted-user-uid')
      .get()).get('role'),
    'staff',
  );
  assert.equal((await invitationRef.get()).get('status'), 'accepted');
  await assert.rejects(
    fixture.store.acceptInvitation(
      fixture.businessId,
      invitation.invitationId,
      invitation.token,
      {
        uid: 'accepted-user-uid',
        email: 'member@example.test',
        emailVerified: true,
      },
    ),
    (error: unknown) => {
      assertMembershipError(error, 409);
      return true;
    },
  );
});

test('Firestore rejects mismatched, unverified, expired, and revoked invitations', async (t) => {
  const fixture = await createFixture(t);
  const mismatched = await fixture.store.createInvitation(
    fixture.businessId,
    'owner-uid',
    'expected@example.test',
    'viewer',
  );

  await assert.rejects(
    fixture.store.acceptInvitation(fixture.businessId, mismatched.invitationId, mismatched.token, {
      uid: 'other-user',
      email: 'other@example.test',
      emailVerified: true,
    }),
    (error: unknown) => {
      assertMembershipError(error, 403);
      return true;
    },
  );
  await assert.rejects(
    fixture.store.acceptInvitation(fixture.businessId, mismatched.invitationId, mismatched.token, {
      uid: 'expected-user',
      email: 'expected@example.test',
      emailVerified: false,
    }),
    (error: unknown) => {
      assertMembershipError(error, 403);
      return true;
    },
  );

  const expired = await fixture.store.createInvitation(
    fixture.businessId,
    'owner-uid',
    'expired@example.test',
    'staff',
  );
  await fixture.db.collection('businesses')
    .doc(fixture.businessId)
    .collection('invitations')
    .doc(expired.invitationId)
    .update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
  await assert.rejects(
    fixture.store.acceptInvitation(fixture.businessId, expired.invitationId, expired.token, {
      uid: 'expired-user',
      email: 'expired@example.test',
      emailVerified: true,
    }),
    (error: unknown) => {
      assertMembershipError(error, 409);
      return true;
    },
  );

  const revoked = await fixture.store.createInvitation(
    fixture.businessId,
    'owner-uid',
    'revoked@example.test',
    'viewer',
  );
  await fixture.store.revokeInvitation(
    fixture.businessId,
    revoked.invitationId,
    'owner-uid',
  );
  await assert.rejects(
    fixture.store.acceptInvitation(fixture.businessId, revoked.invitationId, revoked.token, {
      uid: 'revoked-user',
      email: 'revoked@example.test',
      emailVerified: true,
    }),
    (error: unknown) => {
      assertMembershipError(error, 409);
      return true;
    },
  );
});

test('Firestore transaction permits only one concurrent acceptance of an invitation', async (t) => {
  const fixture = await createFixture(t);
  const invitation = await fixture.store.createInvitation(
    fixture.businessId,
    'owner-uid',
    'concurrent@example.test',
    'viewer',
  );
  const accept = () => fixture.store.acceptInvitation(
    fixture.businessId,
    invitation.invitationId,
    invitation.token,
    {
      uid: 'concurrent-user',
      email: 'concurrent@example.test',
      emailVerified: true,
    },
  );

  const outcomes = await Promise.allSettled([accept(), accept()]);
  assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
  const rejected = outcomes.find((outcome) => outcome.status === 'rejected');
  assert.ok(rejected && rejected.status === 'rejected');
  assertMembershipError(rejected.reason, 409);
  const member = await fixture.db.collection('businesses')
    .doc(fixture.businessId)
    .collection('members')
    .doc('concurrent-user')
    .get();
  assert.equal(member.get('role'), 'viewer');
});

test('Firestore enforces owner-only changes and preserves the last Owner', async (t) => {
  const fixture = await createFixture(t, [
    { uid: 'owner-uid', role: 'owner' },
    { uid: 'admin-uid', role: 'admin' },
    { uid: 'staff-uid', role: 'staff' },
  ]);

  await assert.rejects(
    fixture.store.changeMemberRole(fixture.businessId, 'staff-uid', 'admin', 'admin-uid'),
    (error: unknown) => {
      assertMembershipError(error, 403);
      return true;
    },
  );
  await assert.rejects(
    fixture.store.removeMember(fixture.businessId, 'staff-uid', 'admin-uid'),
    (error: unknown) => {
      assertMembershipError(error, 403);
      return true;
    },
  );
  const changed = await fixture.store.changeMemberRole(
    fixture.businessId,
    'staff-uid',
    'admin',
    'owner-uid',
  );
  assert.equal(changed.role, 'admin');
  await assert.rejects(
    fixture.store.changeMemberRole(fixture.businessId, 'owner-uid', 'viewer', 'owner-uid'),
    (error: unknown) => {
      assertMembershipError(error, 409);
      return true;
    },
  );
  await assert.rejects(
    fixture.store.removeMember(fixture.businessId, 'owner-uid', 'owner-uid'),
    (error: unknown) => {
      assertMembershipError(error, 409);
      return true;
    },
  );
  assert.equal(
    (await fixture.db.collection('businesses')
      .doc(fixture.businessId)
      .collection('membershipAudit')
      .get()).size,
    1,
  );
});
