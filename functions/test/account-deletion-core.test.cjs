'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const {
  ACCOUNT_REGISTRATION_SCRUB_BATCH_SIZE,
  ACCOUNT_REGISTRATION_SCRUB_PAGE_SIZE,
  buildChatConversationAccountScrubPlan,
  buildDeletionAuditId,
  buildRegistrationAccountScrubPlan,
  buildRosterParentScrubPlan,
  buildTeamAccountGrantScrubPlan,
  classifyAccountStoragePaths,
  collectAccountRosterScopes,
  collectAccountTeamIds,
  collectAccountMediaStoragePaths,
  createAccountDeletionRequestHandler,
  deleteAccountQueryPages,
  deleteAccountMediaStoragePages,
  extractAccountProfileStoragePath,
  getAccountEmailQueryCandidates,
  getCurrentEnabledAuthEmail,
  getAccountTeamPermissionQueryFields,
  getLegacyUnscopedProfilePhotoPaths,
  getAccountDeletionCollectionQueries,
  getAccountDeletionCollectionGroupQueries,
  shouldProcessAccountDeletionRequest,
  normalizeConfirmation,
  scrubAccountRegistrationPages
} = require('../account-deletion-core.cjs');

const { Timestamp } = require('firebase-admin/firestore');

const recentAuthTime = Math.floor(Date.now() / 1000);

class HttpsError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

test('normalizes explicit account deletion confirmation', () => {
  assert.equal(normalizeConfirmation(' delete '), 'DELETE');
  assert.equal(buildDeletionAuditId('user-1').length, 64);
});

test('uses only a current enabled Auth email for legacy ownership checks', () => {
  assert.equal(getCurrentEnabledAuthEmail({ email: ' Current@Example.com ', disabled: false }), 'Current@Example.com');
  assert.equal(getCurrentEnabledAuthEmail({ email: 'disabled@example.com', disabled: true }), '');
  assert.equal(getCurrentEnabledAuthEmail(null), '');
});

test('processes new and retried queued deletion requests only once', () => {
  const snapshot = (status, exists = true, requestedAt = new Timestamp(100, 123000)) => ({
    exists,
    createTime: new Timestamp(99, 0),
    ref: { path: 'accountDeletionRequests/user-1' },
    data: () => ({ uid: 'user-1', status, requestedAt })
  });

  assert.equal(shouldProcessAccountDeletionRequest(snapshot('', false), snapshot('queued')), true);
  assert.equal(shouldProcessAccountDeletionRequest(snapshot('failed'), snapshot('queued')), true);
  assert.equal(shouldProcessAccountDeletionRequest(snapshot('queued'), snapshot('processing')), false);
  assert.equal(shouldProcessAccountDeletionRequest(snapshot('queued'), snapshot('queued')), false);
  assert.equal(shouldProcessAccountDeletionRequest(snapshot('queued'), snapshot('queued', true, new Timestamp(100, 124000))), true);
  for (const malformed of [null, new Date(100000), { seconds: 100, nanoseconds: 124000 }]) {
    assert.equal(shouldProcessAccountDeletionRequest(snapshot('processing'), snapshot('queued', true, malformed)), false);
  }
  assert.equal(shouldProcessAccountDeletionRequest(snapshot('failed'), snapshot('', false)), false);
});

test('extracts only account profile photo paths from Firebase Storage URLs', () => {
  assert.equal(
    extractAccountProfileStoragePath(
      'https://firebasestorage.googleapis.com/v0/b/allplays.appspot.com/o/user-photos%2F171234_photo.jpg?alt=media',
      'user-1'
    ),
    ''
  );
  assert.equal(
    extractAccountProfileStoragePath(
      'https://storage.googleapis.com/allplays.appspot.com/user-photos/user-1/photo.jpg',
      'user-1'
    ),
    'user-photos/user-1/photo.jpg'
  );
  assert.equal(
    extractAccountProfileStoragePath(
      'https://firebasestorage.googleapis.com/v0/b/allplays.appspot.com/o/user-photos%2Fother-user%2Fphoto.jpg',
      'user-1'
    ),
    ''
  );
  assert.equal(extractAccountProfileStoragePath('https://example.com/photo.jpg', 'user-1'), '');
});

test('blocks only legacy unscoped profile photo paths for trusted migration', () => {
  assert.deepEqual(getLegacyUnscopedProfilePhotoPaths([
    'https://firebasestorage.googleapis.com/v0/b/images/o/user-photos%2F171234_photo.jpg?alt=media',
    'https://storage.googleapis.com/images/user-photos/user-1/photo.jpg',
    'https://example.com/photo.jpg'
  ]), ['user-photos/171234_photo.jpg']);
});

test('collects canonical roster scopes without accepting injected document paths', () => {
  assert.deepEqual(collectAccountRosterScopes({
    parentTeamIds: ['team-1', 'bad/team'],
    parentOf: [{ teamId: 'team-2', playerId: 'player-2' }],
    parentPlayerKeys: ['team-3::player-3', 'bad/team::player-4']
  }), {
    playerPaths: [
      'teams/team-2/players/player-2',
      'teams/team-3/players/player-3'
    ],
    teamIds: ['team-1', 'team-2', 'team-3']
  });
});

test('scrubs deleted parent identities and their associated roster contact fields', () => {
  assert.deepEqual(buildRosterParentScrubPlan({
    parents: [
      { userId: 'deleted-parent', email: 'deleted@example.com' },
      { accountUserId: 'remaining-parent', email: 'remaining@example.com' }
    ],
    contacts: [
      { email: 'DELETED@example.com', name: 'Deleted Parent' },
      { email: 'remaining@example.com', name: 'Remaining Parent' }
    ],
    guardians: [
      { guardianUserId: 'deleted-parent', email: 'deleted@example.com' },
      { userId: 'remaining-parent', email: 'remaining@example.com' }
    ],
    familyContacts: [
      { phone: '(555) 111-2222', name: 'Deleted Parent' },
      { phone: '(555) 333-4444', name: 'Remaining Parent' }
    ],
    parentUserId: 'deleted-parent',
    parentEmail: 'deleted@example.com',
    parentName: 'Deleted Parent',
    guardianUserId: 'remaining-parent'
  }, { uid: 'deleted-parent', email: 'deleted@example.com', phone: '555-111-2222' }), {
    changed: true,
    contacts: [{ email: 'remaining@example.com', name: 'Remaining Parent' }],
    contactsChanged: true,
    familyContacts: [{ phone: '(555) 333-4444', name: 'Remaining Parent' }],
    familyContactsChanged: true,
    guardians: [{ userId: 'remaining-parent', email: 'remaining@example.com' }],
    guardiansChanged: true,
    parents: [{ accountUserId: 'remaining-parent', email: 'remaining@example.com' }],
    parentsChanged: true,
    fieldsToDelete: [
      'parentUserId',
      'parentEmail',
      'parentName',
      'parentPhone',
      'parentRelation'
    ]
  });
});

test('preserves caregivers who share a phone number but have a different stable identity', () => {
  const plan = buildRosterParentScrubPlan({
    parents: [
      { userId: 'deleted-parent', email: 'deleted@example.com', phone: '555-111-2222' },
      { userId: 'remaining-parent', email: 'remaining@example.com', phone: '555-111-2222' }
    ],
    guardians: [
      { email: 'deleted@example.com', phone: '555-111-2222' },
      { email: 'remaining@example.com', phone: '555-111-2222' }
    ],
    familyContacts: [
      { phone: '555-111-2222', name: 'Phone-only deleted contact' }
    ]
  }, { uid: 'deleted-parent', email: 'deleted@example.com', phone: '555-111-2222' });

  assert.deepEqual(plan.parents, [
    { userId: 'remaining-parent', email: 'remaining@example.com', phone: '555-111-2222' }
  ]);
  assert.deepEqual(plan.guardians, [
    { email: 'remaining@example.com', phone: '555-111-2222' }
  ]);
  assert.deepEqual(plan.familyContacts, []);
});

