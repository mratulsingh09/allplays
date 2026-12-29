'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  createDelegatedTeamContextHandler,
  getRecordedReplayPaywallSetting,
  resolveDelegatedAccess,
  serializeDelegatedTeamContext
} = require('../delegated-team-context-core.cjs');

const prohibitedFields = [
  'ownerId',
  'ownerEmail',
  'ownerEmailLower',
  'adminEmails',
  'notificationEmail',
  'streamVolunteerEmails',
  'registrationSourceSnapshot',
  'registrationScheduleSnapshot',
  'registrationRosterSnapshot',
  'calendarUrls',
  'privateCalendarFeedUrl',
  'calendarSubscriptionToken',
  'mediaContributorUids'
];

function productionTeam(overrides = {}) {
  return {
    name: 'Falcons',
    sport: 'Basketball',
    photoUrl: 'https://example.com/falcons.png',
    active: true,
    ownerId: 'owner-1',
    ownerEmail: 'owner@example.com',
    ownerEmailLower: 'owner@example.com',
    adminEmails: ['admin@example.com'],
    notificationEmail: 'private@example.com',
    streamAccessMode: 'selected_volunteers',
    streamVolunteerEmails: ['legacy@example.com'],
    calendarUrls: ['https://calendar.example/private'],
    privateCalendarFeedUrl: 'https://example.com/bearer',
    calendarSubscriptionToken: 'secret-token',
    registrationSourceSnapshot: { secret: true },
    registrationScheduleSnapshot: [{ private: true }],
    registrationRosterSnapshot: [{ private: true }],
    mediaContributorUids: ['unrelated-media-user'],
    twitchChannel: 'falcons-live',
    streamEmbedUrl: 'https://example.com/embed',
    youtubeEmbedUrl: 'https://www.youtube.com/embed/abcdefghijk',
    youtubeVideoId: 'abcdefghijk',
    streamUrl: 'https://stream.example.com/live.m3u8',
    teamPermissions: {
      scorekeeping: { mode: 'selected', memberIds: ['scorekeeper-1'] },
      videography: { mode: 'selected', memberIds: ['videographer-1'] },
      streaming: { mode: 'selected', memberIds: ['streamer-1'] },
      teamMediaManagement: { mode: 'selected', memberIds: ['media-1', 'unrelated-media-user'] }
    },
    ...overrides
  };
}

function createHarness({
  teams = { 'team-1': productionTeam() }, users = {}, games = {}, rsvps = {},
  onRead = () => {}
} = {}) {
  const observe = (name, load) => async (...args) => {
    await onRead(name, ...args);
    return load(...args);
  };
  return createDelegatedTeamContextHandler({
    loadTeam: observe('team', (teamId) => teams[teamId] || null),
    loadUser: observe('user', (uid) => users[uid] || {}),
    loadGame: observe('game', (teamId, gameId) => games[`${teamId}/${gameId}`] || null),
    loadRsvp: observe('rsvp', (teamId, gameId, uid) => rsvps[`${teamId}/${gameId}/${uid}`] || null),
    makeError: (code, message) => Object.assign(new Error(message), { code })
  });
}

function context(uid, email = `${uid}@example.com`, { emailVerified } = {}) {
  if (email == null) return { auth: { uid, token: {} } };
  const token = { email };
  if (emailVerified !== undefined) token.email_verified = emailVerified;
  return { auth: { uid, token } };
}

function assertNoProhibitedFields(value) {
  const serialized = JSON.stringify(value);
  prohibitedFields.forEach((field) => assert.equal(serialized.includes(`"${field}"`), false, field));
}

