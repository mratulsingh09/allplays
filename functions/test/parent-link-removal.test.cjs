'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildUpdatedUserParentGrants,
  createRemoveParentFromPlayerHandler
} = require('../parent-link-removal-core.cjs');
const { isEligibleTeamFeePayer } = require('../team-fees-core.cjs');

class FakeHttpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function deepClone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function createTransactionalFakeFirestore(initialDocs = {}, { failOnCommit = false } = {}) {
  const store = new Map();
  for (const [docPath, data] of Object.entries(initialDocs)) {
    store.set(docPath, deepClone(data));
  }
  const writeLog = [];

  return {
    store,
    writeLog,
    doc(docPath) {
      return { path: docPath };
    },
    async runTransaction(fn) {
      const stagedWrites = [];
      const tx = {
        async get(ref) {
          const data = store.get(ref.path);
          return {
            exists: data !== undefined,
            data: () => deepClone(data)
          };
        },
        update(ref, patch) {
          if (!store.has(ref.path)) {
            throw new Error(`Document does not exist: ${ref.path}`);
          }
          stagedWrites.push({ path: ref.path, patch: deepClone(patch) });
        }
      };

      const result = await fn(tx);
      if (failOnCommit) {
        throw new Error('Simulated Firestore transaction commit failure');
      }
      for (const write of stagedWrites) {
        const current = store.get(write.path) || {};
        store.set(write.path, { ...current, ...write.patch });
        writeLog.push(write);
      }
      return result;
    }
  };
}

test('buildUpdatedUserParentGrants table-driven revocation, sibling preservation, and parentTeamIds recomputation', () => {
  const cases = [
    {
      name: 'removes sole link and clears parentTeamIds and parentPlayerKeys',
      user: {
        parentOf: [{ teamId: 'team-1', playerId: 'player-1', playerName: 'Avery' }],
        parentTeamIds: ['team-1'],
        parentPlayerKeys: ['team-1::player-1']
      },
      teamId: 'team-1',
      playerId: 'player-1',
      expected: {
        parentOf: [],
        parentTeamIds: [],
        parentPlayerKeys: [],
        changed: true
      }
    },
    {
      name: 'preserves sibling on same team and keeps teamId in parentTeamIds',
      user: {
        parentOf: [
          { teamId: 'team-1', playerId: 'player-1' },
          { teamId: 'team-1', playerId: 'player-2' }
        ],
        parentTeamIds: ['team-1'],
        parentPlayerKeys: ['team-1::player-1', 'team-1::player-2']
      },
      teamId: 'team-1',
      playerId: 'player-1',
      expected: {
        parentOf: [{ teamId: 'team-1', playerId: 'player-2' }],
        parentTeamIds: ['team-1'],
        parentPlayerKeys: ['team-1::player-2'],
        changed: true
      }
    },
    {
      name: 'preserves other-team link and removes revoked teamId from parentTeamIds',
      user: {
        parentOf: [
          { teamId: 'team-1', playerId: 'player-1' },
          { teamId: 'team-2', playerId: 'player-9' }
        ],
        parentTeamIds: ['team-1', 'team-2'],
        parentPlayerKeys: ['team-1::player-1', 'team-2::player-9']
      },
      teamId: 'team-1',
      playerId: 'player-1',
      expected: {
        parentOf: [{ teamId: 'team-2', playerId: 'player-9' }],
        parentTeamIds: ['team-2'],
        parentPlayerKeys: ['team-2::player-9'],
        changed: true
      }
    },
    {
      name: 'removes sparse key-only parentPlayerKeys entry even when parentOf is absent',
      user: {
        parentTeamIds: ['team-1'],
        parentPlayerKeys: ['team-1::player-1']
      },
      teamId: 'team-1',
      playerId: 'player-1',
      expected: {
        parentOf: [],
        parentTeamIds: [],
        parentPlayerKeys: [],
        changed: true
      }
    },
    {
      name: 'is idempotent when the link is already absent',
      user: {
        parentOf: [{ teamId: 'team-2', playerId: 'player-9' }],
        parentTeamIds: ['team-2'],
        parentPlayerKeys: ['team-2::player-9']
      },
      teamId: 'team-1',
      playerId: 'player-1',
      expected: {
        parentOf: [{ teamId: 'team-2', playerId: 'player-9' }],
        parentTeamIds: ['team-2'],
        parentPlayerKeys: ['team-2::player-9'],
        changed: false
      }
    }
  ];

  for (const tc of cases) {
    const actual = buildUpdatedUserParentGrants(tc.user, tc.teamId, tc.playerId);
    assert.deepEqual(actual, tc.expected, tc.name);
  }
});