test('scrubs reusable email and uid grants from team authorization fields', () => {
  assert.deepEqual(collectAccountTeamIds({
    coachOf: ['team-1', 'bad/team'],
    parentTeamIds: ['team-2'],
    teamMediaUploadTeamIds: ['team-3']
  }), ['team-1', 'team-2', 'team-3']);
  assert.ok(getAccountEmailQueryCandidates('Coach@Example.com').includes(' coach@example.com '));
  assert.deepEqual(getAccountTeamPermissionQueryFields(), [
    'teamPermissions.scorekeeping.memberIds',
    'teamPermissions.streaming.memberIds',
    'teamPermissions.videography.memberIds',
    'teamPermissions.teamMediaManagement.memberIds'
  ]);
  assert.deepEqual(buildTeamAccountGrantScrubPlan({
    active: false,
    ownerId: 'deleted-user',
    ownerEmail: 'Coach@Example.com',
    adminEmails: ['coach@example.com', 'remaining@example.com'],
    streamVolunteerEmails: [' COACH@example.com ', 'streamer@example.com'],
    staffIds: ['deleted-user', 'remaining-user'],
    coaches: [
      { userId: 'deleted-user', email: 'coach@example.com' },
      { userId: 'remaining-user', email: 'remaining@example.com' }
    ],
    teamPermissions: {
      scorekeeping: { mode: 'selected', memberIds: ['deleted-user', 'remaining-user'] },
      streaming: { mode: 'all_confirmed', memberIds: [] }
    }
  }, { uid: 'deleted-user', email: 'coach@example.com' }), {
    changed: true,
    update: {
      adminEmails: ['remaining@example.com'],
      streamVolunteerEmails: ['streamer@example.com'],
      staffIds: ['remaining-user'],
      coaches: [{ userId: 'remaining-user', email: 'remaining@example.com' }],
      teamPermissions: {
        scorekeeping: { mode: 'selected', memberIds: ['remaining-user'] },
        streaming: { mode: 'all_confirmed', memberIds: [] }
      }
    },
    fieldsToDelete: ['ownerId', 'ownerEmail', 'ownerEmailLower']
  });
});

test('canonical ownership prevents a stale owner alias from scrubbing the current owner', () => {
  assert.deepEqual(buildTeamAccountGrantScrubPlan({
    ownerId: 'current-owner',
    ownerEmail: 'current@example.com',
    ownerEmailLower: 'former@example.com',
    adminEmails: ['former@example.com', 'remaining@example.com']
  }, { uid: 'former-owner', email: 'former@example.com' }), {
    changed: true,
    update: { adminEmails: ['remaining@example.com'] },
    fieldsToDelete: []
  });
});

test('conflicting legacy owner aliases cannot trigger ownership scrubbing', () => {
  assert.deepEqual(buildTeamAccountGrantScrubPlan({
    ownerEmail: 'current@example.com',
    ownerEmailLower: 'former@example.com',
    adminEmails: []
  }, { uid: 'former-owner', email: 'former@example.com' }), {
    changed: false,
    update: {},
    fieldsToDelete: []
  });
});

test('scrubs deleted account identifiers from shared chat conversations', () => {
  assert.deepEqual(buildChatConversationAccountScrubPlan({
    type: 'direct',
    participantIds: ['user:deleted-user', 'email:deleted@example.com', 'user:remaining-user'],
    directUserIds: ['deleted-user', 'remaining-user'],
    mutedBy: ['deleted-user', 'remaining-user'],
    friendshipId: 'deleted-user__remaining-user',
    initiatedBy: 'deleted-user'
  }, { uid: 'deleted-user', email: 'Deleted@Example.com' }), {
    changed: true,
    update: {
      participantIds: ['user:remaining-user'],
      directUserIds: ['remaining-user'],
      mutedBy: ['remaining-user']
    },
    fieldsToDelete: ['initiatedBy', 'friendshipId']
  });
});

test('anonymizes account-linked registrations without deleting team records', () => {
  assert.deepEqual(buildRegistrationAccountScrubPlan({
    submittedByUserId: 'deleted-user',
    submittedByEmail: 'deleted@example.com',
    guardian: {
      name: 'Deleted Parent',
      email: 'DELETED@example.com',
      phone: '(555) 111-2222'
    },
    guardians: [
      { email: 'deleted@example.com', name: 'Deleted Parent' },
      { email: 'remaining@example.com', name: 'Remaining Parent' }
    ],
    status: 'enrolled',
    paymentStatus: 'paid'
  }, { uid: 'deleted-user', email: 'deleted@example.com' }), {
    changed: true,
    update: {
      guardian: { redacted: true },
      guardians: [{ email: 'remaining@example.com', name: 'Remaining Parent' }]
    },
    fieldsToDelete: [
      'submittedByUserId',
      'submittedBy',
      'submittedByUid',
      'submittedByEmail',
      'submittedByName'
    ]
  });
});

function createRegistrationScrubHarness(seed, { failOnceAtCommit = 0 } = {}) {
  const documents = new Map(Object.entries(seed).map(([path, data]) => [path, structuredClone(data)]));
  const deleteField = Object.freeze({ deleteField: true });
  const queryLimits = [];
  const batchSizes = [];
  let activeReads = 0;
  let peakConcurrentReads = 0;
  let commitCount = 0;
  let pendingFailureCommit = failOnceAtCommit;

  const getField = (data, field) => field.split('.').reduce((value, part) => value?.[part], data);
  const applyUpdate = (data, update) => {
    Object.entries(update).forEach(([field, value]) => {
      if (value === deleteField) delete data[field];
      else data[field] = structuredClone(value);
    });
  };
  const createQuery = (field, value) => ({
    limit(pageSize) {
      queryLimits.push({ field, pageSize });
      return {
        async get() {
          activeReads += 1;
          peakConcurrentReads = Math.max(peakConcurrentReads, activeReads);
          await new Promise((resolve) => setImmediate(resolve));
          const docs = [...documents.entries()]
            .filter(([, data]) => getField(data, field) === value)
            .sort(([left], [right]) => left.localeCompare(right))
            .slice(0, pageSize)
            .map(([path, data]) => ({
              ref: { path },
              data: () => structuredClone(data)
            }));
          activeReads -= 1;
          return { docs, empty: docs.length === 0 };
        }
      };
    }
  });

  return {
    batchSizes,
    deleteField,
    documents,
    firestore: {
      batch() {
        const writes = [];
        return {
          update(ref, update) {
            writes.push({ ref, update });
          },
          async commit() {
            commitCount += 1;
            batchSizes.push(writes.length);
            if (commitCount === pendingFailureCommit) {
              pendingFailureCommit = 0;
              throw new Error('injected registration batch failure');
            }
            writes.forEach(({ ref, update }) => applyUpdate(documents.get(ref.path), update));
          }
        };
      }
    },
    get peakConcurrentReads() {
      return peakConcurrentReads;
    },
    queries: [
      createQuery('submittedByUserId', 'deleted-user'),
      createQuery('guardian.email', 'deleted@example.com'),
      createQuery('guardian.guardianEmail', 'deleted@example.com'),
      createQuery('guardianEmail', 'deleted@example.com')
    ],
    queryLimits
  };
}

