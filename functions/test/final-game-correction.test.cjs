'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { FieldPath, FieldValue } = require('firebase-admin/firestore');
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
const catalog = teamPath + '/statTrackerConfigs';
const publicStats = gamePath + '/aggregatedStats';
const privateStats = gamePath + '/privatePlayerStats';
const singleton = gamePath + '/teamStats/team';
const statReads = [catalog, publicStats, privateStats, singleton];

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
  h.staged = [];
  h.transactions = 0;
  h.record = (path) => h.records.get(path) ?? (path === gamePath ? [h.game, h.version] :
    path === teamPath ? [h.team, h.teamVersion] : [null, null]);
  const snapshot = (path) => {
    const [value, updateTime] = h.record(path);
    return { id: path.split('/').at(-1), ref: { path }, exists: value != null, data: () => value, updateTime };
  };
  const firestore = {
    collection: (path) => ({ path, constraints: [], orderBy: (field, direction) => ({ path, constraints: [{ field, direction }] }) }),
    doc: (path) => ({ path, get: async () => {
      assert.equal(path, 'securityPolicies/verifiedEmail');
      h.reads.push(path);
      return { exists: true, data: () => h.policy };
    } }),
    async runTransaction(run) {
      h.transactions++;
      for (;;) {
        const proposed = new Map();
        const seen = new Map();
        const result = await run({
          async get({ path, constraints }) {
            h.reads.push(path);
            if (h.holds?.has(path)) await h.holds.get(path);
            if (h.readError === path) throw new Error('read failed');
            if (constraints) {
              const records = [...h.records].filter(([key, [value]]) =>
                key.slice(0, key.lastIndexOf('/')) === path && value != null);
              const docs = (path.endsWith('/statTrackerConfigs')
                ? (await import('../../tests/fixtures/report-stat-catalog.js')).catalogEntries(records.map(
                  ([key, [value]]) => [key, value]), constraints)
                : records).map(([key]) => snapshot(key));
              for (const doc of docs) seen.set(doc.ref.path, JSON.stringify(doc.updateTime));
              return { docs, size: docs.length };
            }
            const snap = snapshot(path);
            seen.set(path, snap.updateTime && JSON.stringify(snap.updateTime));
            return snap;
          },
          update({ path }, ...args) {
            assert.ok(seen.has(path) && h.record(path)[0] && !proposed.has(path));
            h.staged.push([path, args]);
            if (h.updateError === path) throw new Error('update failed');
            proposed.set(path, args);
          }
        });
        if (h.retry) {
          const retry = h.retry;
          h.retry = null;
          retry();
          continue;
        }
        if (!proposed.size) return result;
        if (h.beforeCommit) await h.beforeCommit();
        if ([...seen].some(([path, v]) => v !== (h.record(path)[1] && JSON.stringify(h.record(path)[1])))) continue;
        if (h.commitError) throw new Error('commit failed');
        const committed = [...proposed].map(([path, [first, ...rest]]) => {
          const local = path === gamePath && !h.records.has(path);
          const [game, version] = h.record(path);
          const patch = first instanceof FieldPath ? { stats: { ...game.stats } } : first;
          if (first instanceof FieldPath) {
            const args = [first, ...rest];
            for (let i = 0; i < args.length; i += 2) {
              const [field, value] = args.slice(i, i + 2);
              assert.ok(field instanceof FieldPath);
              if (field.isEqual(new FieldPath('updatedAt'))) {
                assert.ok(path.endsWith('/teamStats/team'));
                assert.ok(value.isEqual(FieldValue.serverTimestamp()));
                patch.updatedAt = 'committed-server-time';
              } else {
                const key = Object.keys(game.stats).find((key) => field.isEqual(new FieldPath('stats', key)));
                assert.notEqual(key, undefined);
                patch.stats[key] = value;
              }
            }
          }
          const next = { ...game, ...patch };
          const bumped = { ...version, nanoseconds: version.nanoseconds + 1000 };
          return { path, patch, local, next, bumped };
        });
        for (const { path, patch, local, next, bumped } of committed) {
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
    assertSensitiveEmailVerified: guard, now: () => h.clock ? h.clock() : h.now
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
    h.records.set(publicStats + '/a', [{ stats: { points: 8 } }, h.version]);
    const draft = await h.begin();
    Object.assign(h, { team, user: user && { ...h.user, ...user }, reads: [] });
    const ctx = { auth: { ...context.auth, token: { ...context.auth.token, ...token } } };
    if (allowed) {
      assert.deepEqual(await h.begin(ids, ctx), draft);
      assert.deepEqual(await h.save(draft.revision, countPatch(), ids, ctx), { saved: true });
      assert.deepEqual((await h.begin(ids, ctx)).players[0].stats, { points: 0 });
    } else {
      const denial = { code: 'permission-denied', message: 'Team management required.' };
      await assert.rejects(h.begin(ids, ctx), denial);
      await assert.rejects(h.save(draft.revision, countPatch(), ids, ctx), denial);
      assert.equal(h.reads.some((path) => path === gamePath || statReads.includes(path)), false);
      assert.deepEqual(h.staged, []);
      assert.deepEqual(h.writes, []);
    }
  }
  const h = harness({ mode: 'enforce' });
  h.user.emailVerified = false;
  await assert.rejects(h.begin(), (e) => e.details?.reason === 'email-unverified');
  for (const ctx of [{}, { auth: { ...context.auth, token: { firebase: { sign_in_provider: 'anonymous' } } } }]) {
    await assert.rejects(h.begin(ids, ctx), { code: 'unauthenticated' });
    await assert.rejects(h.save('unused', countPatch(), ids, ctx), { code: 'unauthenticated' });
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
      expiresAt: h.now + 900000, revision: draft.revision, scoreEditable: true, players: [], teamStats: {} });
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
    assert.deepEqual(h.reads, Array.from({ length: 7 }, () => [teamPath, gamePath, ...statReads]).flat());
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
  h.records.set(teamPath + '/games/game-2', [h.game, h.version]);
  h.records.set('teams/team-2', [h.team, h.teamVersion]);
  h.records.set('teams/team-2/games/game-1', [h.game, h.version]);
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
    const localVeto = !require('../final-game-correction.cjs').isLocallyEligible(unsupported, ids);
    const attempt = [teamPath, gamePath, ...statReads];
    const rejected = localVeto ? [teamPath, gamePath] : attempt;
    assert.deepEqual(h.reads, [...attempt, ...rejected, ...rejected, ...attempt, ...rejected]);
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
        'awayScore', 'expiresAt', 'homeScore', 'opponentScoreField', 'players', 'revision', 'scoreEditable', 'scoreOrientation', 'teamScoreField', 'teamStats'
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
    assert.deepEqual(h.reads, [teamPath, gamePath, ...statReads]);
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
  for (const mixed of [false, true]) {
    const h = seedCounts(await linked());
    const before = [h.game, h.record(peerGame)[0]];
    for (const game of before) {
      game.liveStatus = game.status === 'completed' ? 'live' : game.liveStatus;
      game.officiatingSelfAssignmentEnabled = true;
      game.officiatingSlots = [{ id: 'slot', position: 'Official', status: 'open' }];
    }
    await h.save((await h.begin()).revision, { ...countPatch(), ...(mixed ? { awayScore: 43 } : {}) });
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
  }
});