for (const [label, uid, capability] of [
  ['scorekeeper', 'scorekeeper-1', 'scorekeeping'],
  ['videographer', 'videographer-1', 'videography'],
  ['streamer', 'streamer-1', 'streaming'],
  ['media volunteer', 'media-1', 'media']
]) {
  test(`returns an exact bounded projection for a current selected ${label}`, async () => {
    const result = await createHarness()({ teamId: 'team-1' }, context(uid));
    assert.equal(result.item.id, 'team-1');
    assert.equal(result.item.delegatedAccess[capability], true);
    assert.deepEqual(result.item.teamPermissions[
      capability === 'media' ? 'teamMediaManagement' : capability
    ].memberIds, [uid]);
    assertNoProhibitedFields(result);
  });
}

test('accepts a verified legacy streaming email and rejects unverified, missing-verification, and nonmatching emails (#5028)', async () => {
  const handler = createHarness();
  const result = await handler({ teamId: 'team-1' }, context('legacy-1', 'LEGACY@example.com', { emailVerified: true }));
  assert.equal(result.item.delegatedAccess.streaming, true);
  assert.deepEqual(result.item.teamPermissions.streaming, { mode: 'selected', memberIds: ['legacy-1'] });
  assertNoProhibitedFields(result);

  await assert.rejects(
    handler({ teamId: 'team-1' }, context('legacy-1', 'LEGACY@example.com', { emailVerified: false })),
    { code: 'permission-denied' }
  );
  await assert.rejects(
    handler({ teamId: 'team-1' }, context('legacy-1', 'LEGACY@example.com')),
    { code: 'permission-denied' }
  );
  await assert.rejects(
    handler({ teamId: 'team-1' }, context('legacy-1', 'other@example.com', { emailVerified: true })),
    { code: 'permission-denied' }
  );
});

test('preserves a verified legacy selected streaming grant when the newer mode is all-confirmed', async () => {
  const team = productionTeam({
    teamPermissions: {
      ...productionTeam().teamPermissions,
      streaming: { mode: 'all_confirmed', memberIds: [] }
    }
  });
  const result = await createHarness({ teams: { 'team-1': team } })(
    { teamId: 'team-1' },
    context('legacy-1', 'LEGACY@example.com', { emailVerified: true })
  );

  assert.equal(result.item.delegatedAccess.modes.streaming, 'selected');
  assert.deepEqual(result.item.teamPermissions.streaming, { mode: 'selected', memberIds: ['legacy-1'] });
});

test('preserves and revokes a legacy confirmed streaming grant across a finished transition', async () => {
  const team = productionTeam({
    streamAccessMode: 'confirmed_members',
    streamVolunteerEmails: [],
    teamPermissions: {
      ...productionTeam().teamPermissions,
      streaming: { mode: 'selected', memberIds: [] }
    }
  });
  const handler = createHarness({
    teams: { 'team-1': team },
    games: {
      'team-1/game-live': { status: 'scheduled', liveStatus: 'live' },
      'team-1/game-finished': { status: 'scheduled', liveStatus: 'finished' }
    },
    rsvps: {
      'team-1/game-live/confirmed-1': { response: 'confirmed' },
      'team-1/game-finished/confirmed-1': { response: 'confirmed' }
    }
  });

  const liveResult = await handler({ teamId: 'team-1', gameId: 'game-live' }, context('confirmed-1'));
  assert.equal(liveResult.item.delegatedAccess.modes.streaming, 'all_confirmed');
  assert.deepEqual(liveResult.item.teamPermissions.streaming, { mode: 'all_confirmed', memberIds: [] });
  await assert.rejects(
    handler({ teamId: 'team-1', gameId: 'game-finished' }, context('confirmed-1')),
    { code: 'permission-denied' }
  );
});

