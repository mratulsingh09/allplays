'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createVerifiedEmailSensitiveActionGuard } = require('../verified-email-policy.cjs');
const { loadNotificationInternals } = require('./send-category-notification-test-helpers.cjs');

class HttpsError extends Error {
  constructor(code, message, details) {
    super(message);
    Object.assign(this, { code, details });
  }
}

const ids = { teamId: 'team-1', gameId: 'game-1' };
const context = { auth: { uid: 'owner', token: { firebase: { sign_in_provider: 'password' },
  email: 'owner@example.invalid', email_verified: true } } };
const score = { homeScore: 42, awayScore: 38 };
const final = { ...score, status: 'live', liveStatus: ' FiNaL ' };
const teamPath = 'teams/team-1';
const gamePath = teamPath + '/games/game-1';

function harness(options = {}) {
  const { createFinalGameCorrection } = require('../final-game-correction.cjs');
  const h = {
    team: { ownerId: 'owner' }, game: { ...final }, now: 1000000,
    user: { uid: 'owner', email: ' OWNER@example.invalid ', emailVerified: true }, policy: { mode: 'observe' },
    key: 'synthetic-test-key', version: { seconds: 10, nanoseconds: 1000 },
    teamVersion: { seconds: 10, nanoseconds: 1000 }, reads: [], authReads: 0, writes: []
  };
  h.records = new Map();
  h.writePaths = [];
  h.record = (path) => h.records.get(path) ?? (path.includes('/games/')
    ? [h.game, h.version] : [h.team, h.teamVersion]);
  const firestore = {
    doc: (path) => ({ path, get: async () => {
      assert.equal(path, 'securityPolicies/verifiedEmail');
      h.reads.push(path);
      return { exists: true, data: () => h.policy };
    } }),
    async runTransaction(run) {
      for (;;) {
        const proposed = new Map();
        const seen = new Map();
        const result = await run({
          async get({ path }) {
            assert.match(path, /^teams\/[^/]+(?:\/games\/[^/]+)?$/);
            h.reads.push(path);
            if (h.readError === path) throw new Error('read failed');
            const [value, version] = h.record(path);
            seen.set(path, version && JSON.stringify(version));
            return { exists: value != null, data: () => value, updateTime: version };
          },
          update({ path }, patch) {
            assert.ok(seen.has(path) && !proposed.has(path));
            if (h.updateError === path) throw new Error('update failed');
            proposed.set(path, patch);
          }
        });
        if (h.retry) {
          const retry = h.retry;
          h.retry = null;
          retry();
          continue;
        }
        if (!proposed.size) return result;
        if ([...seen].some(([path, v]) => v !== (h.record(path)[1] && JSON.stringify(h.record(path)[1])))) continue;
        if (h.commitError) throw new Error('commit failed');
        for (const [path, patch] of proposed) {
          const local = path === gamePath && !h.records.has(path);
          const [game, version] = h.record(path);
          const next = { ...game, ...patch };
          const bumped = { ...version, nanoseconds: version.nanoseconds + 1000 };
          if (local) Object.assign(h, { game: next, version: bumped });
          else h.records.set(path, [next, bumped]);
          h.writes.push(patch);
          h.writePaths.push(path);
        }
        if (h.lostReply) throw new Error('reply lost');
        return result;
      }
    }
  };
  const guard = createVerifiedEmailSensitiveActionGuard({
    firestore, HttpsError, logger: {}, configuredMode: options.mode || 'observe', cacheTtlMs: 0
  });
  const { begin, save } = createFinalGameCorrection({
    enabled: options.enabled ?? true, getSigningKey: () => h.key, firestore, HttpsError,
    getAuth: () => ({ getUser: async () => {
      h.authReads++;
      if (!h.user) throw Object.assign(new Error('missing'), { code: 'auth/user-not-found' });
      return h.user;
    } }),
    assertSensitiveEmailVerified: guard, now: () => h.now
  });
  return Object.assign(h, { begin: (data = ids, ctx = context) => begin(data, ctx),
    save: (revision, patch = { homeScore: 0 }, data = ids, ctx = context) => save({ ...data, revision, patch }, ctx) });
}