test('D1/D5: opening a populated draft is read-only and score saves preserve counts', async () => {
  const h = harness();
  const row = { playerId: 'stored-id', name: 'Synthetic display label', stats: { points: 8 }, timeMs: 0 };
  const path = gamePath + '/aggregatedStats/player-a';
  h.records.set(path, [row, h.version]);
  const draft = await h.begin();
  const players = [{ playerId: 'player-a', stats: { points: 8 }, didNotPlay: false, timeMs: 0 }];
  assert.deepEqual(draft, { ...score, scoreOrientation: null, teamScoreField: 'homeScore',
    opponentScoreField: 'awayScore', expiresAt: h.now + 900000, revision: draft.revision,
    scoreEditable: true, players, teamStats: {} });
  assert.deepEqual(await h.begin(), draft);
  assert.deepEqual(h.writes, []);
  for (const patch of [{ players: [] }, { teamStats: {} }, { homeScore: 0, players: [] }]) {
    await assert.rejects(h.save(draft.revision, patch), { code: 'invalid-argument' });
  }
  assert.deepEqual(h.writes, []);
  await h.save(draft.revision);
  assert.deepEqual(h.record(path)[0], row);
  assert.deepEqual((await h.begin()).players, players);
  assert.deepEqual(h.writePaths, [gamePath]);
});

test('D8: score save retries bind even unselected stat snapshot versions', async () => {
  const h = harness();
  const path = gamePath + '/privatePlayerStats/player-a';
  h.records.set(path, [{ stats: { unconfigured: 1 } }, h.version]);
  const { revision } = await h.begin();
  h.retry = () => h.records.set(path, [h.record(path)[0], { ...h.version, nanoseconds: 1001 }]);
  await assert.rejects(h.save(revision), { code: 'aborted' });
  assert.deepEqual(h.writes, []);
  await h.save((await h.begin()).revision);
});

test('D2: drafts honor the ordered report catalog and distinguish explicit empty from null', async () => {
  const { reportCatalogCases } = await import('../../tests/fixtures/report-stat-catalog.js');
  const { normalizeStatTrackerConfig } = await import('../../js/stat-leaderboards.js');
  const { resolveLiveStatConfig } = await import('../../js/live-game-state.js');
  const { buildConfiguredStatFields } = await import('../../js/game-report-stats.js');
  for (const fixture of reportCatalogCases) {
    const h = harness();
    const stats = { points: 8, reb: 1, stl: 2 };
    h.team.sport = 'Basketball';
    Object.assign(h.game, fixture.game);
    h.records.set(publicStats + '/a', [{ stats }, h.version]);
    for (const [id, value] of fixture.rows) h.records.set(catalog + '/' + id, [value, h.version]);
    const ordered = fixture.rows.filter(([, value]) => Object.hasOwn(value, 'name')).sort(
      ([a, x], [b, y]) => x.name.localeCompare(y.name) || a.localeCompare(b));
    const resolved = resolveLiveStatConfig({ configs: ordered.map(([id, value]) =>
      normalizeStatTrackerConfig({ id, ...value })), ...h });
    const keys = resolved ? buildConfiguredStatFields(resolved.columns, [stats]).map(({ fieldName }) => fieldName)
      : ['points', 'reb'];
    const draft = await h.begin();
    assert.deepEqual(draft.players[0]?.stats ?? {}, Object.fromEntries(keys.filter((key) =>
      Object.hasOwn(stats, key)).map((key) => [key, stats[key]])), fixture.name);
  }
  const h = harness();
  h.records.set(catalog + '/a', [{ name: 'Bad', statDefinitions: [null] }, h.version]);
  await assert.rejects(h.begin(), { code: 'unavailable' });
});

test('D2: unnormalizable definitions in any named config block begin and score save', async (t) => {
  const { normalizeStatTrackerConfig } = await import('../../js/stat-leaderboards.js');
  const unavailable = { code: 'unavailable', message: 'Score corrections are unavailable.' };
  const fields = ['group', 'format', 'precision', 'rankingOrder', 'topStat'];
  for (const configId of ['selected', 'unselected']) {
    for (const field of fields) {
      await t.test(`${configId} config: ${field}`, async () => {
        const h = harness();
        h.game.statTrackerConfigId = 'selected';
        h.records.set(publicStats + '/a', [{ stats: { stl: 8 } }, h.version]);
        const config = { name: 'Catalog entry', columns: ['STL'], statDefinitions: [
          { id: 'reb', group: '', format: null, precision: 0, rankingOrder: '', topStat: false }
        ] };
        assert.doesNotThrow(() => normalizeStatTrackerConfig(config));
        for (const id of ['selected', 'unselected']) h.records.set(catalog + '/' + id, [config, h.version]);
        const draft = await h.begin();
        assert.deepEqual(draft.players[0].stats, { stl: 8 });

        const malformed = { ...config, statDefinitions: [
          { ...config.statDefinitions[0], [field]: { toString: 'invalid' } }
        ] };
        assert.throws(() => normalizeStatTrackerConfig(malformed), TypeError);
        const path = catalog + '/' + configId;
        h.records.set(path, [malformed, { ...h.version, nanoseconds: 1001 }]);
        await assert.rejects(h.save(draft.revision), unavailable);
        await assert.rejects(h.begin(), unavailable);
        assert.deepEqual(h.game, { ...final, statTrackerConfigId: 'selected' });
        assert.deepEqual(h.writePaths, []);

        h.records.set(path, [config, { ...h.version, nanoseconds: 1002 }]);
        await h.save((await h.begin()).revision);
        assert.deepEqual(h.writePaths, [gamePath]);
        assert.equal(h.game.homeScore, 0);
        assert.deepEqual(h.record(publicStats + '/a')[0].stats, { stl: 8 });
      });
    }
  }
});