test('fails closed for unsigned, revoked, cross-team, stale-email, and unrelated callers', async () => {
  const handler = createHarness({
    teams: {
      'team-1': productionTeam(),
      'team-2': productionTeam({
        ownerId: 'owner-2',
        teamPermissions: {
          scorekeeping: { mode: 'selected', memberIds: [] },
          videography: { mode: 'selected', memberIds: [] },
          streaming: { mode: 'selected', memberIds: [] },
          teamMediaManagement: { mode: 'selected', memberIds: [] }
        },
        streamVolunteerEmails: []
      })
    },
    users: { 'stale-email-user': { email: 'legacy@example.com' } }
  });
  await assert.rejects(handler({ teamId: 'team-1' }, {}), { code: 'unauthenticated' });
  await assert.rejects(handler({ teamId: 'team-1' }, context('revoked-1')), { code: 'permission-denied' });
  await assert.rejects(handler({ teamId: 'team-2' }, context('scorekeeper-1')), { code: 'permission-denied' });
  await assert.rejects(handler({ teamId: 'team-1' }, context('stale-email-user', 'new@example.com')), { code: 'permission-denied' });
  await assert.rejects(handler({ teamId: 'team-1' }, context('unrelated-1')), { code: 'permission-denied' });
});

test('canonical owner IDs are exact and malformed values never reopen legacy email ownership', () => {
  const base = {
    ownerEmail: 'manager@example.test',
    ownerEmailLower: 'manager@example.test',
    adminEmails: []
  };
  for (const ownerId of [
    `${'manager.uid'}${'x'.repeat(130)}`,
    ' manager.uid ',
    { uid: 'manager.uid' },
    0,
    null
  ]) {
    const access = resolveDelegatedAccess({
      uid: 'manager.uid',
      email: 'manager@example.test',
      user: {},
      teamId: 'team-1',
      team: { ...base, ownerId },
      game: {},
      rsvp: null
    });
    assert.equal(access.full, false, JSON.stringify(ownerId));
  }
  assert.equal(resolveDelegatedAccess({
    uid: 'manager.uid',
    email: 'manager@example.test',
    user: {},
    teamId: 'team-1',
    team: { ...base, ownerId: '' },
    game: {},
    rsvp: null
  }).full, true);
});

test('requires a current game and RSVP for all-confirmed capability modes', async () => {
  const team = productionTeam({
    teamPermissions: {
      scorekeeping: { mode: 'all_confirmed', memberIds: [] },
      videography: { mode: 'selected', memberIds: [] },
      streaming: { mode: 'selected', memberIds: [] },
      teamMediaManagement: { mode: 'selected', memberIds: [] }
    },
    streamAccessMode: 'admins',
    streamVolunteerEmails: []
  });
  const handler = createHarness({
    teams: { 'team-1': team },
    games: { 'team-1/game-1': { status: 'scheduled', liveStatus: 'scheduled' } },
    rsvps: { 'team-1/game-1/confirmed-1': { response: 'confirmed' } }
  });
  await assert.rejects(handler({ teamId: 'team-1' }, context('confirmed-1')), { code: 'permission-denied' });
  await assert.rejects(handler({ teamId: 'team-1', gameId: 'game-1' }, context('missing-rsvp')), { code: 'permission-denied' });
  const result = await handler({ teamId: 'team-1', gameId: 'game-1' }, context('confirmed-1'));
  assert.deepEqual(result.item.teamPermissions.scorekeeping, { mode: 'all_confirmed', memberIds: [] });
});

test('binds an all-confirmed scorekeeping grant to the exact requested game', async () => {
  const team = productionTeam({
    teamPermissions: {
      scorekeeping: { mode: 'all_confirmed', memberIds: [] },
      videography: { mode: 'selected', memberIds: [] },
      streaming: { mode: 'selected', memberIds: [] },
      teamMediaManagement: { mode: 'selected', memberIds: [] }
    },
    streamAccessMode: 'admins',
    streamVolunteerEmails: []
  });
  const handler = createHarness({
    teams: { 'team-1': team },
    games: {
      'team-1/game-1': { status: 'scheduled', liveStatus: 'scheduled' },
      'team-1/game-2': { status: 'scheduled', liveStatus: 'scheduled' }
    },
    rsvps: { 'team-1/game-1/confirmed-1': { response: 'confirmed' } }
  });

  await assert.doesNotReject(
    handler({ teamId: 'team-1', gameId: 'game-1' }, context('confirmed-1'))
  );
  await assert.rejects(
    handler({ teamId: 'team-1', gameId: 'game-2' }, context('confirmed-1')),
    { code: 'permission-denied' }
  );
});