test('T1: registered exports remain off even with a key; missing or blank key fails closed', async () => {
  const previous = process.env.FINAL_GAME_CORRECTION_SIGNING_KEY;
  process.env.FINAL_GAME_CORRECTION_SIGNING_KEY = 'synthetic-test-key';
  try {
    const { moduleExports, env, cleanup } = loadNotificationInternals();
    try {
      env.firestoreState.doc = () => assert.fail('Firestore accessed while disabled');
      env.firestoreState.runTransaction = () => assert.fail('transaction started while disabled');
      for (const name of ['beginFinalGameCorrection', 'saveFinalGameCorrection']) {
        await assert.rejects(() => moduleExports[name](ids, context),
          { code: 'unavailable', message: 'Score corrections are unavailable.' });
      }
    } finally { cleanup(); }
  } finally {
    if (previous === undefined) delete process.env.FINAL_GAME_CORRECTION_SIGNING_KEY;
    else process.env.FINAL_GAME_CORRECTION_SIGNING_KEY = previous;
  }
  for (const [enabled, key] of [[false, 'key'], [true, undefined], [true, '  ']]) {
    const h = harness({ enabled });
    h.key = key;
    await assert.rejects(h.begin(null), { code: 'unavailable' });
    await assert.rejects(h.save('unused', null), { code: 'unavailable' });
    assert.deepEqual([h.reads, h.writes, h.authReads], [[], [], 0]);
  }
});

test('T2: canonical and verified email grants only, with no game read on denial', async () => {
  for (const [team, user, token, allowed] of [
    [{ ownerId: 'owner' }, {}, {}, true],
    [{ ownerId: 'other', adminEmails: ['OWNER@example.invalid'], role: 'assistant' }, {}, {}, true],
    [{ ownerEmailLower: 'owner@example.invalid' }, {}, {}, true],
    [{ ownerId: 'owner' }, { email: undefined }, { email: undefined }, true],
    ...['assistant', 'parent', 'other-parent', 'player', 'scorer', 'other-team-coach', 'newcomer',
      'platform-admin', 'visitor', 'coach', 'official', 'video-helper'].map((role) =>
      [{ ownerId: 'other', role }, {}, { role, isAdmin: role === 'platform-admin' }, false]),
    [{ ownerId: 'other' }, { customClaims: { isAdmin: true, role: 'admin' } }, {}, false],
    [{ ownerId: 'other', ownerEmail: 'owner@example.invalid' }, {}, {}, false],
    [{ ownerEmail: 'owner@example.invalid', ownerEmailLower: 'other@example.invalid' }, {}, {}, false],
    [{ adminEmails: ['owner@example.invalid'] }, { email: 'different@example.invalid' }, {}, false],
    [{ adminEmails: ['owner@example.invalid'] }, {}, { email_verified: false }, false],
    [{ ownerId: 'owner' }, { emailVerified: false, customClaims: { email_verification_exempt: true } }, {}, false],
    [{ ownerId: 'owner' }, { emailVerified: false }, {}, false],
    [{ ownerId: 'owner' }, { disabled: true }, {}, false],
    [{ ownerId: 'owner' }, null, {}, false],
    [null, {}, {}, false]
  ]) {
    const h = harness();
    const draft = await h.begin();
    Object.assign(h, { team, user: user && { ...h.user, ...user }, reads: [] });
    const ctx = { auth: { ...context.auth, token: { ...context.auth.token, ...token } } };
    if (allowed) {
      assert.equal((await h.begin(ids, ctx)).homeScore, 42);
      assert.deepEqual(await h.save(draft.revision, undefined, ids, ctx), { saved: true });
    } else {
      const denial = { code: 'permission-denied', message: 'Team management required.' };
      await assert.rejects(h.begin(ids, ctx), denial);
      await assert.rejects(h.save(draft.revision, undefined, ids, ctx), denial);
      assert.equal(h.reads.includes(gamePath), false);
      assert.deepEqual(h.writes, []);
    }
  }
  const h = harness({ mode: 'enforce' });
  h.user.emailVerified = false;
  await assert.rejects(h.begin(), (e) => e.details?.reason === 'email-unverified');
  for (const ctx of [{}, { auth: { ...context.auth, token: { firebase: { sign_in_provider: 'anonymous' } } } }]) {
    await assert.rejects(h.begin(ids, ctx), { code: 'unauthenticated' });
    await assert.rejects(h.save('unused', undefined, ids, ctx), { code: 'unauthenticated' });
  }
});