test('D3: public count targets require the report-selected spelling', async () => {
  const { resolveReportStatColumns } = await import('../../js/game-report-stats.js');
  for (const { columns, stats, statKeys, expected } of [
    { columns: ['PTS', 'REB'], stats: { 'P-TS': 8, reb: 2, 'fou-ls': 3 },
      statKeys: ['pts', 'reb'], expected: { reb: 2 } },
    { columns: ['PTS', 'REB'], stats: { points: 8, reb: 2, fouls: 3 },
      statKeys: ['points', 'reb', 'fouls'], expected: { points: 8, reb: 2, fouls: 3 } },
    { columns: ['P-TS', 'REB'], stats: { 'P-TS': 8, reb: 2 },
      statKeys: ['p-ts', 'reb'], expected: { reb: 2 } },
    { columns: ['P-TS', 'REB'], stats: { 'p-ts': 8, reb: 2 },
      statKeys: ['p-ts', 'reb'], expected: { 'p-ts': 8, reb: 2 } },
    { columns: ['PTS', 'REB'], stats: { Points: 8, reb: 2 },
      statKeys: ['points', 'reb'], expected: { reb: 2 } },
    { columns: ['PTS', 'REB'], stats: { PTS: 8, pts: 1, reb: 2 },
      statKeys: ['pts', 'reb'], expected: { reb: 2 } },
    { columns: null, stats: { Points: 8, reb: 2 }, expected: { Points: 8, reb: 2 } },
    { columns: ['PTS', 'REB'], stats: { pts: 8, 'P-TS': null, reb: 2 },
      statKeys: ['pts', 'reb'], expected: { reb: 2 } },
    { columns: null, stats: { 'P-TS': 8, reb: 2 }, expected: { reb: 2 } }
  ]) {
    const h = harness();
    if (columns) {
      h.records.set(catalog + '/a', [{ name: 'Config', columns }, h.version]);
      assert.deepEqual(resolveReportStatColumns({
        statsMap: { a: stats }, resolvedConfig: { columns }
      }).statKeys, statKeys);
    }
    h.records.set(publicStats + '/a', [{ stats }, h.version]);
    assert.deepEqual((await h.begin()).players, [
      { playerId: 'a', stats: expected, didNotPlay: false, timeMs: null }
    ]);
    assert.deepEqual(h.writes, []);
  }
});

for (const [displaced, shared] of [
  ['PTS', 'Goals'], ['Goals', 'PTS'], ['PTS', 'Points'], ['Block', 'Blocks'], ['Foul', 'Fouls']
]) {
  for (const pair of [[displaced, shared], [shared, displaced]]) {
    test(`D3: ${pair.join('/')} cannot share React winner ${shared} after dropping ${displaced}`, async () => {
      const { buildConfiguredStatFields } = await import('../../js/game-report-stats.js');
      const h = harness();
      const columns = [...pair, 'REB'];
      const key = shared.toLowerCase();
      const a = { [displaced.toLowerCase()]: {} };
      const b = { [key]: 8, reb: 2 };
      const winners = (rows) => buildConfiguredStatFields(columns, rows).map(({ fieldName }) => fieldName);
      assert.deepEqual(winners([a, b]), columns.map((column) => column.toLowerCase()));
      assert.deepEqual(winners([{}, b]), [key, key, 'reb']);
      h.records.set(catalog + '/a', [{ name: 'Config', columns }, h.version]);
      h.records.set(publicStats + '/a', [{ stats: a }, h.version]);
      h.records.set(publicStats + '/b', [{ stats: b }, h.version]);
      const players = [{ playerId: 'b', stats: { reb: 2 }, didNotPlay: false, timeMs: null }];
      assert.deepEqual((await h.begin()).players, players);
      h.records.delete(publicStats + '/a'); // Both reports now have duplicate winners.
      assert.deepEqual((await h.begin()).players, players);
      assert.deepEqual(h.writes, []);
    });
  }
}

test('D3/D6: a shared React winner cannot rescue a score veto, even with a derived competing column', async () => {
  const h = harness();
  h.game.teamScore = 99;
  h.records.set(catalog + '/a', [{ name: 'Config', columns: ['PTS', 'Goals'],
    statDefinitions: [{ id: 'pts', formula: 'goals * 2' }] }, h.version]);
  h.records.set(publicStats + '/a', [{ stats: { pts: {} } }, h.version]);
  h.records.set(publicStats + '/b', [{ stats: { goals: 8 } }, h.version]);
  await assert.rejects(h.begin(), { code: 'failed-precondition' });
  h.records.set(publicStats + '/a', [{ stats: { pts: null } }, h.version]);
  const draft = await h.begin();
  assert.equal(draft.scoreEditable, false);
  assert.deepEqual(draft.players, [{ playerId: 'b', stats: { goals: 8 }, didNotPlay: false, timeMs: null }]);
  assert.deepEqual(h.writes, []);
});

test('D3: implicit fouls requires the literal key in both report projections', async () => {
  const { resolveReportStatColumns } = await import('../../js/game-report-stats.js');
  for (const [explicit, stats, other, selected] of [
    [false, { Fouls: 2, reb: 3 }, {}, false],
    [false, { Fouls: 2, reb: 3 }, { fouls: {} }, false],
    [false, { fouls: 2, reb: 3 }, {}, true],
    [true, { Fouls: 2, reb: 3 }, {}, true],
    [true, { fouls: 2, reb: 3 }, {}, true]
  ]) {
    const h = harness();
    const config = { name: 'Config', columns: explicit ? ['PTS', 'REB', 'Fouls'] : ['PTS', 'REB'] };
    h.records.set(catalog + '/a', [config, h.version]);
    h.records.set(publicStats + '/a', [{ stats }, h.version]);
    h.records.set(publicStats + '/b', [{ stats: other }, h.version]);
    const reportsFouls = (b) => resolveReportStatColumns({
      statsMap: { a: stats, b }, resolvedConfig: config
    }).statKeys.includes('fouls');
    assert.equal(reportsFouls(other), selected || Object.hasOwn(other, 'fouls'));
    assert.equal(reportsFouls({}), selected); // The React projection drops the object-valued leaf.
    assert.deepEqual((await h.begin()).players, [
      { playerId: 'a', stats: selected && Object.hasOwn(stats, 'fouls') ? stats : { reb: 3 }, didNotPlay: false, timeMs: null }
    ]);
  }
});

test('D3: implicit fouls cannot replace a disagreeing configured Foul column', async () => {
  const h = harness();
  h.records.set(catalog + '/a', [{ name: 'Config', columns: ['Foul', 'REB'] }, h.version]);
  h.records.set(publicStats + '/a', [{ stats: { foul: {} } }, h.version]);
  h.records.set(publicStats + '/b', [{ stats: { fouls: 2, reb: 0 } }, h.version]);
  assert.deepEqual((await h.begin()).players, [
    { playerId: 'b', stats: { reb: 0 }, didNotPlay: false, timeMs: null }
  ]);
});