test('scrubs registration identity queries sequentially in bounded pages and batches', async () => {
  assert.equal(ACCOUNT_REGISTRATION_SCRUB_PAGE_SIZE, 200);
  assert.equal(ACCOUNT_REGISTRATION_SCRUB_BATCH_SIZE, 200);
  const submittedRegistrations = Object.fromEntries(Array.from({ length: 7 }, (_, index) => [
    `teams/team-1/registrationForms/form-1/registrations/submitted-${index}`,
    {
      submittedByUserId: 'deleted-user',
      submittedByEmail: 'deleted@example.com',
      guardian: index === 0 ? { email: 'deleted@example.com', name: 'Deleted Parent' } : undefined,
      status: 'enrolled',
      paymentStatus: 'paid'
    }
  ]));
  const harness = createRegistrationScrubHarness({
    ...submittedRegistrations,
    'teams/team-2/registrationForms/form-2/registrations/guardian-nested': {
      guardian: { guardianEmail: 'deleted@example.com', name: 'Deleted Parent' },
      status: 'waitlisted'
    },
    'teams/team-3/registrationForms/form-3/registrations/guardian-top-level': {
      guardianEmail: 'deleted@example.com',
      guardianName: 'Deleted Parent',
      paymentStatus: 'paid'
    },
    'teams/team-4/registrationForms/form-4/registrations/unrelated': {
      submittedByUserId: 'remaining-user',
      guardian: { email: 'remaining@example.com' },
      status: 'enrolled'
    }
  });

  const result = await scrubAccountRegistrationPages({
    firestore: harness.firestore,
    queries: harness.queries,
    accountIdentity: { uid: 'deleted-user', email: 'deleted@example.com' },
    deleteFieldValue: () => harness.deleteField,
    updatedAt: 'scrubbed-at',
    pageSize: 2,
    batchSize: 2
  });

  assert.deepEqual(result, { documentsUpdated: 9, pagesRead: 6 });
  assert.equal(harness.peakConcurrentReads, 1);
  assert.ok(harness.queryLimits.length >= 7);
  assert.ok(harness.queryLimits.every(({ pageSize }) => pageSize === 2));
  assert.ok(harness.batchSizes.every((size) => size <= 2));
  assert.equal(harness.documents.get(
    'teams/team-1/registrationForms/form-1/registrations/submitted-0'
  ).guardian.redacted, true);
  assert.equal(harness.documents.get(
    'teams/team-3/registrationForms/form-3/registrations/guardian-top-level'
  ).guardianEmail, undefined);
  assert.deepEqual(harness.documents.get(
    'teams/team-4/registrationForms/form-4/registrations/unrelated'
  ), {
    submittedByUserId: 'remaining-user',
    guardian: { email: 'remaining@example.com' },
    status: 'enrolled'
  });

  const retry = await scrubAccountRegistrationPages({
    firestore: harness.firestore,
    queries: harness.queries,
    accountIdentity: { uid: 'deleted-user', email: 'deleted@example.com' },
    deleteFieldValue: () => harness.deleteField,
    updatedAt: 'retry-at',
    pageSize: 2,
    batchSize: 2
  });
  assert.deepEqual(retry, { documentsUpdated: 0, pagesRead: 0 });
});

test('registration scrubbing resumes safely after a partially completed page sequence', async () => {
  const harness = createRegistrationScrubHarness(Object.fromEntries(Array.from({ length: 5 }, (_, index) => [
    `teams/team-1/registrationForms/form-1/registrations/registration-${index}`,
    { submittedByUserId: 'deleted-user', status: 'enrolled' }
  ])), { failOnceAtCommit: 2 });
  const scrub = () => scrubAccountRegistrationPages({
    firestore: harness.firestore,
    queries: harness.queries,
    accountIdentity: { uid: 'deleted-user', email: 'deleted@example.com' },
    deleteFieldValue: () => harness.deleteField,
    updatedAt: 'scrubbed-at',
    pageSize: 2,
    batchSize: 2
  });

  await assert.rejects(scrub(), /injected registration batch failure/);
  assert.equal([...harness.documents.values()].filter((data) => data.submittedByUserId).length, 3);
  assert.deepEqual(await scrub(), { documentsUpdated: 3, pagesRead: 2 });
  assert.equal([...harness.documents.values()].some((data) => data.submittedByUserId), false);
});

test('routes account media cleanup to the primary and legacy image buckets', () => {
  const paths = classifyAccountStoragePaths('user-1', [
    'primary://athlete-profile-media/user-1/player-1/photo.jpg',
    'athlete-profile-media/user-1/player-1/legacy.jpg',
    'primary://athlete-profile-media/other-user/player-2/not-ours.jpg',
    'team-media/team-1/folder-1/user-1/file.jpg',
    'primary://team-media/team-2/folder-2/user-1/photo.jpg',
    'team-media/team-1/folder-1/other-user/not-ours.jpg',
    'stat-sheets/team-chat/team-1/team/user-1/chat.jpg',
    'https://firebasestorage.googleapis.com/v0/b/images/o/stat-sheets%2Fteam-chat%2Fteam-1%2Fteam%2Fuser-1%2Fsocial.jpg?alt=media',
    'stat-sheets/team-chat/team-1/team/other-user/not-ours.jpg',
    'stat-sheets/team-chat/team-1/user-1/legacy-chat.jpg',
    'stat-sheets/team-chat/team-1/other-user/legacy-not-ours.jpg'
  ], [
    'https://firebasestorage.googleapis.com/v0/b/game-flow-img.firebasestorage.app/o/user-photos%2F171234_photo.jpg?alt=media'
  ]);

  assert.deepEqual(paths.primaryPaths, [
    'athlete-profile-media/user-1/player-1/photo.jpg',
    'team-media/team-1/folder-1/user-1/file.jpg',
    'team-media/team-2/folder-2/user-1/photo.jpg',
    'stat-sheets/team-chat/team-1/team/user-1/chat.jpg',
    'stat-sheets/team-chat/team-1/team/user-1/social.jpg',
    'stat-sheets/team-chat/team-1/user-1/legacy-chat.jpg'
  ]);
  assert.deepEqual(paths.imagePaths, ['athlete-profile-media/user-1/player-1/legacy.jpg']);
});

test('collects current and legacy storage fields from account-owned media records', () => {
  assert.deepEqual(collectAccountMediaStoragePaths([
    {
      storagePath: 'team-media/team-1/folder-1/user-1/file.jpg',
      attachments: [
        { path: 'stat-sheets/team-chat/team-1/team/user-1/chat.jpg' },
        { storagePath: 'stat-sheets/team-chat/team-1/team/user-1/clip.mp4' }
      ],
      media: [{
        url: 'https://firebasestorage.googleapis.com/v0/b/images/o/stat-sheets%2Fteam-chat%2Fteam-1%2Fteam%2Fuser-1%2Fsocial.jpg?alt=media'
      }]
    },
    { imagePath: 'athlete-profile-media/user-1/player-1/photo.jpg' }
  ]), [
    'team-media/team-1/folder-1/user-1/file.jpg',
    'stat-sheets/team-chat/team-1/team/user-1/chat.jpg',
    'stat-sheets/team-chat/team-1/team/user-1/clip.mp4',
    'https://firebasestorage.googleapis.com/v0/b/images/o/stat-sheets%2Fteam-chat%2Fteam-1%2Fteam%2Fuser-1%2Fsocial.jpg?alt=media',
    'athlete-profile-media/user-1/player-1/photo.jpg'
  ]);
});

