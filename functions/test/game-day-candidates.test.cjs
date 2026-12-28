'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createListGameDayCandidatesHandler } = require('../delegated-team-context-core.cjs');

const selected = { mode: 'selected', memberIds: ['helper'] };
const confirmed = { mode: 'all_confirmed' };
const teamWith = (key, grant) => ({ ownerId: 'manager', teamPermissions: { [key]: grant } });
const game = (id, fields = {}) => ({ id, fields });
const context = (uid = 'helper', token = {}) => ({ auth: { uid, token } });
const denied = { code: 'permission-denied' };

function fixture(options = {}) {
  const state = {
    team: { ownerId: 'helper' }, user: null, games: [game('a')], rsvps: {},
    ...options
  };
  const reads = [];
  const read = (name, value) => {
    reads.push(name);
    if (state.fail === name) throw new Error('private details');
    return value;
  };
  const call = createListGameDayCandidatesHandler({
    withSnapshot: (teamId, fn) => fn({
      loadTeam: () => read(`team:${teamId}`, state.team),
      loadUser: (uid) => read(`user:${uid}`, state.user),
      loadGames: () => read('games', state.games),
      loadRsvps: (ids, uid) => read(`rsvp:${uid}:${ids.join(',')}`, ids.map(id => state.rsvps[id]))
    }),
    makeError: (code, message) => Object.assign(new Error(message), { code })
  });
  return { state, reads, call, list: (auth = context()) => call({ teamId: 'team' }, auth) };
}

test('validate exact scope and Auth identity before reading anything', async () => {
  const { call, list, reads } = fixture();
  await assert.rejects(list({}), { code: 'unauthenticated' });
  for (const data of [null, [], {}, Object.create({ teamId: 'team' }), { teamId: 'team', uid: 'helper' },
    ...['', ' team', 'a/b', '.', '..', '__reserved__', 'x'.repeat(129)].map(teamId => ({ teamId }))]) {
    await assert.rejects(call(data, context()), { code: 'invalid-argument' });
  }
  await assert.rejects(list(context(' helper')), { code: 'invalid-argument' });
  assert.deepEqual(reads, []);
  await assert.rejects(list(context('other')), denied);
  assert.deepEqual(reads, ['team:team', 'user:other']);
});

test('distinguish unavailable teams and unconditional versus conditional empty inventory', async () => {
  for (const team of [null, { active: false }, { archived: true },
    ...[' archived ', 'Inactive', 'DISABLED'].map(status => ({ status }))]) {
    await assert.rejects(fixture({ team }).list(), { code: 'not-found' });
  }
  for (const games of [[], [game('practice', { type: 'practice' })]]) {
    assert.deepEqual(await fixture({ team: teamWith('scorekeeping', selected), games }).list(), { items: [] });
    await assert.rejects(fixture({ team: teamWith('scorekeeping', confirmed), games }).list(), denied);
  }
});

test('full access requires actual owner/admin authority, not other roles or normalized aliases', async () => {
  const email = 'Test@fixture.invalid';
  const verified = context('helper', { email, email_verified: true });
  for (const [team, user] of [
    [{ ownerId: 'helper' }], [{ ownerId: 'manager' }, { isAdmin: true }],
    [{ ownerEmail: email, ownerEmailLower: email.toLowerCase() }],
    [{ ownerId: 'manager', adminEmails: [` ${email} `] }]
  ]) assert.equal((await fixture({ team, user }).list(verified)).items.length, 1);
  for (const [team, user] of [
    [{ ownerId: 'manager', ownerEmail: email }], [{ ownerEmail: email, ownerEmailLower: 'other@fixture.invalid' }],
    [{ ownerId: 'manager', adminEmails: [`  ${email}`] }],
    [teamWith('teamMediaManagement', selected)], [{ ownerId: 'manager', isPublic: true }, {
      isPlatformAdmin: true, parentTeamIds: ['team'], coachTeamIds: ['other']
    }]
  ]) await assert.rejects(fixture({ team, user }).list(verified), denied);
  await assert.rejects(fixture({ team: { ownerEmail: email } }).list(context('helper', { email })), denied);
});

test('selected score, stream and video are independent, exact, and never need RSVP reads', async () => {
  for (const key of ['scorekeeping', 'streaming', 'videography']) {
    const team = teamWith(key, selected);
    team.teamPermissions[key === 'scorekeeping' ? 'streaming' : 'scorekeeping'] = confirmed;
    const f = fixture({ team, user: { isPlatformAdmin: true } });
    assert.equal((await f.list()).items.length, 1);
    assert.deepEqual(f.reads, ['team:team', 'user:helper', 'games']);
    await assert.rejects(fixture({ team: teamWith(key, { ...selected, memberIds: [' helper '] }) }).list(), denied);
  }
  for (const streamAccessMode of ['selected', 'selected_volunteers']) {
    const team = { streamAccessMode, streamVolunteerEmails: ['test@fixture.invalid'] };
    for (const email_verified of [undefined, false, 'true', true]) {
      const f = fixture({ team });
      const result = f.list(context('helper', { email: 'TEST@fixture.invalid', email_verified }));
      if (email_verified === true) assert.equal((await result).items.length, 1);
      else await assert.rejects(result, denied);
      assert.ok(!f.reads.some(read => read.startsWith('rsvp:')));
    }
    await assert.rejects(fixture({ team: { ...team, streamVolunteerEmails: [' TEST@fixture.invalid '] } })
      .list(context('helper', { email: 'test@fixture.invalid', email_verified: true })), denied);
  }
});