test('D3: implicit fouls selects only literal player keys even when another row adds the column', async () => {
  const { resolveReportStatColumns } = await import('../../js/game-report-stats.js');
  const h = harness();
  const statsMap = { a: { Fouls: 7 }, b: { fouls: 2 }, c: { FOULS: 5, reb: 0 } };
  for (const [id, stats] of Object.entries(statsMap)) {
    h.records.set(publicStats + '/' + id, [{ stats }, h.version]);
  }
  const config = { name: 'Config', columns: ['PTS', 'REB'] };
  h.records.set(catalog + '/a', [config, h.version]);
  const { statKeys } = resolveReportStatColumns({ statsMap, resolvedConfig: config });
  assert.deepEqual(statKeys, ['pts', 'reb', 'fouls']);
  assert.deepEqual(Object.values(statsMap).map((stats) => stats[statKeys[2]]), [undefined, 2, undefined]);
  const expected = [
    { playerId: 'b', stats: { fouls: 2 }, didNotPlay: false, timeMs: null },
    { playerId: 'c', stats: { reb: 0 }, didNotPlay: false, timeMs: null }
  ];
  assert.deepEqual((await h.begin()).players, expected);
  h.records.set(catalog + '/a', [{ ...config, columns: [...config.columns, 'Fouls'] }, h.version]);
  assert.deepEqual((await h.begin()).players, expected);
  assert.deepEqual(h.writes, []);
});

test('D3/D6: configured public counts must come from the exact report cell on each player', async () => {
  const { resolveReportStatColumns } = await import('../../js/game-report-stats.js');
  const h = harness();
  const config = { name: 'Config', columns: ['REB', 'Fouls'] };
  const statsMap = { a: { Fouls: 7, reb: 3 }, b: { fouls: 2, reb: 4 } };
  const { statKeys } = resolveReportStatColumns({ statsMap, resolvedConfig: config });
  assert.deepEqual(statKeys, ['reb', 'fouls']);
  assert.deepEqual(Object.values(statsMap).map((stats) => statKeys.map((key) => stats[key])), [[3, undefined], [4, 2]]);
  h.records.set(catalog + '/a', [config, h.version]);
  h.records.set(publicStats + '/a', [{ stats: statsMap.a }, h.version]);
  h.records.set(publicStats + '/b', [{ stats: statsMap.b }, h.version]);
  assert.deepEqual((await h.begin()).players, [
    { playerId: 'a', stats: { reb: 3 }, didNotPlay: false, timeMs: null },
    { playerId: 'b', stats: { fouls: 2, reb: 4 }, didNotPlay: false, timeMs: null }
  ]);
  // A case-folded winner still displaces a lower-priority alias on another player.
  h.records.set(catalog + '/a', [{ name: 'Config', columns: ['PTS', 'REB'] }, h.version]);
  h.records.set(publicStats + '/a', [{ stats: { PTS: 7 } }, h.version]);
  h.records.set(publicStats + '/b', [{ stats: { points: 2, reb: 4 } }, h.version]);
  assert.deepEqual((await h.begin()).players, [
    { playerId: 'b', stats: { reb: 4 }, didNotPlay: false, timeMs: null }
  ]);
  h.game.teamScore = 99;
  h.records.set(catalog + '/a', [config, h.version]);
  h.records.delete(publicStats + '/b');
  h.records.set(publicStats + '/a', [{ stats: { Fouls: 7 } }, h.version]);
  await assert.rejects(h.begin(), { code: 'failed-precondition' });
  assert.deepEqual(h.writes, []);
});

test('D3: blank acronyms retain report definition policy and duplicate checks', async () => {
  const { normalizeStatTrackerConfig } = await import('../../js/stat-leaderboards.js');
  const points = { label: ' Points ', acronym: '   ' };
  for (const statDefinitions of [
    [{ ...points, formula: 'reb+1' }], [{ ...points, visibility: 'private' }],
    [{ ...points, scope: 'team' }], [{ id: 'points' }, points]
  ]) {
    const h = harness();
    const config = { name: 'Config', columns: ['PTS', 'REB'], statDefinitions };
    const policy = normalizeStatTrackerConfig(config).statDefinitions.find(({ id }) => id === 'points');
    assert.equal(policy.acronym, 'Points');
    assert.ok(policy.type === 'derived' || policy.visibility === 'private' ||
      policy.scope === 'team' || statDefinitions.length > 1);
    h.records.set(catalog + '/a', [config, h.version]);
    h.records.set(publicStats + '/a', [{ stats: { points: 8, reb: 2 } }, h.version]);
    h.records.set(privateStats + '/b', [{ stats: { points: 4 } }, h.version]);
    h.records.set(singleton, [{ stats: { points: 5 } }, h.version]);
    const draft = await h.begin();
    const players = [{ playerId: 'a', stats: { reb: 2 }, didNotPlay: false, timeMs: null }];
    if (policy.visibility === 'private') {
      players.push({ playerId: 'b', stats: { points: 4 }, didNotPlay: false, timeMs: null });
    }
    assert.deepEqual(draft.players, players);
    assert.deepEqual(draft.teamStats, policy.scope === 'team' ? { points: 5 } : {});
  }
});

for (const [store, path, policy] of [
  ['public', publicStats + '/a', {}], ['private', privateStats + '/a', { visibility: 'private' }],
  ['team', singleton, { scope: 'team' }]
]) {
  function configured(columns) {
    const h = harness();
    h.records.set(catalog + '/a', [{ name: 'Config', columns,
      statDefinitions: columns.map((id) => ({ id, ...policy })) }, h.version]);
    return h;
  }

  function checkTargets(draft, stats) {
    assert.deepEqual(draft.players, store === 'team' ? [] : [
      { playerId: 'a', stats, didNotPlay: false, timeMs: null }
    ]);
    assert.deepEqual(draft.teamStats, store === 'team' ? stats : {});
  }

  for (const [key, alias] of [['block', 'blocks'], ['steals', 'steal'], ['points', 'goals']]) {
    test(`D3/D6: ${store} ${key} collides with ${alias} before filtering stale or invalid leaves`, async () => {
      const { buildConfiguredStatFields } = await import('../../js/game-report-stats.js');
      const h = configured([key, 'reb']);
      const duplicate = { [alias]: null };
      assert.equal(buildConfiguredStatFields([key], [duplicate])[0].fieldName, alias);
      const stats = { [key]: 3, reb: 2 };
      h.records.set(path, [{ stats }, h.version]);
      // A different player or the separate player collection cannot disqualify this target.
      h.records.set(publicStats + (store === 'team' ? '/a' : '/b'), [{ stats: duplicate }, h.version]);
      checkTargets(await h.begin(), stats);
      const collide = (counts) => {
        if (store === 'team') {
          h.records.set(path, [{ stats: { ...counts, ...duplicate } }, h.version]);
        } else {
          h.records.set(path, [{ stats: counts }, h.version]);
          const opposite = store === 'private' ? publicStats : privateStats;
          h.records.set(opposite + '/a', [{ stats: duplicate, liveStatsVersion: 1, liveStatsEpoch: 'id:old' }, h.version]);
        }
      };
      collide(stats);
      checkTargets(await h.begin(), { reb: 2 });
      h.game.teamScore = 99;
      collide({ [key]: 3 });
      await assert.rejects(h.begin(), { code: 'failed-precondition' });
      assert.deepEqual(h.writes, []);
    });
  }

  test(`D3/D6: ${store} identity and reset metadata cannot supply a count`, async () => {
    const stats = { playernumber: 21, player_number: 21, gameid: 23, game_id: 23,
      liveresetat: 12345, live_reset_at: 12345, livereseteventid: 1, live_reset_event_id: 1, reb: 3 };
    const h = configured(Object.keys(stats));
    h.records.set(path, [{ stats }, h.version]);
    checkTargets(await h.begin(), { reb: 3 });
    h.game.teamScore = 99;
    h.records.set(path, [{ stats: { playernumber: 21 } }, h.version]);
    await assert.rejects(h.begin(), { code: 'failed-precondition' });
    assert.deepEqual(h.writes, []);
  });
}