test('pages account media cleanup with deterministic cursors and bounded storage deletes', async () => {
  const documentIdField = Symbol('document-id');
  const records = Array.from({ length: 501 }, (_, index) => ({
    id: `media-${String(index).padStart(3, '0')}`,
    data: () => ({
      storagePath: `team-media/team-1/folder-1/user-1/file-${index}.jpg`,
      attachments: [
        { path: `team-media/team-1/folder-1/user-1/file-${index}.jpg` },
        { path: `team-media/team-1/folder-1/other-user/unrelated-${index}.jpg` }
      ],
      imagePath: index === 0 ? 'athlete-profile-media/user-1/player-1/photo.jpg' : ''
    })
  }));
  const queryState = {
    cursors: [],
    limits: [],
    orderFields: [],
    pageReads: 0
  };
  const createQuery = (cursor = null, pageLimit = null) => ({
    orderBy(field) {
      queryState.orderFields.push(field);
      return createQuery(cursor, pageLimit);
    },
    limit(limit) {
      queryState.limits.push(limit);
      return createQuery(cursor, limit);
    },
    startAfter(document) {
      queryState.cursors.push(document.id);
      return createQuery(document, pageLimit);
    },
    async get() {
      queryState.pageReads += 1;
      const startIndex = cursor ? records.findIndex((record) => record.id === cursor.id) + 1 : 0;
      const docs = records.slice(startIndex, startIndex + pageLimit);
      return { docs, empty: docs.length === 0 };
    }
  });

  let activeDeletes = 0;
  let maximumActiveDeletes = 0;
  const deletedPrimaryPaths = [];
  const deletedImagePaths = [];
  const createBucket = (deletedPaths) => ({
    file: (storagePath) => ({
      delete: async (options) => {
        assert.deepEqual(options, { ignoreNotFound: true });
        activeDeletes += 1;
        maximumActiveDeletes = Math.max(maximumActiveDeletes, activeDeletes);
        await new Promise((resolve) => setImmediate(resolve));
        activeDeletes -= 1;
        deletedPaths.push(storagePath);
      }
    })
  });

  const result = await deleteAccountMediaStoragePages({
    uid: 'user-1',
    queries: [createQuery()],
    primaryBucket: createBucket(deletedPrimaryPaths),
    imageBucket: createBucket(deletedImagePaths),
    documentIdField,
    pageSize: 250,
    maxConcurrentDeletes: 7
  });

  assert.deepEqual(result, { documentsProcessed: 501, pagesRead: 3 });
  assert.equal(queryState.pageReads, 3);
  assert.deepEqual(queryState.limits, [250, 250, 250]);
  assert.deepEqual(queryState.cursors, ['media-249', 'media-499']);
  assert.deepEqual(queryState.orderFields, [documentIdField, documentIdField, documentIdField]);
  assert.equal(maximumActiveDeletes, 7);
  assert.equal(new Set(deletedPrimaryPaths).size, 501);
  assert.equal(deletedPrimaryPaths.length, 501);
  assert.deepEqual(deletedImagePaths, ['athlete-profile-media/user-1/player-1/photo.jpg']);
  assert.ok(deletedPrimaryPaths.every((path) => path.includes('/user-1/')));
});

test('deletes both account profile URL sources during paginated media cleanup', async () => {
  const deletedImagePaths = [];
  const imageBucket = {
    file: (storagePath) => ({
      delete: async (options) => {
        assert.deepEqual(options, { ignoreNotFound: true });
        deletedImagePaths.push(storagePath);
      }
    })
  };

  const result = await deleteAccountMediaStoragePages({
    uid: 'user-1',
    queries: [],
    profilePhotoUrls: [
      'https://firebasestorage.googleapis.com/v0/b/game-flow-img.firebasestorage.app/o/user-photos%2Fuser-1%2Ffirestore-profile.jpg?alt=media',
      'https://firebasestorage.googleapis.com/v0/b/game-flow-img.firebasestorage.app/o/user-photos%2Fuser-1%2Fauth-profile.jpg?alt=media'
    ],
    primaryBucket: { file: () => ({ delete: async () => {} }) },
    imageBucket,
    documentIdField: 'document-id'
  });

  assert.deepEqual(result, { documentsProcessed: 0, pagesRead: 0 });
  assert.deepEqual(deletedImagePaths, [
    'user-photos/user-1/firestore-profile.jpg',
    'user-photos/user-1/auth-profile.jpg'
  ]);
});

test('treats missing account media objects as idempotent during retry cleanup', async () => {
  const documents = [{
    id: 'media-1',
    data: () => ({
      storagePath: 'team-media/team-1/folder-1/user-1/already-deleted.jpg',
      attachments: [{ path: 'team-media/team-1/folder-1/user-1/remaining.jpg' }]
    })
  }];
  const deletedPaths = [];
  const query = {
    orderBy: () => ({
      limit: () => ({
        get: async () => ({ docs: documents, empty: false })
      })
    })
  };
  const primaryBucket = {
    file: (storagePath) => ({
      delete: async () => {
        if (storagePath.endsWith('already-deleted.jpg')) {
          const error = new Error('Object not found');
          error.code = 404;
          throw error;
        }
        deletedPaths.push(storagePath);
      }
    })
  };

  const result = await deleteAccountMediaStoragePages({
    uid: 'user-1',
    queries: [query],
    primaryBucket,
    imageBucket: { file: () => ({ delete: async () => {} }) },
    documentIdField: 'document-id',
    pageSize: 250,
    maxConcurrentDeletes: 2
  });

  assert.deepEqual(result, { documentsProcessed: 1, pagesRead: 1 });
  assert.deepEqual(deletedPaths, ['team-media/team-1/folder-1/user-1/remaining.jpg']);
});

test('deletes account-owned share links and invite records', () => {
  const queries = getAccountDeletionCollectionQueries();
  assert.ok(queries.some(([collection, field]) => collection === 'socialReports' && field === 'reporterId'));
  assert.ok(!queries.some(([collection]) => collection === 'socialPostReports'));
  assert.ok(queries.some(([collection, field, operator]) =>
    collection === 'publicOpportunities' && field === 'authorId' && operator === '=='));
  assert.ok(queries.some(([collection, field, operator]) =>
    collection === 'opportunityInquiries' && field === 'participantIds' && operator === 'array-contains'));
  assert.ok(queries.some(([collection, field, operator]) =>
    collection === 'opportunityInquiries' && field === 'recipientUserIds' && operator === 'array-contains'));
  assert.ok(queries.some(([collection, field]) => collection === 'familyShareTokens' && field === 'ownerUserId'));
  assert.ok(queries.some(([collection, field]) => collection === 'accessCodes' && field === 'generatedBy'));
  assert.ok(queries.some(([collection, field]) => collection === 'accessCodes' && field === 'usedBy'));
});

test('keeps private calendar credentials out of generic account query deletion', () => {
  assert.deepEqual(getAccountDeletionCollectionGroupQueries(), [
    ['messages', 'authorId'],
    ['chatMessages', 'senderId'],
    ['chat', 'senderId'],
    ['comments', 'authorId'],
    ['reactions', 'userId'],
    ['reactions', 'senderId'],
    ['rsvps', 'userId'],
    ['rideOffers', 'driverUserId'],
    ['rideRequests', 'parentUserId'],
    ['media', 'uploadedBy'],
    ['mediaItems', 'uploadedBy'],
    ['membershipRequests', 'requesterUserId'],
    ['notificationTargets', 'uid'],
    ['notificationRecipients', 'uid']
  ]);
});