test('non-platform team admin atomically revokes private profile parent and user payment/player grants while preserving sibling', async () => {
  const firestore = createTransactionalFakeFirestore({
    'teams/team-1': {
      ownerId: 'owner-1',
      adminEmails: ['assistant@example.com']
    },
    'users/admin-uid': {
      isAdmin: false,
      email: 'assistant@example.com'
    },
    'teams/team-1/players/player-1': {
      name: 'Avery',
      number: '7'
    },
    'teams/team-1/players/player-1/private/profile': {
      parents: [
        { userId: 'parent-1', email: 'parent1@example.com', relation: 'Parent' },
        { userId: 'parent-2', email: 'parent2@example.com', relation: 'Parent' }
      ],
      medicalInfo: 'Peanut allergy'
    },
    'users/parent-1': {
      parentOf: [
        { teamId: 'team-1', playerId: 'player-1', playerName: 'Avery' },
        { teamId: 'team-1', playerId: 'player-2', playerName: 'Sam' }
      ],
      parentTeamIds: ['team-1'],
      parentPlayerKeys: ['team-1::player-1', 'team-1::player-2']
    }
  });

  const handler = createRemoveParentFromPlayerHandler({
    firestore,
    HttpsError: FakeHttpsError,
    nowProvider: () => '2026-12-01T00:00:00.000Z'
  });

  // Before removal, parent-1 is eligible for both player-1 and sibling player-2 fee checkout
  const team = firestore.store.get('teams/team-1');
  const recipientPlayer1 = { teamId: 'team-1', playerId: 'player-1', playerKey: 'team-1::player-1' };
  const recipientPlayer2 = { teamId: 'team-1', playerId: 'player-2', playerKey: 'team-1::player-2' };
  assert.equal(
    isEligibleTeamFeePayer({ team, user: firestore.store.get('users/parent-1'), uid: 'parent-1', recipient: recipientPlayer1 }),
    true
  );

  // Non-platform team admin invokes callable
  const res = await handler(
    { teamId: 'team-1', playerId: 'player-1', parentUserId: 'parent-1' },
    { auth: { uid: 'admin-uid', token: { email: 'assistant@example.com', email_verified: true } } }
  );

  assert.deepEqual(res, { ok: true });

  // Private profile removed parent-1 while keeping parent-2; public player doc untouched
  assert.deepEqual(
    firestore.store.get('teams/team-1/players/player-1/private/profile').parents,
    [{ userId: 'parent-2', email: 'parent2@example.com', relation: 'Parent' }]
  );
  assert.equal(firestore.store.get('teams/team-1/players/player-1').parents, undefined);

  // Post-removal: fee checkout authorization fails for removed player-1 before Stripe call, succeeds for sibling player-2
  const updatedParent = firestore.store.get('users/parent-1');
  assert.equal(
    isEligibleTeamFeePayer({ team, user: updatedParent, uid: 'parent-1', recipient: recipientPlayer1 }),
    false
  );
  assert.equal(
    isEligibleTeamFeePayer({ team, user: updatedParent, uid: 'parent-1', recipient: recipientPlayer2 }),
    true
  );

  // Idempotent second call performs no extra writes
  const writesBefore = firestore.writeLog.length;
  const second = await handler(
    { teamId: 'team-1', playerId: 'player-1', parentUserId: 'parent-1' },
    { auth: { uid: 'admin-uid', token: { email: 'assistant@example.com', email_verified: true } } }
  );
  assert.deepEqual(second, { ok: true });
  assert.equal(firestore.writeLog.length, writesBefore);
});