test('D3: clock and revision metadata are not counts in any store', async () => {
  const stats = { reb: 2, clockMs: 1, liveClockMs: 2, gameClockMs: 3, game_clock: 4, shotClockMs: 5,
    timeMs: 6, liveStatsVersion: 7, diamondSourceRevision: 8, source_revision: 9, diamondCoverage: 10, savedClockMs: 11 };
  for (const [path, policy] of [[publicStats + '/a', {}], [privateStats + '/a', { visibility: 'private' }],
    [singleton, { scope: 'team' }]]) {
    const h = harness();
    const columns = Object.keys(stats);
    h.records.set(catalog + '/a', [{ name: 'Config', columns,
      statDefinitions: columns.map((id) => ({ id, ...policy })) }, h.version]);
    h.records.set(path, [{ stats }, h.version]);
    const draft = await h.begin();
    assert.deepEqual(draft.players, path === singleton ? [] : [
      { playerId: 'a', stats: { reb: 2 }, didNotPlay: false, timeMs: null }
    ]);
    assert.deepEqual(draft.teamStats, path === singleton ? { reb: 2 } : {});
    if (path === publicStats + '/a') {
      const lowercase = Object.fromEntries(columns.map((key) => [key.toLowerCase(), stats[key]]));
      h.records.set(path, [{ stats: lowercase }, h.version]);
      assert.deepEqual((await h.begin()).players, draft.players);
    }
  }
});

test('D3/D4: preserve exact private and team keys, respect both epochs and count invalid collisions', async () => {
  const h = harness();
  Object.assign(h.game, { liveResetEventId: ' reset ', liveResetAt: 1234, statTrackerConfigId: ' override ' });
  const stamp = { liveStatsVersion: 1, liveStatsEpoch: 'id:reset' };
  const put = (path, row) => h.records.set(path, [row, h.version]);
  put(catalog + '/actual', { id: ' override ', name: 'Config', columns: ['PTS', 'REB', 'STL', 'TimeMs'],
    statDefinitions: [
      { id: 'coach_note', visibility: 'private' }, { id: 'coachnote', visibility: 'private' },
      { id: 'STL', formula: 'reb + 1' }, { id: 'Turnovers', scope: 'team' },
      { id: 'duplicate', visibility: 'private' }, { id: 'Duplicate', visibility: 'private' }
    ] });
  put(catalog + '/other', { name: 'Other', columns: ['AST'] });
  put(publicStats + '/a', { ...stamp, timeMs: 0, stats: { points: 8, reb: 0, stl: 1, TimeMs: 5 } });
  put(privateStats + '/a', { liveStatsVersion: 1, stats: { pts: null, Coach_Note: 2 } });
  put(privateStats + '/b', { ...stamp, stats: { Coach_Note: 0, coachnote: 2, duplicate: 9 } });
  put(singleton, { ...stamp, stats: { Turnovers: 3, reb: 4, 'turn.overs': 5 } });
  const playerA = { playerId: 'a', stats: { reb: 0 }, didNotPlay: false, timeMs: 0 };
  const playerB = { playerId: 'b', stats: { Coach_Note: 0, coachnote: 2 }, didNotPlay: false, timeMs: null };
  assert.deepEqual((await h.begin()).players, [playerA, playerB]);
  assert.deepEqual((await h.begin()).teamStats, {});
  put(singleton, { ...stamp, stats: { Turnovers: 3, reb: 4 } });
  assert.deepEqual((await h.begin()).teamStats, { Turnovers: 3 });
  for (const marker of [{ didNotPlay: true }, { participated: false }, { participationStatus: 'did-not-appear' }]) {
    put(privateStats + '/a', { ...marker, liveStatsEpoch: null });
    assert.deepEqual((await h.begin()).players, [playerB]);
  }
  put(privateStats + '/a', { ...stamp, stats: { pts: -1 } });
  h.team.excludePlayingTime = true;
  assert.deepEqual((await h.begin()).players, [{ ...playerA, timeMs: null }, playerB]);
});

test('D6: a score veto leaves a local-only draft, not a score write or peer stat read', async () => {
  const h = await linked();
  h.records.set(publicStats + '/a', [{ stats: { points: 8 } }, h.version]);
  h.records.set(peerGame + '/aggregatedStats/a', [{ stats: { points: 99 } }, h.version]);
  const editable = await h.begin();
  const peerAccess = h.record(peerTeam);
  h.records.set(peerTeam, [{ ownerId: 'other' }, peerAccess[1]]);
  h.reads.length = 0;
  const localOnly = await h.begin();
  assert.deepEqual(localOnly, { ...editable, revision: localOnly.revision,
    scoreEditable: false, teamScoreField: null, opponentScoreField: null });
  assert.deepEqual(h.reads, [teamPath, gamePath, peerTeam, ...statReads]);
  await assert.rejects(h.save(editable.revision), { code: 'aborted' });
  await assert.rejects(h.save(localOnly.revision), { code: 'failed-precondition' });
  h.records.set(peerTeam, peerAccess);
  await assert.rejects(h.save(localOnly.revision), { code: 'aborted' });
  assert.deepEqual(h.writes, []);
  assert.equal(h.reads.some((path) => path.startsWith(peerGame + '/')), false);
});

test('D7: pending and rejected stat reads cannot acknowledge begin or save', async () => {
  for (const path of statReads) {
    const h = harness();
    const { revision } = await h.begin();
    for (const invoke of [h.begin, () => h.save(revision)]) {
      const { promise, reject } = Promise.withResolvers();
      h.holds = new Map([[path, promise]]);
      let done = false;
      const pending = invoke().finally(() => { done = true; });
      await new Promise(setImmediate);
      assert.equal(done, false);
      assert.deepEqual(h.writes, []);
      h.holds.clear();
      assert.equal((await h.begin()).scoreEditable, true);
      reject(new Error('private read detail'));
      await assert.rejects(pending, { code: 'unavailable', message: 'Score corrections are unavailable.' });
    }
  }
});