test('terminal game statuses revoke every confirmed-member grant', () => {
  const team = productionTeam({
    teamPermissions: {
      scorekeeping: { mode: 'all_confirmed', memberIds: [] },
      videography: { mode: 'all_confirmed', memberIds: [] },
      streaming: { mode: 'all_confirmed', memberIds: [] },
      teamMediaManagement: { mode: 'selected', memberIds: [] }
    },
    streamAccessMode: 'confirmed_members',
    streamVolunteerEmails: []
  });

  for (const terminalStatus of ['cancelled', 'canceled', 'completed', 'finished', 'final', 'deleted']) {
    for (const statusField of ['status', 'liveStatus']) {
      const access = resolveDelegatedAccess({
        uid: 'confirmed-1',
        email: 'confirmed-1@example.com',
        user: {},
        teamId: 'team-1',
        team,
        game: { status: 'scheduled', liveStatus: 'scheduled', [statusField]: terminalStatus },
        rsvp: { response: 'confirmed' }
      });

      assert.deepEqual({
        scorekeeping: access.scorekeeping,
        videography: access.videography,
        streaming: access.streaming
      }, {
        scorekeeping: false,
        videography: false,
        streaming: false
      }, `${statusField}=${terminalStatus}`);
    }
  }
});

test('returns a bounded private-team projection for a current parent', async () => {
  const handler = createHarness({
    users: { 'parent-1': { parentTeamIds: ['team-1'] } },
    games: { 'team-1/game-live': { status: 'scheduled', liveStatus: 'live' } }
  });

  const liveResult = await handler({ teamId: 'team-1', gameId: 'game-live' }, context('parent-1'));
  const replayResult = await handler({ teamId: 'team-1' }, context('parent-1'));

  for (const result of [liveResult, replayResult]) {
    assert.equal(result.item.id, 'team-1');
    assert.equal(result.item.delegatedAccess.parent, true);
    assert.equal(result.item.delegatedAccess.full, false);
    assert.deepEqual(result.item.teamPermissions, {});
    assert.deepEqual({
      twitchChannel: result.item.twitchChannel,
      streamEmbedUrl: result.item.streamEmbedUrl,
      youtubeEmbedUrl: result.item.youtubeEmbedUrl,
      youtubeVideoId: result.item.youtubeVideoId,
      streamUrl: result.item.streamUrl
    }, {
      twitchChannel: 'falcons-live',
      streamEmbedUrl: 'https://example.com/embed',
      youtubeEmbedUrl: 'https://www.youtube.com/embed/abcdefghijk',
      youtubeVideoId: 'abcdefghijk',
      streamUrl: 'https://stream.example.com/live.m3u8'
    });
    assertNoProhibitedFields(result);
  }
});

test('projects only the effective recorded-replay gate for every authorized viewer path', async () => {
  const team = productionTeam({
    teamPassConfig: {
      recordedReplayPaywallEnabled: true,
      checkoutUrl: 'https://private.example.test/bearer'
    }
  });
  const handler = createHarness({
    teams: { 'team-1': team },
    users: { 'parent-1': { parentTeamIds: ['team-1'] } }
  });

  for (const [uid, email] of [
    ['parent-1', undefined],
    ['videographer-1', undefined],
    ['owner-1', 'owner@example.com']
  ]) {
    const result = await handler({ teamId: 'team-1' }, context(uid, email));
    assert.equal(result.item.recordedReplayPaywallEnabled, true);
    assert.equal(JSON.stringify(result).includes('checkoutUrl'), false);
    assert.equal(JSON.stringify(result).includes('bearer'), false);
  }

  assert.equal(getRecordedReplayPaywallSetting({
    teamPassConfig: { recordedReplayPaywallEnabled: false },
    recordedReplayTeamPassRequired: true
  }), false);
});