function createCollectionGroupDeletionHarness(seed, {
  failOnceAtPath = '',
  yieldDeletes = false
} = {}) {
  const documents = new Map(Object.entries(seed));
  const deleteAttempts = [];
  const queryLimits = [];
  let activeDeletes = 0;
  let peakConcurrentDeletes = 0;
  let pendingFailurePath = failOnceAtPath;

  const matchesCollectionGroup = (path, collectionGroup) => {
    const parts = path.split('/');
    return parts.some((part, index) => index % 2 === 0 && part === collectionGroup);
  };

  const firestore = {
    collectionGroup(collectionGroup) {
      return {
        where(field, operator, value) {
          assert.equal(operator, '==');
          return {
            limit(pageSize) {
              queryLimits.push({ collectionGroup, field, pageSize });
              return {
                async get() {
                  const docs = [...documents.entries()]
                    .filter(([path, data]) => (
                      matchesCollectionGroup(path, collectionGroup) && data?.[field] === value
                    ))
                    .sort(([left], [right]) => left.localeCompare(right))
                    .slice(0, pageSize)
                    .map(([path, data]) => ({
                      ref: { path },
                      data: () => structuredClone(data)
                    }));
                  return { docs, empty: docs.length === 0 };
                }
              };
            }
          };
        }
      };
    },
    async recursiveDelete(ref) {
      deleteAttempts.push(ref.path);
      activeDeletes += 1;
      peakConcurrentDeletes = Math.max(peakConcurrentDeletes, activeDeletes);
      try {
        if (yieldDeletes) await new Promise((resolve) => setImmediate(resolve));
        if (ref.path === pendingFailurePath) {
          pendingFailurePath = '';
          throw new Error('injected recursive delete failure');
        }
        for (const path of [...documents.keys()]) {
          if (path === ref.path || path.startsWith(`${ref.path}/`)) documents.delete(path);
        }
      } finally {
        activeDeletes -= 1;
      }
    }
  };

  return {
    deleteAttempts,
    documents,
    firestore,
    get peakConcurrentDeletes() {
      return peakConcurrentDeletes;
    },
    queryLimits
  };
}

test('deletes every Diamond live engagement document owned by the account across scopes', async () => {
  const deletedUid = 'deleted-user';
  const diamondChat = {
    schemaVersion: 1,
    trackingEngine: 'diamond-v2',
    teamId: 'team-1',
    gameId: 'game-1',
    instanceId: 'instance-1',
    text: 'Personal message',
    senderId: deletedUid,
    senderName: 'Deleted Fan',
    senderPhotoUrl: 'https://allplays.ai/deleted-fan.jpg',
    isAnonymous: false,
    createdAt: 'timestamp'
  };
  const paginatedDiamondChats = Object.fromEntries(Array.from({ length: 251 }, (_, index) => [
    `teams/team-page/games/game-page/diamondLiveGenerations/instance-page/chat/chat-${String(index).padStart(3, '0')}`,
    {
      ...diamondChat,
      teamId: 'team-page',
      gameId: 'game-page',
      instanceId: 'instance-page',
      text: `Personal message ${String(index)}`
    }
  ]));
  const seed = {
    ...paginatedDiamondChats,
    'teams/team-1/games/game-1/diamondLiveGenerations/instance-1/chat/chat-1': diamondChat,
    'teams/team-2/games/game-2/diamondLiveGenerations/instance-2/chat/chat-2': {
      ...diamondChat,
      teamId: 'team-2',
      gameId: 'game-2',
      instanceId: 'instance-2'
    },
    'teams/team-1/games/game-1/diamondLiveGenerations/instance-1/chat/chat-survivor': {
      ...diamondChat,
      senderId: 'remaining-user',
      senderName: 'Remaining Fan',
      senderPhotoUrl: 'https://allplays.ai/remaining-fan.jpg'
    },
    'teams/team-1/games/game-1/diamondLiveGenerations/instance-1/reactions/reaction-1': {
      schemaVersion: 1,
      trackingEngine: 'diamond-v2',
      teamId: 'team-1',
      gameId: 'game-1',
      instanceId: 'instance-1',
      type: 'clap',
      senderId: deletedUid,
      createdAt: 'timestamp'
    },
    'teams/team-2/games/game-2/diamondLiveGenerations/instance-2/reactions/reaction-2': {
      schemaVersion: 1,
      trackingEngine: 'diamond-v2',
      teamId: 'team-2',
      gameId: 'game-2',
      instanceId: 'instance-2',
      type: 'heart',
      senderId: deletedUid,
      createdAt: 'timestamp'
    },
    'teams/team-1/games/game-1/diamondLiveGenerations/instance-1/reactions/reaction-survivor': {
      senderId: 'remaining-user',
      type: 'clap'
    },
    'socialPosts/post-1/reactions/legacy-reaction': {
      userId: deletedUid,
      type: 'like'
    },
    'socialPosts/post-1/reactions/legacy-survivor': {
      userId: 'remaining-user',
      type: 'like'
    }
  };
  const harness = createCollectionGroupDeletionHarness(seed, { yieldDeletes: true });

  for (const [collectionGroup, field] of getAccountDeletionCollectionGroupQueries()) {
    await deleteAccountQueryPages({
      firestore: harness.firestore,
      query: harness.firestore.collectionGroup(collectionGroup).where(field, '==', deletedUid)
    });
  }

  assert.deepEqual([...harness.documents.keys()].sort(), [
    'socialPosts/post-1/reactions/legacy-survivor',
    'teams/team-1/games/game-1/diamondLiveGenerations/instance-1/chat/chat-survivor',
    'teams/team-1/games/game-1/diamondLiveGenerations/instance-1/reactions/reaction-survivor'
  ]);
  assert.ok(harness.queryLimits.some(({ collectionGroup, field }) => (
    collectionGroup === 'chat' && field === 'senderId'
  )));
  assert.ok(harness.queryLimits.some(({ collectionGroup, field }) => (
    collectionGroup === 'reactions' && field === 'senderId'
  )));
  assert.ok(harness.queryLimits.some(({ collectionGroup, field }) => (
    collectionGroup === 'reactions' && field === 'userId'
  )));
  const chatPageReads = harness.queryLimits.filter(({ collectionGroup, field }) => (
    collectionGroup === 'chat' && field === 'senderId'
  ));
  assert.equal(chatPageReads.length, 3);
  assert.ok(chatPageReads.every(({ pageSize }) => pageSize === 250));
  assert.equal(harness.peakConcurrentDeletes, 10);
});

test('propagates a partial recursive-delete failure and completes idempotently on retry', async () => {
  const uid = 'deleted-user';
  const firstPath = 'teams/team-1/games/game-1/diamondLiveGenerations/instance-1/chat/chat-1';
  const failedPath = 'teams/team-1/games/game-1/diamondLiveGenerations/instance-1/chat/chat-2';
  const finalPath = 'teams/team-1/games/game-1/diamondLiveGenerations/instance-1/chat/chat-3';
  const harness = createCollectionGroupDeletionHarness({
    [firstPath]: { senderId: uid, senderName: 'One', senderPhotoUrl: null, text: 'one' },
    [failedPath]: { senderId: uid, senderName: 'Two', senderPhotoUrl: null, text: 'two' },
    [finalPath]: { senderId: uid, senderName: 'Three', senderPhotoUrl: null, text: 'three' }
  }, { failOnceAtPath: failedPath });
  const query = () => harness.firestore.collectionGroup('chat').where('senderId', '==', uid);

  await assert.rejects(
    deleteAccountQueryPages({
      firestore: harness.firestore,
      query: query(),
      pageSize: 2,
      maxConcurrentDeletes: 1
    }),
    /injected recursive delete failure/
  );
  assert.equal(harness.documents.has(firstPath), false);
  assert.equal(harness.documents.has(failedPath), true);
  assert.equal(harness.documents.has(finalPath), true);

  const retry = await deleteAccountQueryPages({
    firestore: harness.firestore,
    query: query(),
    pageSize: 2,
    maxConcurrentDeletes: 1
  });
  assert.deepEqual(retry, { documentsProcessed: 2, pagesRead: 1 });
  assert.equal(harness.documents.size, 0);
  assert.deepEqual(harness.deleteAttempts, [firstPath, failedPath, failedPath, finalPath]);
});