test('D8: membership, including explicit singleton absence and newly named configs, is bound', async () => {
  for (const [path, data] of [[catalog + '/a', { name: 'New', columns: [] }],
    [publicStats + '/a', { stats: {} }], [privateStats + '/a', { stats: {} }], [singleton, { stats: {} }]]) {
    const h = harness();
    if (path.startsWith(catalog)) h.records.set(path, [{ columns: [] }, h.version]);
    for (const change of [() => h.records.set(path, [data, h.version]), () => h.records.delete(path)]) {
      const { revision } = await h.begin();
      h.retry = change;
      await assert.rejects(h.save(revision), { code: 'aborted' });
      assert.deepEqual(h.writes, []);
    }
    h.records.set(path, [data, null]);
    await assert.rejects(h.begin(), { code: 'aborted' });
  }
});

const countPatch = (stats = { points: 0 }, playerId = 'a') => ({ players: [{ playerId, stats }] });
const put = (h, path, data) => h.records.set(path, [data, h.version]);
const store = (h) => structuredClone(Object.fromEntries([[teamPath, h.team], [gamePath, h.game],
  ...[...h.records].map(([path, [row]]) => [path, row])]));
const invalidPatch = { code: 'invalid-argument', message: 'Invalid score correction.' };

function seedCounts(h, path = gamePath, team = teamPath) {
  put(h, team + '/statTrackerConfigs/main', { name: 'Config', columns: ['PTS', 'REB', 'STL'],
    statDefinitions: [{ id: 'Coach_Note', visibility: 'private' },
      { id: 'Turnovers!', scope: 'team', visibility: 'public' }, { id: 'STL', formula: 'reb + 1' }] });
  put(h, path + '/aggregatedStats/a', { playerId: 'stored-id', timeMs: 0, stats: { points: 8, reb: 0, stl: 1 } });
  put(h, path + '/aggregatedStats/b', { stats: { points: 4, Fouls: 7 } });
  put(h, path + '/privatePlayerStats/a', { stats: { Coach_Note: 2, reb: 9 } });
  put(h, path + '/teamStats/team', { updatedAt: 'old', stats: { 'Turnovers!': 3, points: 9 } });
  put(h, path + '/events/untouched', { value: 1 });
  return h;
}

test('C2: exact leaf updates preserve storage scope, siblings and prior edits', async () => {
  const h = seedCounts(harness());
  const expected = store(h);
  const save = async (patch, paths) => {
    h.staged.length = 0;
    assert.deepEqual(await h.save((await h.begin()).revision, patch), { saved: true });
    assert.deepEqual(h.staged.map(([path]) => path).sort(), paths.sort());
    assert.deepEqual(store(h), expected);
  };
  Object.assign(expected[gamePath], markers, { homeScore: 0 });
  await save({ homeScore: 0 }, [gamePath]);
  // Open up the previously colliding rebound leaf.
  put(h, privateStats + '/a', { stats: { Coach_Note: 2 } });
  expected[privateStats + '/a'].stats = { Coach_Note: 0 };
  Object.assign(expected[publicStats + '/a'].stats, { points: 0, reb: Number.MAX_SAFE_INTEGER });
  expected[publicStats + '/b'].stats.points = 5;
  await save({ players: [{ playerId: 'a', stats: { points: 0, reb: Number.MAX_SAFE_INTEGER, Coach_Note: 0 } },
    { playerId: 'b', stats: { points: 5 } }] }, [gamePath, publicStats + '/a', publicStats + '/b', privateStats + '/a']);
  expected[singleton].stats['Turnovers!'] = 0;
  expected[singleton].updatedAt = 'committed-server-time';
  await save({ teamStats: { 'Turnovers!': 0 } }, [gamePath, singleton]);
  const reopened = await h.begin();
  assert.deepEqual(reopened.players.map(({ stats, timeMs }) => [stats, timeMs]),
    [[{ points: 0, reb: Number.MAX_SAFE_INTEGER, Coach_Note: 0 }, 0], [{ points: 5 }, null]]);
  assert.deepEqual(reopened.teamStats, { 'Turnovers!': 0 });
});

test('C3: malformed or unoffered leaves reject the whole patch before staging', async () => {
  const h = seedCounts(harness());
  const before = store(h);
  const draft = await h.begin();
  const a = { playerId: 'a', stats: { points: 0 } };
  const invalid = [
    { players: [, a] }, { players: [a, a] }, { players: [a, { ...a, visibility: 'public' }] },
    { players: [a, { ...a, playerId: 'stored-id' }] }, { players: [a, { ...a, playerId: 'bad/id' }] },
    { players: [a, { playerId: 'b', stats: {} }] }, { ...countPatch(), teamStats: [] },
    { ...countPatch(), teamStats: Object.create({ 'Turnovers!': 0 }) }, { ...countPatch(), peer: {} },
    ...['Points', 'CoachNote', 'reb', 'stl', 'stats.points', 'stats/points', '__proto__', '__key__', 'prototype', 'constructor']
      .map((key) => countPatch({ points: 0, [key]: 1 })),
    ...[-1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, '3', true, null, {}, 2]
      .map((value) => countPatch({ points: 0, Coach_Note: value })),
    { ...countPatch(), teamStats: { 'Turnovers!': 0, points: 7 } },
    { players: [a, { playerId: 'b', stats: { Fouls: 1 } }] }
  ];
  for (const patch of invalid) await assert.rejects(h.save(draft.revision, patch), invalidPatch);
  assert.deepEqual(h.staged, []);
  assert.deepEqual(store(h), before);
  assert.deepEqual(await h.begin(), draft);
});