test('denies unrelated coaches/parents and leaves both player and user records unchanged', async () => {
  const firestore = createTransactionalFakeFirestore({
    'teams/team-1': {
      ownerId: 'owner-1',
      adminEmails: ['admin@example.com']
    },
    'users/other-coach': {
      isAdmin: false,
      email: 'other@example.com'
    },
    'teams/team-1/players/player-1/private/profile': {
      parents: [{ userId: 'parent-1', email: 'parent1@example.com' }]
    },
    'users/parent-1': {
      parentOf: [{ teamId: 'team-1', playerId: 'player-1' }],
      parentTeamIds: ['team-1'],
      parentPlayerKeys: ['team-1::player-1']
    }
  });
  const handler = createRemoveParentFromPlayerHandler({
    firestore,
    HttpsError: FakeHttpsError
  });

  await assert.rejects(
    () => handler({ teamId: 'team-1', playerId: 'player-1', parentUserId: 'parent-1' }, {}),
    (err) => err.code === 'unauthenticated'
  );
  await assert.rejects(
    () => handler(
      { teamId: 'team-1', playerId: 'player-1', parentUserId: 'parent-1' },
      { auth: { uid: 'other-coach', token: { email: 'other@example.com' } } }
    ),
    (err) => err.code === 'permission-denied'
  );

  assert.equal(firestore.writeLog.length, 0);
  assert.equal(firestore.store.get('teams/team-1/players/player-1/private/profile').parents.length, 1);
  assert.deepEqual(firestore.store.get('users/parent-1').parentPlayerKeys, ['team-1::player-1']);
});

test('transaction commit failure leaves neither player private profile nor user grants partially mutated', async () => {
  const firestore = createTransactionalFakeFirestore({
    'teams/team-1': { ownerId: 'owner-1', adminEmails: [] },
    'users/owner-1': { isAdmin: false },
    'teams/team-1/players/player-1/private/profile': {
      parents: [{ userId: 'parent-1', email: 'parent1@example.com' }]
    },
    'users/parent-1': {
      parentOf: [{ teamId: 'team-1', playerId: 'player-1' }],
      parentTeamIds: ['team-1'],
      parentPlayerKeys: ['team-1::player-1']
    }
  }, { failOnCommit: true });

  const handler = createRemoveParentFromPlayerHandler({
    firestore,
    HttpsError: FakeHttpsError
  });

  await assert.rejects(
    () => handler(
      { teamId: 'team-1', playerId: 'player-1', parentUserId: 'parent-1' },
      { auth: { uid: 'owner-1', token: { email: 'owner@example.com' } } }
    ),
    /transaction commit failure/
  );

  assert.equal(firestore.writeLog.length, 0);
  assert.deepEqual(
    firestore.store.get('teams/team-1/players/player-1/private/profile').parents,
    [{ userId: 'parent-1', email: 'parent1@example.com' }]
  );
  assert.deepEqual(firestore.store.get('users/parent-1').parentPlayerKeys, ['team-1::player-1']);
  assert.deepEqual(firestore.store.get('users/parent-1').parentTeamIds, ['team-1']);
});

test('removes canonical target grants without normalizing or manufacturing unrelated grants', () => {
  const user = {
    parentOf: [
      { teamId: 'team-1', playerId: 'player-1' },
      { teamId: 'team-1', playerId: 'player-1', duplicate: true },
      { teamId: 'other', note: 'incomplete legacy link' },
      { teamId: 'elsewhere', playerId: 'no-existing-key', metadata: ['keep'] }
    ],
    parentPlayerKeys: ['team-1::player-1', 'team-1::player-1', 'team-1::player-2', 'team-1__other'],
    parentTeamIds: ['detached', 'team-1', 'detached']
  };
  assert.deepEqual(buildUpdatedUserParentGrants(user, 'team-1', 'player-1'), {
    parentOf: user.parentOf.slice(2),
    parentPlayerKeys: user.parentPlayerKeys.slice(2),
    parentTeamIds: user.parentTeamIds,
    changed: true
  });
});

test('owner can remove duplicate aliases from a contact-only legacy record, using first populated ID', async () => {
  const path = 'teams/team-1/players/player-1';
  const other = { userId: 'different-parent', uid: 'parent-1', email: 'same@example.test' };
  const contactOnly = { email: 'same@example.test' };
  const firestore = createTransactionalFakeFirestore({
    'teams/team-1': { ownerId: 'owner' },
    [path]: { parents: [
      { uid: 'parent-1' },
      { authUid: 'parent-1' },
      { accountUserId: 'parent-1' },
      { memberUserId: 'parent-1' },
      other,
      contactOnly
    ] }
  });
  const handler = createRemoveParentFromPlayerHandler({ firestore });
  const input = { teamId: 'team-1', playerId: 'player-1', parentUserId: 'parent-1' };
  assert.deepEqual(await handler(input, { auth: { uid: 'owner' } }), { ok: true });
  assert.deepEqual(firestore.store.get(path).parents, [other, contactOnly]);
  assert.deepEqual(firestore.writeLog.map((write) => write.path), [path]);
  assert.equal(firestore.store.has('users/parent-1'), false);
  assert.equal(firestore.store.has(path + '/private/profile'), false);
});