test('marks owner and admin projections with server-authoritative full access', async () => {
  const handler = createHarness();

  const ownerResult = await handler({ teamId: 'team-1' }, context('owner-1', 'owner@example.com'));
  const adminResult = await handler({ teamId: 'team-1' }, context('admin-1', 'ADMIN@example.com'));

  for (const result of [ownerResult, adminResult]) {
    assert.equal(result.item.delegatedAccess.full, true);
    assert.equal(result.item.delegatedAccess.streaming, true);
    assertNoProhibitedFields(result);
  }
});

test('serializer never spreads canonical fields or unrelated permission members', () => {
  const result = serializeDelegatedTeamContext('team-1', productionTeam(), 'scorekeeper-1', {
    full: false,
    scorekeeping: true,
    videography: false,
    streaming: false,
    media: false,
    modes: { scorekeeping: 'selected' }
  });
  assert.deepEqual(Object.keys(result).sort(), [
    'active',
    'archived',
    'delegatedAccess',
    'id',
    'isDelegatedTeamContext',
    'isPublic',
    'name',
    'photoUrl',
    'sport',
    'status',
    'teamPermissions'
  ]);
  assert.deepEqual(result.teamPermissions, {
    scorekeeping: { mode: 'selected', memberIds: ['scorekeeper-1'] }
  });
  assertNoProhibitedFields(result);
});

test('delegated team context projects excludePlayingTime only when enabled on the team', () => {
  const enabled = serializeDelegatedTeamContext(
    'team-1',
    { ...productionTeam(), excludePlayingTime: true },
    'scorekeeper-1',
    { full: false, scorekeeping: true, videography: false, streaming: false, media: false, modes: {} }
  );
  const disabled = serializeDelegatedTeamContext(
    'team-1',
    { ...productionTeam(), excludePlayingTime: false },
    'scorekeeper-1',
    { full: false, scorekeeping: true, videography: false, streaming: false, media: false, modes: {} }
  );

  assert.equal(enabled.excludePlayingTime, true);
  assert.equal(Object.hasOwn(disabled, 'excludePlayingTime'), false);
});

const teamId = 'team-1';
const finalGame = { status: 'final' };
const scheduledGame = { status: 'scheduled' };
const games = { 'team-1/final': finalGame, 'team-1/scheduled': scheduledGame };
const confirmed = { status: 'yes' };
const parent = { parentTeamIds: [teamId] };
const verified = { emailVerified: true };
const roundTrip = (value) => JSON.parse(JSON.stringify(value));

function oldProjection(team, user, { auth: { uid, token } }, game, rsvp) {
  const access = resolveDelegatedAccess({
    uid, teamId, user, team, game, rsvp,
    email: token.email?.trim().toLowerCase() || '', emailVerified: token.email_verified === true
  });
  return { item: serializeDelegatedTeamContext(teamId, team, uid, access) };
}