for (const [scope, path, validKey] of [
  ['public', publicStats + '/a', 'points'],
  ['private', privateStats + '/a', 'Coach_Note'],
  ['team', singleton, 'Turnovers!']
]) {
  test('C3: configured reserved leaves stay read-only in ' + scope + ' stats', async () => {
    const h = seedCounts(await linked());
    const config = h.record(catalog + '/main')[0];
    const names = ['eventId', 'createdBy', 'clientCreatedAt', 'scoreOrientation', 'score_orientation',
      'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toString', 'valueOf', 'toLocaleString'];
    const keys = scope === 'public' ? names.map((key) => key.toLowerCase()) : names;
    if (scope === 'public') config.columns.push(...keys);
    else config.statDefinitions.push(...keys.map((id) => ({ id, scope: scope === 'team' ? 'team' : 'player',
      visibility: 'private' })));
    const row = h.record(path)[0];
    Object.assign(row.stats, Object.fromEntries(keys.map((key) => [key, 5])));
    const before = store(h);
    const draft = await h.begin();
    const offered = scope === 'team' ? draft.teamStats : draft.players[0].stats;
    const patch = (key) => scope === 'team' ? { teamStats: { [key]: 0 } } : countPatch({ [key]: 0 });
    for (const key of keys) {
      await assert.rejects(h.save(draft.revision, { ...patch(key), awayScore: 0 }), invalidPatch, key);
      assert.equal(Object.hasOwn(offered, key), false, key);
    }
    assert.deepEqual(h.staged, []);
    assert.deepEqual(store(h), before);

    assert.deepEqual(await h.save(draft.revision, patch(validKey)), { saved: true });
    before[path].stats[validKey] = 0;
    if (scope === 'team') before[path].updatedAt = 'committed-server-time';
    Object.assign(before[gamePath], markers);
    assert.deepEqual(store(h), before);
  });
}

test('C3: unavailable due to DNP, epoch, or absent row is not a writable leaf', async () => {
  for (const change of [
    (h) => put(h, publicStats + '/a', { didNotPlay: true, stats: { points: 8 } }),
    (h) => put(h, privateStats + '/a', { didNotPlay: true, stats: { Coach_Note: 2 } }),
    (h) => put(h, publicStats + '/a', { liveStatsVersion: 1, stats: { points: 8 } }),
    (h) => h.records.delete(publicStats + '/a'),
    (h) => { h.game.liveResetEventId = 'reset'; }
  ]) {
    const h = seedCounts(harness());
    change(h);
    const before = store(h);
    await assert.rejects(h.save((await h.begin()).revision, { ...countPatch(), homeScore: 0 }), invalidPatch);
    assert.deepEqual(h.staged, []);
    assert.deepEqual(store(h), before);
  }
  const h = harness();
  const long = 'exact_' + 'count'.repeat(30);
  put(h, publicStats + '/a', { stats: { Points: 8 } });
  await h.save((await h.begin()).revision, countPatch({ Points: 0 }));
  assert.deepEqual((await h.begin()).players[0].stats, { Points: 0 });
  put(h, catalog + '/a', { name: 'Config', columns: ['Fouls', long] });
  put(h, publicStats + '/a', { stats: { fouls: 2, [long]: 6 } });
  await h.save((await h.begin()).revision, countPatch({ fouls: 0, [long]: 0 }));
  assert.deepEqual((await h.begin()).players[0].stats, { fouls: 0, [long]: 0 });
});

test('C4: count-only is local; fresh mixed saves mirror the score from either end', async () => {
  const { getTeamScorePair } = await import('../../js/season-record.js');
  const report = readFileSync(require.resolve('../../game.html'), 'utf8');
  const header = new Function('getTeamScorePair', report.slice(
    report.indexOf('        function resolveGameReportScoreView('),
    report.indexOf('        function formatMMSS(')
  ) + 'return resolveGameReportScoreView;')(getTeamScorePair);
  for (const { options, initialScore, aliasFree } of [
    { options: {}, initialScore: [38, 42] },
    { options: { legacy: true }, initialScore: [42, 38] },
    { options: { tie: true }, initialScore: [38, 38] },
    { options: {}, initialScore: [38, 42], aliasFree: true },
  ]) {
    for (const [from, other, local, remote] of [[ids, peer, gamePath, peerGame], [peer, ids, peerGame, gamePath]]) {
      const h = seedCounts(seedCounts(await linked(options)), peerGame, peerTeam);
      assert.deepEqual([h.game.homeScore, h.game.awayScore], initialScore);
      if (aliasFree) {
        for (const game of [h.game, h.record(peerGame)[0]]) {
          delete game.teamScore;
          delete game.opponentScore;
        }
      }
      const path = local + '/aggregatedStats/a';
      const expected = store(h);
      expected[path].stats.points = 0;
      Object.assign(expected[local], markers);
      await h.save((await h.begin(from)).revision, countPatch(), from);
      assert.deepEqual(h.writePaths, [path, local]);
      assert.deepEqual(store(h), expected);
      const draft = await h.begin(from);
      const counterpart = await h.begin(other);
      const changedRole = from === ids ? 'teamScore' : 'opponentScore';
      const remoteRole = from === ids ? 'opponentScore' : 'teamScore';
      const field = draft[changedRole + 'Field'];
      const otherField = counterpart[remoteRole + 'Field'];
      for (const [game, alias, raw] of [[expected[local], changedRole, field], [expected[remote], remoteRole, otherField]]) {
        Object.assign(game, markers, { [raw]: 0 });
        if (game[alias] != null) game[alias] = 0;
      }
      expected[path].stats.points = 1;
      await h.save(draft.revision, { ...countPatch({ points: 1 }), [field]: 0 }, from);
      assert.deepEqual(store(h), expected);
      assert.deepEqual(h.writePaths.slice(2), [path, local, remote]);
      assert.equal((await h.begin(from)).players[0].stats.points, 1);
      assert.equal((await h.begin(other)).players[0].stats.points, 8);
      assert.equal((await h.begin(from))[field], 0);
      assert.equal((await h.begin(other))[otherField], 0);
      assert.equal(header(h.record(local)[0])[changedRole], 0);
      assert.equal(header(h.record(remote)[0])[remoteRole], 0);
    }
  }
});

test('C5: definitive score vetoes permit local counts but reject fresh mixed saves', async () => {
  for (const mutate of [
    (h) => { h.game.teamScore = 0; },
    (h) => put(h, peerGame, { ...h.record(peerGame)[0], opponentScore: 0 }),
    (h) => put(h, peerGame, { ...h.record(peerGame)[0], sharedScheduleId: 'broken' }),
    (h) => put(h, peerGame, { ...h.record(peerGame)[0], isPublicProjection: true }),
    (h) => h.records.delete(peerGame),
    (h) => put(h, peerTeam, { ownerId: 'other' })
  ]) {
    const h = seedCounts(await linked());
    mutate(h);
    const draft = await h.begin();
    assert.deepEqual([draft.scoreEditable, draft.teamScoreField, draft.opponentScoreField], [false, null, null]);
    await h.save(draft.revision, countPatch());
    assert.deepEqual(h.writePaths, [publicStats + '/a', gamePath]);
    const current = await h.begin();
    const before = store(h);
    h.staged.length = 0;
    await assert.rejects(h.save(current.revision, { ...countPatch({ points: 1 }), awayScore: 0 }),
      { code: 'failed-precondition' });
    assert.deepEqual(h.staged, []);
    assert.deepEqual(store(h), before);
  }
  const h = seedCounts(await linked());
  const draft = await h.begin();
  const peerAccess = h.record(peerTeam);
  put(h, peerTeam, { ownerId: 'other' });
  await assert.rejects(h.save(draft.revision, mixedPatch), { code: 'aborted' });
  const localOnly = await h.begin();
  h.records.set(peerTeam, peerAccess);
  await assert.rejects(h.save(localOnly.revision, mixedPatch), { code: 'aborted' });
  h.readError = peerGame;
  await assert.rejects(h.save(draft.revision, countPatch()), unavailable);
  assert.deepEqual(h.staged, []);
  const single = seedCounts(harness());
  single.game.teamScore = 0;
  assert.equal((await single.begin()).scoreEditable, false);
  await single.save((await single.begin()).revision, countPatch());
  assert.equal(single.game.teamScore, 0);
});