test('queues deletion for a signed-in non-owner', async () => {
  const writes = [];
  let nanos = 122000;
  const handler = createAccountDeletionRequestHandler({
    firestore: {
      collection: () => ({
        where: () => ({ get: async () => ({ docs: [] }) })
      }),
      doc: (path) => ({
        get: async () => ({ exists: false, data: () => ({}) }),
        set: async (value) => writes.push({ path, value })
      })
    },
    auth: { getUser: async () => ({ email: 'Parent@example.com' }) },
    Timestamp: { now: () => new Timestamp(100, nanos += 1000) },
    HttpsError
  });

  const submit = () => handler({ confirmation: 'DELETE', source: 'ios' },
    { auth: { uid: 'user-1', token: { auth_time: recentAuthTime } } });
  const result = await submit();
  await submit();
  const snapshots = writes.map(({ path, value }) => ({
    ref: { path }, exists: true, createTime: new Timestamp(99, 0), data: () => value
  }));
  assert.equal(shouldProcessAccountDeletionRequest(...snapshots), true);
  assert.equal(result.status, 'queued');
  assert.equal(writes[0].path, 'accountDeletionRequests/user-1');
  assert.equal(writes[0].value.email, 'parent@example.com');
});

test('preflights Apple revocation before queuing account deletion', async () => {
  const writes = [];
  const handler = createAccountDeletionRequestHandler({
    firestore: {
      collection: () => ({
        where: () => ({ get: async () => ({ docs: [] }) })
      }),
      doc: (path) => ({
        get: async () => ({ exists: false, data: () => ({}) }),
        set: async (value) => writes.push({ path, value })
      })
    },
    auth: {
      getUser: async () => ({
        email: 'apple@example.com',
        providerData: [{ providerId: 'apple.com' }]
      })
    },
    Timestamp: { now: () => 'now' },
    HttpsError
  });
  const context = { auth: { uid: 'apple-user', token: { auth_time: recentAuthTime } } };

  const preflight = await handler(
    { confirmation: 'DELETE', source: 'ios' },
    context
  );
  assert.equal(preflight.status, 'requires-apple-reauth');
  assert.equal(writes.length, 0);

  const queued = await handler(
    { confirmation: 'DELETE', source: 'ios', appleAuthorizationRevoked: true },
    context
  );
  assert.equal(queued.status, 'queued');
  assert.equal(writes[0].value.appleAuthorizationRevoked, true);
});

test('blocks deletion while the user owns a team', async () => {
  const handler = createAccountDeletionRequestHandler({
    firestore: {
      collection: () => ({
        where: () => ({
          get: async () => ({ docs: [{ id: 'team-1', data: () => ({ name: 'Bears', ownerId: 'owner-1' }) }] })
        })
      })
    },
    auth: { getUser: async () => ({}) },
    Timestamp: { now: () => 'now' },
    HttpsError
  });

  await assert.rejects(
    () => handler(
      { confirmation: 'DELETE' },
      { auth: { uid: 'owner-1', token: { auth_time: recentAuthTime } } }
    ),
    (error) => error.code === 'failed-precondition' && error.details.ownedTeams[0].name === 'Bears'
  );
});

test('blocks deletion for a legacy email-based team owner', async () => {
  const handler = createAccountDeletionRequestHandler({
    firestore: {
      collection: () => ({
        where: (field, _operator, value) => ({
          get: async () => ({
            docs: field === 'ownerEmailLower' && value === 'legacy@example.com'
              ? [{ id: 'legacy-team', data: () => ({ name: 'Legacy Bears', ownerEmailLower: 'legacy@example.com' }) }]
              : []
          })
        })
      })
    },
    auth: { getUser: async () => ({ email: 'Legacy@Example.com' }) },
    Timestamp: { now: () => 'now' },
    HttpsError
  });

  await assert.rejects(
    () => handler(
      { confirmation: 'DELETE' },
      { auth: { uid: 'legacy-owner', token: { auth_time: recentAuthTime } } }
    ),
    (error) => error.code === 'failed-precondition' &&
      error.details.ownedTeams[0].name === 'Legacy Bears'
  );
});

test('blocks deletion for a whitespace-padded legacy owner email', async () => {
  const handler = createAccountDeletionRequestHandler({
    firestore: {
      collection: () => ({
        where: (field, _operator, value) => ({
          get: async () => ({
            docs: field === 'ownerEmail' && value === ' Legacy@Example.com '
              ? [{ id: 'legacy-team', data: () => ({ name: 'Legacy Bears', ownerEmail: ' Legacy@Example.com ' }) }]
              : []
          })
        })
      })
    },
    auth: { getUser: async () => ({ email: 'Legacy@Example.com' }) },
    Timestamp: { now: () => 'now' },
    HttpsError
  });

  await assert.rejects(
    () => handler(
      { confirmation: 'DELETE' },
      { auth: { uid: 'legacy-owner', token: { auth_time: recentAuthTime } } }
    ),
    (error) => error.code === 'failed-precondition' &&
      error.details.ownedTeams[0].name === 'Legacy Bears'
  );
});

test('allows deletion when only a stale owner alias matches a canonically owned team', async () => {
  const writes = [];
  const handler = createAccountDeletionRequestHandler({
    firestore: {
      collection: () => ({
        where: (field, _operator, value) => ({
          get: async () => ({
            docs: field === 'ownerEmailLower' && value === 'former@example.com'
              ? [{
                  id: 'canonical-team',
                  data: () => ({
                    name: 'Current Bears',
                    ownerId: 'current-owner',
                    ownerEmailLower: 'former@example.com'
                  })
                }]
              : []
          })
        })
      }),
      doc: (path) => ({
        get: async () => ({ exists: false, data: () => ({}) }),
        set: async (value) => writes.push({ path, value })
      })
    },
    auth: { getUser: async () => ({ email: 'former@example.com' }) },
    Timestamp: { now: () => 'now' },
    HttpsError
  });

  const result = await handler(
    { confirmation: 'DELETE', source: 'web' },
    { auth: { uid: 'former-owner', token: { email: 'former@example.com', auth_time: recentAuthTime } } }
  );

  assert.equal(result.status, 'queued');
  assert.equal(writes.length, 1);
});

test('allows deletion after every owned team is deactivated', async () => {
  const writes = [];
  const handler = createAccountDeletionRequestHandler({
    firestore: {
      collection: () => ({
        where: () => ({
          get: async () => ({ docs: [{ id: 'team-1', data: () => ({ name: 'Falcons', active: false }) }] })
        })
      }),
      doc: (path) => ({
        get: async () => ({ exists: false, data: () => ({}) }),
        set: async (value) => writes.push({ path, value })
      })
    },
    auth: { getUser: async () => ({ email: 'owner@example.com' }) },
    Timestamp: { now: () => 'now' },
    HttpsError
  });

  const result = await handler(
    { confirmation: 'DELETE', source: 'ios' },
    { auth: { uid: 'user-1', token: { email: 'owner@example.com', auth_time: recentAuthTime } } }
  );

  assert.equal(result.status, 'queued');
  assert.equal(writes.length, 1);
});

test('blocks queuing until a legacy unscoped profile photo is migrated', async () => {
  const handler = createAccountDeletionRequestHandler({
    firestore: {
      collection: () => ({
        where: () => ({ get: async () => ({ docs: [] }) })
      }),
      doc: () => ({
        get: async () => ({
          exists: true,
          data: () => ({
            photoUrl: 'https://firebasestorage.googleapis.com/v0/b/images/o/user-photos%2F171234_photo.jpg?alt=media'
          })
        })
      })
    },
    auth: { getUser: async () => ({ email: 'parent@example.com' }) },
    Timestamp: { now: () => 'now' },
    HttpsError
  });

  await assert.rejects(
    () => handler(
      { confirmation: 'DELETE' },
      { auth: { uid: 'user-1', token: { auth_time: recentAuthTime } } }
    ),
    (error) => error.code === 'failed-precondition' &&
      error.details.reason === 'legacy-profile-photo-migration-required'
  );
});