for (const [label, viewer, manager, user = {}, overrides = {}] of [
  ['UID owner', context('owner-1', null), true],
  ['profile admin', context('admin-1'), true, { isAdmin: true }],
  ['verified full assistant', context('assistant-1', 'ADMIN@example.com', verified), true],
  ['raw mixed-case single-space admin', context('assistant-1', 'ADMIN@example.com', verified), true, undefined,
    { adminEmails: ['ADMIN@example.com '] }],
  ['legacy owner with absent ID', context('legacy-owner', 'OWNER@example.com', verified), true, undefined, { ownerId: undefined }],
  ['legacy owner with empty ID', context('legacy-owner', 'OWNER@example.com', verified), true, undefined, { ownerId: '' }],
  ['unverified admin', context('assistant-1', 'admin@example.com', { emailVerified: false }), false],
  ['missing verification', context('assistant-1', 'admin@example.com'), false],
  ['normalization-only admin', context('assistant-1', 'ADMIN@example.com', verified), false, undefined,
    { adminEmails: ['ADMIN@example.com  '] }],
  ['platform admin', context('platform-1'), false, { isPlatformAdmin: true }],
  ['parent with conflicting legacy aliases', context('parent-1', 'owner@example.com', verified), false, parent,
    { ownerId: '', ownerEmailLower: 'other@example.com' }],
  ['parent with null owner ID', context('parent-2', 'owner@example.com', verified), false, parent, { ownerId: null }],
  ['selected helper with nonboolean admin flag', context('scorekeeper-1'), false, { isAdmin: 'true' }],
  ['limited assistant', context('limited-1'), false],
  ['scorekeeper', context('scorekeeper-1'), false],
  ['videographer', context('videographer-1'), false],
  ['stream volunteer', context('streamer-1', undefined, verified), false],
  ['media volunteer', context('media-1'), false],
  ['confirmed-only helper', context('confirmed-1'), false]
]) {
  test(`returns only the game-scoped manager boolean in addition to the old projection for ${label}`, async () => {
    const team = productionTeam({
      excludePlayingTime: true,
      recordedReplayPaywallEnabled: false,
      ...overrides
    });
    if (overrides.ownerId === undefined && Object.hasOwn(overrides, 'ownerId')) delete team.ownerId;
    team.teamPermissions.scorekeeping.memberIds.push('limited-1', 'unrelated-scorekeeper');
    team.teamPermissions.streaming = { mode: 'all_confirmed', memberIds: [] };
    team.streamVolunteerEmails.push('streamer-1@example.com');
    const { uid } = viewer.auth;
    for (const [gameId, game] of Object.entries({ final: finalGame, scheduled: scheduledGame })) {
      if (label === 'confirmed-only helper' && game === finalGame) continue;
      const reads = [];
      const handler = createHarness({
        teams: { [teamId]: team }, users: Object.keys(user).length ? { [uid]: user } : {}, games,
        rsvps: { [`${teamId}/${gameId}/${uid}`]: confirmed },
        onRead: (...args) => reads.push(args)
      });
      const result = roundTrip(await handler({
        teamId, gameId, classicStatsManager: !manager, delegatedAccess: { classicStatsManager: !manager }
      }, viewer));
      assert.equal(result.item.delegatedAccess.classicStatsManager, manager);
      delete result.item.delegatedAccess.classicStatsManager;
      assert.deepEqual(result, roundTrip(oldProjection(team, user, viewer, game, confirmed)));
      assertNoProhibitedFields(result);
      for (const privateValue of ['unrelated-scorekeeper', 'unrelated-media-user', 'private@example.com', 'secret-token']) {
        assert.equal(JSON.stringify(result).includes(privateValue), false);
      }
      assert.deepEqual(reads, [['team', teamId], ['user', uid], ['game', teamId, gameId], ['rsvp', teamId, gameId, uid]]);
    }
  });
}

test('team-only responses retain the exact projection and load only team and viewer', async () => {
  for (const [uid, user] of [['owner-1', {}], ['parent-1', parent], ['scorekeeper-1', {}]]) {
    const team = productionTeam();
    const reads = [];
    const handler = createHarness({ teams: { [teamId]: team }, users: { [uid]: user }, onRead: (...args) => reads.push(args) });
    for (const scope of [{}, { gameId: null }, { gameId: '' }]) {
      const result = await handler({ teamId, ...scope }, context(uid));
      const expected = oldProjection(team, user, context(uid), null, null);
      assert.equal(Object.hasOwn(result.item.delegatedAccess, 'classicStatsManager'), false);
      assert.deepEqual(result, expected);
      assert.deepEqual(roundTrip(result), roundTrip(expected));
      assert.deepEqual(reads.splice(0), [['team', teamId], ['user', uid]]);
    }
  }
});