test('T3: each retry reloads Auth, management and complete team version', async () => {
  for (const [change, code] of [
    [(h) => { h.team.ownerId = 'another'; }, 'permission-denied'],
    [(h) => { h.user.disabled = true; }, 'permission-denied'],
    [(h) => { h.user.emailVerified = false; }, 'permission-denied'],
    [(h) => { h.teamVersion.nanoseconds++; }, 'aborted']
  ]) {
    const h = harness();
    const { revision } = await h.begin();
    h.retry = () => change(h);
    await assert.rejects(h.save(revision), { code });
    assert.equal(h.authReads, 3);
    assert.deepEqual(h.writes, []);
  }
});

test('T4/T5: fresh begins, mapped raw scores and minimal writes', async () => {
  for (const [game, teamScoreField] of [
    [final, 'homeScore'],
    [{ ...final, type: 'game', homeScore: 0, status: ' COMPLETED ', liveStatus: 'live', isHome: false }, 'awayScore'],
    [{ ...final, isHome: false, scoreOrientation: 'venue' }, 'awayScore'],
    [{ ...final, isHome: false, opponentStats: {}, awayScore: 42 }, 'homeScore'],
    [{ ...final, isHome: false, liveHasData: true, liveStartedAt: 1 }, 'awayScore']
  ]) {
    const h = harness();
    h.game = { ...game, countsTowardSeasonRecord: false, liveClock: 10, liveEpoch: 2,
      stats: { points: 3 }, plays: ['unchanged'], participation: ['player-1'], visibility: 'private' };
    const before = { ...h.game };
    const draft = await h.begin();
    const opponentScoreField = teamScoreField === 'homeScore' ? 'awayScore' : 'homeScore';
    assert.deepEqual(draft, { ...Object.fromEntries(Object.keys(score).map((key) => [key, game[key]])),
      teamScoreField, opponentScoreField, scoreOrientation: game.scoreOrientation ?? null,
      expiresAt: h.now + 900000, revision: draft.revision });
    assert.equal(typeof draft.revision, 'string');
    const reopened = await h.begin();
    assert.deepEqual(h.writes, []);
    for (const patch of [{ [teamScoreField]: 0 }, { [opponentScoreField]: 1 }, { homeScore: 4, awayScore: 9 }]) {
      const next = h.writes.length ? await h.begin() : reopened;
      assert.equal(next.homeScore, h.game.homeScore);
      assert.equal(next.awayScore, h.game.awayScore);
      assert.deepEqual(await h.save(next.revision, patch), { saved: true });
      assert.deepEqual(h.writes.at(-1), { ...patch, status: 'completed', liveStatus: 'completed' });
    }
    assert.deepEqual(h.game, { ...before, homeScore: 4, awayScore: 9, status: 'completed', liveStatus: 'completed' });
    assert.deepEqual(h.reads, Array.from({ length: 7 }, () => [teamPath, gamePath]).flat());
  }
});

test('T6: invalid or partly unchanged patches never write', async () => {
  const h = harness();
  const { revision } = await h.begin();
  for (const patch of [null, [], {}, { homeScore: 42 }, { homeScore: 42, awayScore: 4 },
    { 'homeScore.value': 0 }, { homeScore: 4, status: 'live' },
    ...[-1, 0.1, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN, '0', { value: 0 }].map((homeScore) => ({ homeScore }))
  ]) {
    await assert.rejects(h.save(revision, patch), { code: 'invalid-argument' });
  }
  assert.deepEqual(h.writes, []);
  await h.save(revision, { homeScore: Number.MAX_SAFE_INTEGER, awayScore: 0 });
});