test('rejects ambiguous IDs and invalid stored arrays without writing', async () => {
  const path = 'teams/team-1/players/player-1/private/profile';
  const firestore = createTransactionalFakeFirestore({
    'teams/team-1': { ownerId: 'owner' },
    [path]: { parents: [{ userId: 'parent-1' }] },
    'users/parent-1': { parentPlayerKeys: 'team-1::player-1' }
  });
  const handler = createRemoveParentFromPlayerHandler({ firestore });
  const input = { teamId: 'team-1', playerId: 'player-1', parentUserId: 'parent-1' };
  const context = { auth: { uid: 'owner' } };
  await assert.rejects(handler(input, {}), { code: 'unauthenticated' });
  for (const invalid of [{ teamId: 'team::1' }, { playerId: ':player' }, { parentUserId: 123 }, { playerId: '..' }]) {
    await assert.rejects(handler({ ...input, ...invalid }, context), { code: 'invalid-argument' });
  }
  await assert.rejects(handler(input, context), { code: 'failed-precondition' });
  assert.deepEqual(firestore.writeLog, []);
});

test('email-based admin and legacy owner authorization requires a verified token', async () => {
  const email = 'manager@example.test';
  for (const team of [{ ownerId: 'other', adminEmails: [email] }, { ownerEmail: email }]) {
    for (const verification of [{}, { email_verified: false }, { email_verified: true }]) {
      const targetPath = 'users/parent-1';
      const target = { parentPlayerKeys: ['team-1::player-1'] };
      const firestore = createTransactionalFakeFirestore({
        'teams/team-1': team,
        'users/manager': { email },
        [targetPath]: target
      });
      const handler = createRemoveParentFromPlayerHandler({ firestore, HttpsError: FakeHttpsError });
      const removal = handler({ teamId: 'team-1', playerId: 'player-1', parentUserId: 'parent-1' },
        { auth: { uid: 'manager', token: { email, ...verification } } });
      if (verification.email_verified) {
        assert.deepEqual(await removal, { ok: true });
        assert.equal(firestore.writeLog.length, 1);
        assert.deepEqual(firestore.store.get(targetPath).parentPlayerKeys, []);
      } else {
        await assert.rejects(removal, { code: 'permission-denied' });
        assert.deepEqual(firestore.writeLog, []);
        assert.deepEqual(firestore.store.get(targetPath), target);
      }
    }
  }
});

test('revokes legacy childId links and preserves keyless siblings through the parent fee reader', () => {
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const { normalizeStablePrincipalUid } = require('../team-discovery-core.cjs');
  const source = readFileSync(join(__dirname, '../index.js'), 'utf8');
  const start = source.indexOf('function normalizeParentFeePlayerLinks(');
  const end = source.indexOf('function getParentFeeRecipientTeamId(', start);
  const readFeeLinks = new Function('normalizeStablePrincipalUid',
    source.slice(start, end) + '\nreturn normalizeParentFeePlayerLinks;')(normalizeStablePrincipalUid);

  const removed = { teamId: 'team-1', childId: 'player-1' };
  const sibling = { teamId: 'team-1', childId: 'player-2', displayName: 'Keep me' };
  const canonical = { teamId: 'team-1', playerId: 'player-3', childId: 'player-1' };
  const key = (player) => 'team-1::' + player;
  for (const survivors of [[], [sibling], [canonical]]) {
    const user = { parentOf: [removed, ...survivors], parentTeamIds: ['team-1'], parentPlayerKeys: [] };
    assert.ok(readFeeLinks(user).some(({ playerKey }) => playerKey === key('player-1')));
    const grants = buildUpdatedUserParentGrants(user, 'team-1', 'player-1');
    assert.deepEqual(grants, {
      changed: true,
      parentOf: survivors,
      parentPlayerKeys: [],
      parentTeamIds: survivors.length ? ['team-1'] : []
    });
    assert.deepEqual(readFeeLinks(grants).map(({ playerKey }) => playerKey),
      survivors.map((entry) => key(entry.playerId || entry.childId)));
  }
});