test('conditional grants require exact own base RSVP precedence and eligible game lifecycle', async () => {
  const rsvps = Object.fromEntries([
    'going', 'yes', 'confirmed', 'attending', '', null, 'no', 'YES', ' yes '
  ].map((response, i) => [String(i), { response, status: 'yes' }]));
  Object.assign(rsvps, { fallback: { status: 'yes' }, child: { childResponses: { child: 'yes' }, note: 'yes' },
    terminal: { response: 'yes' } });
  const games = Object.keys(rsvps).map(id => game(id, id === 'terminal' ? { liveStatus: 'finished' } : {}));
  for (const team of [teamWith('scorekeeping', confirmed), teamWith('streaming', confirmed),
    { streamAccessMode: 'confirmed_members' }, { streamAccessMode: 'all_confirmed' }]) {
    const { list } = fixture({ team, games, rsvps, user: { isPlatformAdmin: true, parentTeamIds: ['team'] } });
    assert.deepEqual((await list()).items.map(item => item.id), ['0', '1', '2', '3', 'fallback']);
  }
  await assert.rejects(fixture({ team: teamWith('videography', confirmed), games, rsvps }).list(), denied);
});

test('project only ordinary local rows, deterministic dates and exact scalar fields', async () => {
  const { list } = fixture({ team: teamWith('videography', selected), games: [
    game('z'), game('b', { date: new Date(0) }), game('a', { id: 'stored', type: ' GAME ', date: 0,
      status: 'Completed', sharedGameId: 'counterpart', notes: 'private' }),
    game('c', { date: { toMillis: () => 0 } }), game('d', { date: '1969-12-31T19:00:00-05:00' }),
    game('e', { date: '1970-01-01' }), game('f', { date: '1970-01-01T00:00:00' }),
    game('g', { date: '2000-02-30' }), game('practice', { type: 'practice' }), game('other', { type: 'event' }), game('malformed', { type: {} }),
    game('shared_a'), game('shared::a'), game('sharedh_a'), game('__bad__'),
    game('cancel', { status: 'CANCELED', liveStatus: 'live' }), game('deleted', { liveStatus: 'deleted' })
  ] });
  const { items } = await list();
  assert.deepEqual(items.map(({ id, date }) => [id, date]),
    [['a', 0], ['b', 0], ['c', 0], ['d', 0], ['e', 0], ['f', null], ['g', null], ['z', null]]);
  assert.deepEqual(items[0], { id: 'a', type: 'game', date: 0, status: 'completed', liveStatus: '' });
  assert.deepEqual(items.at(-1), { id: 'z', type: 'game', date: null, status: 'scheduled', liveStatus: '' });
  const { pickBestGameId } = await import('../../js/game-day-entry.js');
  assert.equal(pickBestGameId(items, 'a'), 'a');
});

test('normalize dates outside the JavaScript Date range before requested-game selection', async () => {
  const maxDateMs = 8_640_000_000_000_000;
  const { list } = fixture({ games: [
    game('below-min', { date: -maxDateMs - 1 }),
    game('min', { date: -maxDateMs }),
    game('epoch', { date: 0 }),
    game('upcoming', { date: '2027-01-01' }),
    game('max', { date: maxDateMs }),
    game('above-max', { date: maxDateMs + 1 }),
  ] });
  const { items } = await list();
  const { pickBestGameId } = await import('../../js/game-day-entry.js');
  const now = new Date('2026-01-01');
  assert.equal(pickBestGameId(items, 'above-max', now), 'above-max');
  assert.equal(pickBestGameId(items, 'below-min', now), 'below-min');
  assert.deepEqual(items.map(({ id, date }) => [id, date]), [
    ['min', -maxDateMs], ['epoch', 0], ['upcoming', Date.UTC(2027, 0, 1)],
    ['max', maxDateMs], ['above-max', null], ['below-min', null],
  ]);
});

test('bound base RSVP batches, observe fresh confirmations, and reject every required read failure', async () => {
  const games = Array.from({ length: 26 }, (_, i) => game(`g${i}`));
  const { list, state, reads } = fixture({ team: teamWith('scorekeeping', confirmed), games });
  for (const id of ['g0', 'g25']) {
    state.rsvps = { [id]: { status: 'confirmed' } };
    assert.deepEqual((await list()).items.map(item => item.id), [id]);
  }
  const batches = reads.filter(read => read.startsWith('rsvp:helper:'));
  assert.deepEqual(batches.map(read => read.split(',').length), [25, 1, 25, 1]);
  state.rsvps = {};
  await assert.rejects(list(), denied);
  state.rsvps = { g0: { response: 'yes' } };
  for (const fail of ['team:team', 'user:helper', 'games', 'rsvp:helper:g25']) {
    state.fail = fail;
    await assert.rejects(list(), { code: 'internal', message: 'Unable to list Game Day candidates.' });
  }
});