test('T7/T8: revisions bind caller, target, fresh versions and expiry; commit is the success boundary', async () => {
  const h = harness();
  const { revision, expiresAt } = await h.begin();
  const stale = { code: 'aborted' };
  await assert.rejects(h.save(revision + 'A'), stale);
  const offset = revision.indexOf('.') + 1;
  await assert.rejects(h.save(revision.slice(0, offset) + (revision[offset] === 'A' ? 'B' : 'A') + revision.slice(offset + 1)), stale);
  await assert.rejects(h.save(revision, undefined, { ...ids, gameId: 'game-2' }), stale);
  await assert.rejects(h.save(revision, undefined, { ...ids, teamId: 'team-2' }), stale);
  h.team.adminEmails = ['owner@example.invalid'];
  h.user.uid = 'another';
  await assert.rejects(h.save(revision, undefined, ids, { auth: { ...context.auth, uid: 'another' } }), stale);
  h.user.uid = 'owner';
  h.version.nanoseconds += 1000;
  await assert.rejects(h.save(revision), stale);
  const changed = await h.begin();
  const version = h.version;
  h.version = undefined;
  await assert.rejects(h.begin(), stale);
  await assert.rejects(h.save(changed.revision), stale);
  h.version = version;
  h.retry = () => { h.now = expiresAt; };
  await assert.rejects(h.save(changed.revision), stale);
  const next = await h.begin();
  h.commitError = true;
  await assert.rejects(h.save(next.revision), { code: 'unavailable', message: 'Score corrections are unavailable.' });
  assert.equal((await h.begin()).homeScore, 42);
  h.commitError = false;
  h.lostReply = true;
  await assert.rejects(h.save(next.revision), { code: 'unavailable', message: 'Score corrections are unavailable.' });
  assert.equal((await h.begin()).homeScore, 0);
  await assert.rejects(h.save(next.revision), stale);
  assert.equal(h.writes.length, 1);
  h.lostReply = false;
  const drafts = await Promise.all([h.begin(), h.begin()]);
  const race = await Promise.allSettled(drafts.map((draft) => h.save(draft.revision, { awayScore: 7 })));
  assert.equal(race.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(race.find((result) => result.status === 'rejected').reason.code, 'aborted');
  assert.equal(h.writes.length, 2);
});

test('T9: unsupported records veto begin, save, and retries without reading other documents', async () => {
  for (const veto of [
    { type: 'practice' }, { liveStatus: 'live' }, { homeScore: undefined }, { homeScore: '42' },
    ...['deleted', 'Canceled', ' canCelled '].flatMap((marker) => [{ status: marker }, { status: 'Final', liveStatus: marker }]),
    ...['deleted', 'isDeleted', 'isCancelled', 'badgeScoreControl', 'isSharedGame', 'isPublicProjection'].map((key) => ({ [key]: true })),
    { trackingEngine: 'diamond-v2' }, { trackingEngine: ' diamond-v2 ' },
    { diamondSharedGamePath: 'organizations/org-1/sharedGames/game-1' },
    { diamondRevision: 7 }, { diamondAiState: {} },
    { diamondHighlightClipsRevision: 7 }, { diamondHighlightClipsEffectKey: 'effect-1' },
    ...['diamondInstanceId', 'diamondScorebookInstanceId', 'activationId', 'diamondLifecycle', 'diamondSourceTeamId',
      'diamondSourceGameId', 'diamondSourceEventId', 'diamondSourceRevision', 'diamondProjectionMarker',
      'diamondProjectionComplete', 'diamondProjectionHash', 'diamondProjectionRevision', 'diamondProjectionStatus',
      'diamondProjectionCheckpointHash', 'sharedScheduleId', 'sharedScheduleSourceTeamId', 'sharedScheduleOpponentTeamId',
      'sharedScheduleOpponentGameId', 'opponentTeamId', 'teamScore', 'opponentScore', 'sharedGameId', 'sharedGamePath',
      '_sharedGamePath'].map((key) => ({ [key]: 0 })),
    null
  ]) {
    const h = harness();
    const baseline = { ...h.game, teamScore: null, opponentScore: null, sharedScheduleId: null, diamondSharedGamePath: null, isPublicProjection: false,
      diamondRevision: null };
    h.game = baseline;
    const { revision } = await h.begin();
    const unsupported = veto === null ? null : { ...baseline, ...veto };
    const error = { code: 'failed-precondition', message: 'This game cannot be corrected.' };
    h.game = unsupported;
    const fixture = JSON.stringify(veto);
    await assert.rejects(h.begin(), error, `begin: ${fixture}`);
    await assert.rejects(h.save(revision), error, `save: ${fixture}`);
    h.game = baseline;
    h.retry = () => { h.game = unsupported; };
    await assert.rejects(h.save(revision), error);
    assert.deepEqual(h.writes, []);
    assert.deepEqual([...new Set(h.reads)], [teamPath, gamePath]);
  }
  const h = harness();
  for (const gameId of ['shared_x', 'shared::x', 'sharedh_x', 'x/y', '.', '..', '__reserved__', '']) {
    await assert.rejects(h.begin({ ...ids, gameId }), { code: 'invalid-argument' });
    await assert.rejects(h.save('unused', undefined, { ...ids, gameId }), { code: 'invalid-argument' });
  }
  for (const data of [null, [], { ...ids, teamId: 'a/b' }, { ...ids, extra: true }]) {
    await assert.rejects(h.begin(data), { code: 'invalid-argument' });
  }
  await assert.rejects(h.save('unused', undefined, { ...ids, extra: true }), { code: 'invalid-argument' });
  assert.deepEqual(h.reads, []);
});

test('T10: actual Final correction and marker normalization are quiet in the notification trigger', async () => {
  const h = harness();
  const before = h.game;
  await h.save((await h.begin()).revision);
  const { moduleExports, env, cleanup } = loadNotificationInternals({
    teamDoc: { ownerId: 'owner' },
    parentUserIds: ['parent-1'],
    indexedTargets: [{ uid: 'parent-1', deviceId: 'parent-device', token: 'parent-token',
      categories: { schedule: true, liveScore: true } }]
  });
  try {
    const ref = env.firestoreState.doc(gamePath);
    const snapshot = (data) => ({ ref, exists: true, data: () => data });
    for (const after of [h.game, { ...h.game, homeScore: before.homeScore }]) {
      assert.equal(await moduleExports.notifyGameUpdated({
        before: snapshot(before), after: snapshot(after)
      }, { params: ids }), null);
    }
    assert.deepEqual([env.messagingCalls, env.inboxWrites, env.auditWrites], [[], [], []]);
    assert.equal(env.counts.dedupTransactions, 0);
  } finally { cleanup(); }
});

const peer = { teamId: 'team-2', gameId: 'game-2' };
const peerTeam = 'teams/team-2';
const peerGame = peerTeam + '/games/game-2';
const markers = { status: 'completed', liveStatus: 'completed' };

async function linked({ legacy = false, tie = false, publisher = false, timed = false } = {}) {
  const { buildMirroredGamePayload, buildSharedScheduleSourceUpdate } = await import('../../js/shared-schedule-sync.js');
  const h = harness();
  const sharedScheduleId = ' opaque identifier ';
  const homeScore = legacy ? 42 : 38;
  const awayScore = legacy || tie ? 38 : 42;
  h.game = { ...final, homeScore, awayScore, isHome: false,
    ...(legacy ? { liveHasData: true } : timed ? { liveHasData: true, liveStartedAt: 1 } : { scoreOrientation: 'venue' }),
    ...(publisher ? { sharedScheduleSourceTeamId: ids.teamId } : {}),
    opponentTeamId: peer.teamId, countsTowardSeasonRecord: false, notes: 'local', teamScore: tie ? 38 : 42,
    ...buildSharedScheduleSourceUpdate({ sharedScheduleId, counterpartTeamId: peer.teamId, counterpartGameId: peer.gameId }) };
  const mirror = buildMirroredGamePayload({ sourceTeamId: ids.teamId, sourceGameId: ids.gameId,
    sourceGame: { ...h.game, status: 'completed' }, sharedScheduleId });
  h.records.set(peerTeam, [{ ownerId: 'other', adminEmails: ['owner@example.invalid'] }, { ...h.teamVersion }]);
  h.records.set(peerGame, [{ ...mirror, sharedScheduleId: sharedScheduleId.trim(), notes: 'peer',
    opponentScore: tie ? 38 : 42, teamScore: null }, { ...h.version }]);
  return h;
}

test('T5–T7: real mirrors from either end use role, not raw field position or value', async () => {
  for (const options of [{}, { legacy: true }, { tie: true }, { timed: true }, { legacy: true, publisher: true }]) {
    for (const from of [ids, peer]) {
      const h = await linked(options);
      const before = [h.game, h.record(peerGame)[0]];
      const draft = await h.begin(from);
      assert.deepEqual(Object.keys(draft).sort(), [
        'awayScore', 'expiresAt', 'homeScore', 'opponentScoreField', 'revision', 'scoreOrientation', 'teamScoreField'
      ]);
      const localPatch = { ...markers, [options.legacy ? 'homeScore' : 'awayScore']: 43, teamScore: 43 };
      const peerPatch = { ...markers, awayScore: 43, opponentScore: 43 };
      await h.save(draft.revision, { [from === ids ? draft.teamScoreField : draft.opponentScoreField]: 43 }, from);
      assert.deepEqual(h.writePaths, from === ids ? [gamePath, peerGame] : [peerGame, gamePath]);
      assert.deepEqual(h.writes, from === ids ? [localPatch, peerPatch] : [peerPatch, localPatch]);
      assert.deepEqual([h.game, h.record(peerGame)[0]], [{ ...before[0], ...localPatch }, { ...before[1], ...peerPatch }]);
      const next = await h.begin(from);
      await h.save(next.revision, { [next.teamScoreField]: 0, [next.opponentScoreField]: 1 }, from);
      const other = await h.begin(from === ids ? peer : ids);
      assert.equal(other[other.teamScoreField], 1);
      assert.equal(other[other.opponentScoreField], 0);
    }
  }
});

test('T7: single score corrections update existing zero aliases without filling nulls', async () => {
  const h = harness();
  h.game = { ...h.game, homeScore: 0, teamScore: 0, opponentScore: null };
  await h.save((await h.begin()).revision, { homeScore: 1, awayScore: 0 });
  assert.deepEqual(h.writes, [{ ...markers, homeScore: 1, awayScore: 0, teamScore: 1 }]);
  assert.equal(h.game.opponentScore, null);
});

test('T2–T4/T7: any ineligible counterpart blocks begin, save and a retried save', async () => {
  const { isLocallyEligible } = require('../final-game-correction.cjs');
  const unavailable = { code: 'failed-precondition', message: 'This game cannot be corrected.' };
  for (const from of [ids, peer]) {
    const target = from === ids ? peer : ids;
    const team = from === ids ? peerTeam : teamPath;
    const game = from === ids ? peerGame : gamePath;
    for (const [path, change] of [
      [team, () => null], [team, () => ({ ownerId: 'someone-else' })],
      [game, () => null],
      ...[
        { type: 'practice' }, { status: 'live', liveStatus: 'live' },
        { status: 'cancelled', liveStatus: 'Final' }, { status: 'Final', liveStatus: 'deleted' },
        { isDeleted: true }, { isCancelled: true }, { trackingEngine: 'diamond-v2' },
        { badgeScoreControl: true }, { isPublicProjection: true }, { homeScore: '38' },
        { sharedScheduleId: ' ' }, { sharedScheduleId: 123 }, { sharedScheduleId: 'different' },
        { sharedScheduleOpponentTeamId: null }, { sharedScheduleOpponentTeamId: target.teamId },
        { sharedScheduleOpponentGameId: 'wrong' }, { opponentTeamId: 'wrong' },
        { sharedScheduleSourceTeamId: 'third' }, { sharedScheduleSourceTeamId: target.gameId },
        { id: 'wrong' }, { teamId: 'wrong' }, { gameId: 'wrong' },
        { awayScore: 51 }, { opponentScore: '42' }, { teamScore: 99 }
      ].map((veto) => [game, (data) => ({ ...data, ...veto })])
    ]) {
      const h = await linked();
      const draft = await h.begin(from);
      const before = h.record(path);
      const blocked = [change(before[0]), before[1]];
      h.records.set(path, blocked);
      h.reads.length = 0;
      await assert.rejects(h.begin(from), unavailable);
      await assert.rejects(h.save(draft.revision, undefined, from), unavailable);
      if (path === team) assert.ok(!h.reads.includes(game));
      assert.equal(isLocallyEligible(h.record(from === ids ? gamePath : peerGame)[0], from), true);
      h.records.set(path, before);
      h.retry = () => h.records.set(path, blocked);
      await assert.rejects(h.save(draft.revision, undefined, from), unavailable);
      assert.deepEqual(h.writes, []);
    }
  }
  for (const gameId of ['shared_x', 'sharedh_x', 'shared::x', 'x/y']) {
    const h = await linked();
    h.game.sharedScheduleOpponentGameId = gameId;
    await assert.rejects(h.begin(), unavailable);
    assert.deepEqual(h.reads, [teamPath, gamePath]);
  }
  const h = await linked();
  h.game.opponentScore = '38';
  assert.equal(isLocallyEligible(h.game, ids), true);
  await assert.rejects(h.begin(), unavailable);
});

test('T9: linked drafts bind both team/game versions, direction, and expiry across retries', async () => {
  for (const path of [teamPath, gamePath, peerTeam, peerGame]) {
    const h = await linked();
    const { revision } = await h.begin();
    const [value, version] = h.record(path);
    h.records.set(path, [value, { ...version, nanoseconds: -1 }]);
    await assert.rejects(h.begin(), { code: path.startsWith(peerTeam) ? 'failed-precondition' : 'aborted' });
    h.records.set(path, [value, version]);
    h.retry = () => h.records.set(path, [value, { ...version, nanoseconds: version.nanoseconds + 1 }]);
    await assert.rejects(h.save(revision), { code: 'aborted' });
    assert.deepEqual(h.writes, []);
    await h.save((await h.begin()).revision);
  }
  const h = await linked();
  const { revision, expiresAt } = await h.begin();
  await assert.rejects(h.save(revision, undefined, peer), { code: 'aborted' });
  h.retry = () => { h.now = expiresAt; };
  await assert.rejects(h.save(revision), { code: 'aborted' });
  assert.deepEqual(h.writes, []);
});

test('T10: pair writes commit together; failed reads, staging, commits and lost replies stay opaque', async () => {
  const h = await linked();
  const draft = await h.begin();
  const unavailable = { code: 'unavailable', message: 'Score corrections are unavailable.' };
  for (const [fault, value] of [['readError', peerGame], ['updateError', peerGame], ['commitError', true]]) {
    h[fault] = value;
    await assert.rejects(h.save(draft.revision, { awayScore: 43 }), unavailable);
    delete h[fault];
    assert.equal((await h.begin()).awayScore, 42);
    assert.equal((await h.begin(peer)).awayScore, 42);
    assert.deepEqual(h.writes, []);
  }
  await assert.rejects(h.save(draft.revision, { homeScore: 38, awayScore: 43 }), { code: 'invalid-argument' });
  assert.deepEqual(h.writes, []);
  h.lostReply = true;
  await assert.rejects(h.save(draft.revision, { awayScore: 43 }), unavailable);
  assert.equal((await h.begin()).awayScore, 43);
  assert.equal((await h.begin(peer)).awayScore, 43);
  await assert.rejects(h.save(draft.revision, { awayScore: 43 }), { code: 'aborted' });
  assert.equal(h.writes.length, 2);
  h.lostReply = false;
  const sides = [ids, peer];
  const drafts = await Promise.all(sides.map((side) => h.begin(side)));
  const race = await Promise.allSettled(sides.map((side, i) => h.save(drafts[i].revision, { awayScore: 44 + i }, side)));
  assert.equal(race.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal(race.find(({ status }) => status === 'rejected').reason.code, 'aborted');
  assert.equal(h.game.awayScore, h.record(peerGame)[0].awayScore);
  assert.equal(h.writes.length, 4);
});

test('T11: committed linked scores and existing open slots do not send notifications', async () => {
  const h = await linked();
  const before = [h.game, h.record(peerGame)[0]];
  for (const game of before) {
    game.liveStatus = game.status === 'completed' ? 'live' : game.liveStatus;
    game.officiatingSelfAssignmentEnabled = true;
    game.officiatingSlots = [{ id: 'slot', position: 'Official', status: 'open' }];
  }
  await h.save((await h.begin()).revision, { awayScore: 43 });
  const { moduleExports, env, cleanup } = loadNotificationInternals({
    teamDoc: { ownerId: 'owner' }, parentUserIds: ['parent'],
    indexedTargets: [{ uid: 'parent', deviceId: 'device', token: 'test-token',
      categories: { schedule: true, liveScore: true, officiating: true } }]
  });
  try {
    for (const [i, [params, path, after]] of [[ids, gamePath, h.game], [peer, peerGame, h.record(peerGame)[0]]].entries()) {
      const ref = env.firestoreState.doc(path);
      const snapshot = (data) => ({ ref, exists: true, data: () => data });
      const change = { before: snapshot(before[i]), after: snapshot(after) };
      assert.equal(after.countsTowardSeasonRecord, false);
      assert.equal(await moduleExports.notifyGameUpdated(change, { params }), null);
      assert.equal(await moduleExports.notifyOpenOfficiatingSlots(change, { params }), null);
    }
    assert.deepEqual([env.messagingCalls, env.inboxWrites, env.auditWrites], [[], [], []]);
    assert.equal(env.counts.dedupTransactions, 0);
  } finally { cleanup(); }
});