test('preserves game-scoped validation, not-found and denial outcomes', async () => {
  const team = productionTeam({ streamAccessMode: 'confirmed_members' });
  const reads = [];
  const handler = createHarness({
    teams: { [teamId]: team }, games, onRead: (...args) => reads.push(args),
    rsvps: { 'team-1/final/confirmed-1': confirmed }
  });
  for (const [data, auth, code, readCount] of [
    [{ teamId, gameId: 'final' }, {}, 'unauthenticated', 0],
    [{ teamId: 'bad/team', gameId: 'final' }, context('owner-1'), 'invalid-argument', 0],
    [{ teamId, gameId: ' ' }, context('owner-1'), 'invalid-argument', 0],
    [{ teamId: 'missing', gameId: 'final' }, context('owner-1'), 'not-found', 2],
    [{ teamId, gameId: 'missing' }, context('owner-1'), 'not-found', 4],
    ...['player-1', 'other-coach', 'newcomer', 'confirmed-1'].map(uid =>
      [{ teamId, gameId: 'final' }, context(uid), 'permission-denied', 4])
  ]) {
    await assert.rejects(handler(data, auth), error => error.code === code && !Object.hasOwn(error, 'item'));
    assert.equal(reads.splice(0).length, readCount);
  }
});

test('retries fresh reads after any required loader rejects', async () => {
  for (const failingRead of ['team', 'user', 'game', 'rsvp']) {
    const users = { 'viewer-1': { isAdmin: true } };
    const failure = new Error('synthetic read failure');
    let fail = true;
    const handler = createHarness({
      games, users, onRead: name => { if (fail && name === failingRead) throw failure; }
    });
    const request = { teamId, gameId: 'final' };
    await assert.rejects(handler(request, context('viewer-1')), error => error === failure && !Object.hasOwn(error, 'item'));
    fail = false;
    users['viewer-1'] = parent;
    const result = await handler(request, context('viewer-1'));
    assert.equal(result.item.delegatedAccess.full, false);
    assert.equal(result.item.delegatedAccess.classicStatsManager, false);
  }
});

for (const reject of [false, true]) {
  for (const secondFirst of [false, true]) {
    test(`isolates overlapping requests when the first RSVP ${reject ? 'rejects' : 'resolves'} and the second finishes ${secondFirst ? 'first' : 'last'}`, async () => {
      const failure = new Error('synthetic RSVP read failure');
      const team = productionTeam({ streamAccessMode: 'confirmed_members' });
      const holds = { final: Promise.withResolvers(), scheduled: Promise.withResolvers() };
      const entered = { final: Promise.withResolvers(), scheduled: Promise.withResolvers() };
      const handler = createHarness({
        teams: { [teamId]: team }, games, rsvps: { 'team-1/scheduled/helper-1': confirmed },
        onRead(name, _teamId, gameId) {
          if (name !== 'rsvp') return;
          entered[gameId].resolve();
          return holds[gameId].promise;
        }
      });
      const owner = context('owner-1', null);
      const helper = context('helper-1');
      let firstSettled = false;
      const first = handler({ teamId, gameId: 'final' }, owner).then(
        value => { firstSettled = true; return { value }; },
        error => { firstSettled = true; return { error }; }
      );
      await entered.final.promise;
      const second = handler({ teamId, gameId: 'scheduled' }, helper);
      await entered.scheduled.promise;
      if (secondFirst) {
        holds.scheduled.resolve();
        await second;
      } else {
        // Drain runnable work while both RSVP reads remain held.
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.equal(firstSettled, false);
      if (reject) holds.final.reject(failure);
      else holds.final.resolve();
      const firstOutcome = await first;
      holds.scheduled.resolve();
      assert.deepEqual(await second, withManagerBit(oldProjection(team, {}, helper, scheduledGame, confirmed), false));
      if (reject) {
        assert.deepEqual(firstOutcome, { error: failure });
        assert.equal(Object.hasOwn(firstOutcome.error, 'item'), false);
      } else {
        assert.deepEqual(firstOutcome, { value: withManagerBit(oldProjection(team, {}, owner, finalGame, null), true) });
      }
    });
  }
}

function withManagerBit(projection, manager) {
  projection.item.delegatedAccess.classicStatsManager = manager;
  return projection;
}