const mixedPatch = { ...countPatch(), awayScore: 0 };
const unavailable = { code: 'unavailable', message: 'Score corrections are unavailable.' };

test('C6: held local, peer and stat reads never acknowledge early or overwrite a newer reset', async () => {
  for (const path of [teamPath, gamePath, peerTeam, peerGame, ...statReads]) {
    for (const fail of [false, true]) {
      const h = seedCounts(await linked());
      const draft = await h.begin();
      const barrier = Promise.withResolvers();
      h.holds = new Map([[path, barrier.promise]]);
      let done = false;
      const pending = h.save(draft.revision, mixedPatch).finally(() => { done = true; });
      await new Promise(setImmediate);
      assert.equal(done, false);
      assert.deepEqual(h.staged, []);
      h.holds.clear();
      put(h, gamePath, { ...h.game, liveResetEventId: 'reset' });
      await h.save((await h.begin()).revision, { awayScore: 44 });
      const before = store(h);
      if (fail) barrier.reject(new Error('read failed'));
      else barrier.resolve();
      await assert.rejects(pending, fail ? unavailable : { code: 'aborted' });
      assert.deepEqual(store(h), before);
      assert.deepEqual((await h.begin()).players, []);
    }
  }
});

test('C6: every mixed retry rechecks versions, authority, mode and exact expiry', async () => {
  const mutations = [publicStats, privateStats, catalog, singleton, teamPath, gamePath, peerTeam, peerGame]
    .flatMap((base) => {
      const path = base === catalog ? base + '/main' :
        [publicStats, privateStats].includes(base) ? base + '/a' : base;
      return [(h) => {
        const [row, version] = h.record(path);
        h.records.set(path, [row, { ...version, nanoseconds: version.nanoseconds + 1 }]);
      }, ...(statReads.includes(base) ? [(h) => h.records.delete(path)] : [])];
    }).map((mutate) => [mutate, 'aborted']);
  mutations.push(
    [(h) => put(h, publicStats + '/unused', { stats: {} }), 'aborted'],
    [(h) => put(h, privateStats + '/unused', { stats: {} }), 'aborted'],
    [(h) => put(h, catalog + '/earlier', { name: 'A', columns: [] }), 'aborted'],
    [(h) => h.records.set(privateStats + '/a', [h.record(privateStats + '/a')[0], null]), 'aborted'],
    [(h) => h.records.set(gamePath, [{ ...h.game, liveResetEventId: 'reset' }, { ...h.version, nanoseconds: 9999 }]), 'aborted'],
    [(h) => put(h, peerTeam, { ownerId: 'other' }), 'aborted'],
    [(h) => put(h, teamPath, { ownerId: 'other' }), 'permission-denied'],
    [(h) => { h.user.disabled = true; }, 'permission-denied'],
    [(h, draft) => { h.now = draft.expiresAt; }, 'aborted']
  );
  for (const [mutate, code] of mutations) {
    const h = seedCounts(await linked());
    const draft = await h.begin();
    let expected;
    h.retry = () => { mutate(h, draft); expected = store(h); };
    await assert.rejects(h.save(draft.revision, mixedPatch), { code });
    assert.equal(h.transactions, 2);
    assert.deepEqual(h.writes, []);
    assert.deepEqual(store(h), expected);
  }
  const h = seedCounts(await linked());
  const draft = await h.begin();
  let checks = 0;
  h.clock = () => ++checks === 1 ? draft.expiresAt - 1 : draft.expiresAt;
  await assert.rejects(h.save(draft.revision, mixedPatch), { code: 'aborted' });
  assert.deepEqual(h.staged, []);
});

test('C7: mixed commits are atomic, acknowledge after commit, and never replay an uncertain result', async () => {
  for (const sameSide of [true, false]) {
    for (const winner of [0, 1]) {
      const h = seedCounts(seedCounts(await linked()), peerGame, peerTeam);
      const sides = [ids, sameSide ? ids : peer];
      const drafts = await Promise.all(sides.map((side) => h.begin(side)));
      const barriers = sides.map(() => Promise.withResolvers());
      let arrived = 0;
      h.beforeCommit = () => barriers[arrived++].promise;
      const before = store(h);
      const pending = sides.map((side, i) => h.save(drafts[i].revision, { ...mixedPatch, awayScore: 44 + i }, side));
      await new Promise(setImmediate);
      assert.equal(arrived, 2);
      assert.deepEqual(store(h), before);
      barriers[winner].resolve();
      assert.deepEqual(await pending[winner], { saved: true });
      barriers[1 - winner].resolve();
      await assert.rejects(pending[1 - winner], { code: 'aborted' });
      assert.equal(h.transactions, 4);
      assert.equal(h.writes.length, 3);
      assert.equal(h.game.awayScore, 44 + winner);
      assert.equal(h.record(peerGame)[0].awayScore, 44 + winner);
      assert.equal(h.record((sides[winner] === ids ? gamePath : peerGame) + '/aggregatedStats/a')[0].stats.points, 0);
    }
  }
  const h = seedCounts(await linked());
  const draft = await h.begin();
  const before = store(h);
  for (const fault of [{ updateError: peerGame }, { commitError: true }]) {
    Object.assign(h, fault);
    await assert.rejects(h.save(draft.revision, mixedPatch), unavailable);
    assert.deepEqual(store(h), before);
    for (const key of Object.keys(fault)) delete h[key];
  }
  h.lostReply = true;
  await assert.rejects(h.save(draft.revision, mixedPatch), unavailable);
  assert.equal(h.transactions, 4);
  assert.deepEqual(h.writePaths, [publicStats + '/a', gamePath, peerGame]);
  await assert.rejects(h.save(draft.revision, mixedPatch), { code: 'aborted' });
  h.lostReply = false;
  const fresh = await h.begin();
  assert.deepEqual([fresh.awayScore, fresh.players[0].stats.points], [0, 0]);
  await h.save(fresh.revision, { teamStats: { 'Turnovers!': 0 } });
  assert.deepEqual((await h.begin()).players, fresh.players);
  assert.equal((await h.begin(peer)).awayScore, 0);
});