test('requires a recent sign-in before queuing permanent account deletion', async () => {
  const handler = createAccountDeletionRequestHandler({
    firestore: {},
    auth: {
      getUser: async () => ({
        providerData: [{ providerId: 'password' }]
      })
    },
    Timestamp: { now: () => 'now' },
    HttpsError
  });

  const result = await handler(
    { confirmation: 'DELETE' },
    { auth: { uid: 'user-1', token: { auth_time: recentAuthTime - 301 } } }
  );
  assert.deepEqual(result, {
    success: false,
    status: 'requires-recent-auth',
    provider: 'password',
    completionTargetDays: 30
  });
});

test('gives the deletion worker extended runtime and automatic event retries', () => {
  const functionsSource = readFileSync(join(__dirname, '..', 'index.js'), 'utf8');
  assert.match(
    functionsSource,
    /exports\.processAccountDeletionRequest = functions\s+\.runWith\(\{ timeoutSeconds: 540, memory: '1GB', failurePolicy: true \}\)\s+\.firestore/
  );
  const teamLoaderSource = functionsSource.slice(
    functionsSource.indexOf('async function loadAccountTeamDocuments'),
    functionsSource.indexOf('async function scrubAccountTeamGrants')
  );
  assert.match(teamLoaderSource, /where\('ownerEmail', '==', candidate\)/);
  assert.match(teamLoaderSource, /where\('ownerEmailLower', '==', candidate\)/);
  assert.match(functionsSource, /collectionGroup\('chatConversations'\)\.where\('mutedBy', 'array-contains', uid\)/);
  const workerSource = functionsSource.slice(functionsSource.indexOf('exports.processAccountDeletionRequest'));
  assert.match(
    workerSource,
    /const ownerEmail = getCurrentEnabledAuthEmail\(authUser\);/
  );
  assert.doesNotMatch(
    workerSource,
    /authUser\?\.email \|\| userDoc\.data\(\)\?\.email \|\| snapshot\.data\(\)\?\.email/
  );
  const mediaCleanupSource = workerSource.slice(
    workerSource.indexOf('await deleteAccountStorage(uid'),
    workerSource.indexOf('await scrubAccountTeamGrants(')
  );
  assert.match(mediaCleanupSource, /collectionGroup\('media'\)\.where\('uploadedBy', '==', uid\)/);
  assert.match(mediaCleanupSource, /collectionGroup\('mediaItems'\)\.where\('uploadedBy', '==', uid\)/);
  assert.match(mediaCleanupSource, /collectionGroup\('chatMessages'\)\.where\('senderId', '==', uid\)/);
  assert.match(mediaCleanupSource, /collection\('socialPosts'\)\.where\('authorId', '==', uid\)/);
  assert.match(mediaCleanupSource, /userDoc\.data\(\)\?\.photoUrl/);
  assert.match(mediaCleanupSource, /authUser\?\.photoURL/);
  assert.doesNotMatch(mediaCleanupSource, /\.get\(\)/);
  assert.match(functionsSource, /deleteAccountMediaStoragePages\([\s\S]*FieldPath\.documentId\(\)/);
  assert.match(functionsSource, /async function deleteAccountQuery\(query\) \{\s*return deleteAccountQueryPages\(\{ firestore, query \}\);\s*\}/);
  const registrationScrubSource = functionsSource.slice(
    functionsSource.indexOf('async function scrubAccountRegistrationLinks'),
    functionsSource.indexOf('exports.processAccountDeletionRequest')
  );
  assert.match(registrationScrubSource, /return scrubAccountRegistrationPages\(\{/);
  assert.doesNotMatch(registrationScrubSource, /\.get\(\)/);
  assert.doesNotMatch(registrationScrubSource, /Promise\.all/);
  assert.ok(workerSource.indexOf('await scrubAccountTeamGrants(') < workerSource.indexOf('admin.auth().deleteUser(uid)'));
  assert.ok(workerSource.indexOf('await scrubAccountChatConversationMembership(') < workerSource.indexOf('admin.auth().deleteUser(uid)'));
  assert.ok(workerSource.indexOf('await scrubAccountRegistrationLinks(') < workerSource.indexOf('admin.auth().deleteUser(uid)'));
  assert.ok(workerSource.indexOf('await scrubAccountRosterParentLinks(') < workerSource.indexOf('admin.auth().deleteUser(uid)'));
});

// Stage all writes; an injected conflict discards the attempt and re-reads the query.
function athleteDeletionFixture() {
  const state = new Map();
  const effects = [];
  const firestore = {
    doc(path) {
      const ref = { path, parent: { path: path.split('/')[0] } };
      ref.get = async () => {
        const record = state.get(path);
        return { ref, id: path.split('/').at(-1), exists: !!record,
          createTime: record?.created, data: () => record?.data };
      };
      return ref;
    },
    collection(collection) {
      return { where: (field, operator, value) => {
        const query = (limit, after = '') => ({
          collection,
          startAfter: (cursor) => query(limit, cursor.ref.path),
          async get() {
            const paths = [...state.keys()].sort().filter((path) => path.startsWith(collection + '/')
              && path > after && state.get(path).data[field] === value);
            const docs = await Promise.all(paths.slice(0, limit).map((path) => firestore.doc(path).get()));
            return { docs, empty: !docs.length };
          }
        });
        return { ...query(100), limit: (limit) => query(limit), orderBy: () => ({ limit: (limit) => query(limit) }) };
      } };
    },
    collectionGroup: (collection) => firestore.collection('group:' + collection),
    async runTransaction(work) {
      const writes = [];
      const result = await work({
        get: (ref) => ref.get(),
        update: (ref, data) => writes.push([ref.path, { ...state.get(ref.path).data, ...data }]),
        set: (ref, data) => writes.push([ref.path, data]),
        delete: (ref) => writes.push([ref.path])
      });
      if (firestore.conflict?.(writes)) return firestore.runTransaction(work);
      for (const [path, data] of writes) {
        effects.push(path);
        if (data) put(path, data, state.get(path)?.created);
        else state.delete(path);
      }
      return result;
    }
  };
  const put = (path, data, created = new Timestamp(99, 123000)) => state.set(path, { created, data });
  return { state, effects, firestore, put };
}

function accountDeletionExports(fixtures, options = {}) {
  const source = readFileSync(join(__dirname, '../index.js'), 'utf8');
  const block = (start, end) => source.slice(source.indexOf(start), source.indexOf(end));
  const firestore = fixtures.firestore;
  const calls = [];
  const document = (path) => ({
    onWrite: (handler) => ({ path, handler }),
    onDelete: (handler) => ({ path, handler })
  });
  const bucket = (name = 'primary') => ({ deleteFiles: async ({ prefix }) => {
    calls.push([name === 'primary' ? name : 'image', prefix]);
    await options.storage?.(name, prefix);
  } });
  const noOp = async () => {};
  const context = {
    ...require('../account-deletion-core.cjs'), firestore, exports: {}, process: { env: {} },
    functions: { firestore: { document }, runWith: (opts) => {
      assert.equal(opts.failurePolicy, true);
      return { firestore: { document } };
    }, logger: { error() {} } },
    admin: { firestore: { Timestamp, FieldPath: { documentId: () => '__name__' } },
      auth: () => ({ getUser: async () => null, deleteUser: async () => {
        calls.push(['auth']);
        await options.auth?.();
      } }), storage: () => ({ bucket }) },
    cleanupResourcePacketAccount: noOp, cleanupAccountDiamondPrivateNotes: noOp,
    deleteAccountMediaStoragePages: noOp, scrubAccountTeamGrants: noOp,
    scrubAccountChatConversationMembership: noOp, scrubAccountRegistrationLinks: noOp,
    scrubAccountRosterParentLinks: noOp, cleanupAccountCalendarCredentials: noOp,
    anonymizeAccountReplayArchiveAttribution: noOp, loadOwnedTeams: async () => [],
    deleteAccountQuery: async (query) => calls.push(['recursive', query.collection])
  };
  require('node:vm').runInNewContext(
    block('async function deleteAccountStorage(', 'async function loadAccountRosterPlayerDocuments')
    + block('exports.processAccountDeletionRequest', '// Diamond Scorebook v2'), context
  );
  assert.equal(context.exports.processAccountDeletionRequest.path, 'accountDeletionRequests/{uid}');
  assert.equal(context.exports.cleanupDeletedAthleteProfilePrivacy.path, 'athleteProfiles/{profileId}');
  assert.match(source, /exports\.saveAthleteProfileProjection = functions\.https\.onCall\(/);
  return { ...context.exports, calls };
}

test('account worker guards claim, storage, page, failure and audit against request replacement', async () => {
  const uid = 'owner-1';
  const request = 'accountDeletionRequests/' + uid;
  const audit = 'accountDeletionAudit/' + buildDeletionAuditId(uid);
  const { ACCOUNT_ATHLETE_COLLECTIONS } = require('../account-deletion-core.cjs');
  for (const phase of ['claim', 'storage', 'storage-error', 'page', 'failure', 'audit', 'refill', 'bucket-error-primary', 'bucket-error-image', 'done']) {
    const fixture = athleteDeletionFixture();
    const { firestore, state, put, effects } = fixture;
    const old = { uid, status: 'queued', requestedAt: new Timestamp(100, 123000) };
    const replacement = { ...old, requestedAt: new Timestamp(100, 124000) };
    const replace = () => phase === 'claim'
      ? put(request, old, new Timestamp(99, 124000)) : put(request, replacement);
    put(request, old);
    const original = await firestore.doc(request).get();
    for (const [collection, size] of Object.entries(ACCOUNT_ATHLETE_COLLECTIONS)) {
      put(collection + '/other', { parentUserId: 'other' });
      for (let i = 0; i <= size; i++) put(collection + '/' + i, { parentUserId: uid });
    }
    const worker = accountDeletionExports(fixture, {
      storage: (bucket, prefix) => {
        if (prefix !== 'athlete-profile-media/' + uid + '/') return;
        if (['storage', 'storage-error'].includes(phase)) replace();
        if (phase === 'storage-error' || phase === 'failure' || phase === 'bucket-error-' + (bucket === 'primary' ? 'primary' : 'image')) {
          throw new Error('synthetic bucket failure');
        }
      },
      auth: () => {
        if (phase === 'refill') put('athleteProfilePrivacyReceipts/refilled', { parentUserId: uid });
      }
    });
    firestore.conflict = (writes) => {
      const hit = phase === 'claim' && writes.some(([path]) => path === request)
        || phase === 'page' && writes.some(([path]) => path.startsWith('athleteProfiles/'))
        || phase === 'failure' && writes.some(([, data]) => data?.status === 'failed')
        || phase === 'audit' && writes.some(([path]) => path === audit);
      if (hit) { replace(); delete firestore.conflict; }
      return hit;
    };
    const run = () => worker.processAccountDeletionRequest.handler({ after: original }, { params: { uid } });
    if (phase.startsWith('bucket-error') || phase === 'refill') {
      await assert.rejects(run(), { message: 'Account deletion processing failed. Try again.' });
      assert.equal(state.get(request).data.status, 'failed');
      assert.equal(state.has(audit), false);
      assert.equal(effects.some((path) => path.startsWith('athleteProfiles/')), phase === 'refill');
      const retry = accountDeletionExports(fixture, { auth: () => { throw { code: 'auth/user-not-found' }; } });
      await retry.processAccountDeletionRequest.handler({ after: original }, { params: { uid } });
      assert.equal(state.get(audit).data.outcome, 'deleted');
    } else await run();
    if (phase === 'done' || phase.startsWith('bucket-error') || phase === 'refill') {
      assert.equal(state.has(request), false);
      assert.equal(state.get(audit).data.outcome, 'deleted');
      assert.deepEqual([...state.keys()].filter((path) => path.startsWith('athlete')).sort(),
        Object.keys(ACCOUNT_ATHLETE_COLLECTIONS).map((name) => name + '/other').sort());
      assert.equal(worker.calls.some(([kind, name]) => kind === 'recursive' && name.startsWith('athlete')), false);
    } else {
      assert.equal(state.get(request).data.status, 'queued');
      assert.equal(state.has(audit), false);
      if (phase !== 'audit') assert.equal(effects.some((path) => path.startsWith('athleteProfiles/')), false);
    }
    assert.deepEqual(worker.calls.filter(([, prefix]) => prefix === 'athlete-profile-media/' + uid + '/')
      .map(([bucket]) => bucket), phase === 'claim' ? [] : ['primary', 'image']);
    const effectCount = effects.length;
    await run();
    assert.equal(effects.length, effectCount);
  }
});

test('profile delete drains exact receipts across skipped rows and keeps the guard until cleanup succeeds', async () => {
  const { state, effects, firestore, put } = athleteDeletionFixture();
  const beforeSnapshot = require('firebase-functions/v1').firestore.beforeSnapshotConstructor;
  const name = 'projects/demo-allplays/databases/(default)/documents/athleteProfiles/p';
  const time = '2025-01-01T00:00:00.000123Z';
  const deleted = beforeSnapshot({ context: { resource: { name } }, data: { oldValue: {
    name, createTime: time, updateTime: time, readTime: time,
    fields: { parentUserId: { stringValue: 'owner-1' } }
  } } });
  const old = deleted.createTime;
  assert.equal(old.nanoseconds, 123000);
  const newer = new Timestamp(old.seconds, 124000);
  const base = 'athleteProfilePrivacyReceipts/';
  const op = 'athleteProfilePrivacyOperations/p';
  const record = { profileId: 'p', parentUserId: 'owner-1', profileCreateTime: old };
  for (let i = 0; i <= 103; i++) put(base + String(i).padStart(3, '0'), record);
  put(base + '010', { ...record, parentUserId: 'other' });
  put(base + '011', { ...record, profileCreateTime: newer });
  put(base + 'sibling', { ...record, profileId: 'q' });
  put(base + 'malformed', { ...record, profileCreateTime: null });
  put(op, record);
  const run = () => accountDeletionExports({ firestore }).cleanupDeletedAthleteProfilePrivacy.handler(deleted);
  await assert.rejects(run(), { message: 'Athlete profile privacy cleanup failed. Try again.' });
  assert.equal(state.has(op), true);
  assert.equal(effects.length, 98);
  state.delete(base + 'malformed');
  firestore.conflict = (writes) => {
    if (!writes.some(([path]) => path === base + '103')) return false;
    delete firestore.conflict;
    put(base + '103', { ...record, profileCreateTime: newer });
    put(op, { ...record, profileCreateTime: newer });
    return true;
  };
  await run();
  await run();
  assert.deepEqual([...state.keys()].sort(), [op, ...['010', '011', '103', 'sibling'].map((id) => base + id)].sort());
  assert.equal(state.get(op).data.profileCreateTime, newer);
  put(op, record);
  firestore.conflict = (writes) => {
    if (!writes.some(([path]) => path === op)) return false;
    delete firestore.conflict;
    put(op, { ...record, parentUserId: 'other' });
    return true;
  };
  await run();
  assert.equal(state.get(op).data.parentUserId, 'other');
  put(op, record);
  put(base + 'old', record);
  await run();
  assert.deepEqual(effects.slice(-2), [base + 'old', op]);
  put(base + 'orphan', record);
  await run();
  assert.equal(state.has(base + 'orphan'), false);
});
