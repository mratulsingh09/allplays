'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  createGameDayEntryContextHandler: createEntry,
  createListGameDayCandidatesHandler: createCandidates,
  createDelegatedTeamContextHandler: createGeneral
} = require('../delegated-team-context-core.cjs');

const selected = (...memberIds) => ({ mode: 'selected', memberIds });
const confirmed = { mode: 'all_confirmed' };
const uid = 'helper';
const email = 'helper@fixture.invalid';
const auth = (verified = true, actor = uid) => ({ auth: { uid: actor, token: { email, email_verified: verified } } });
const scope = { teamId: 'team', gameId: 'game' };
const makeError = (code, message) => Object.assign(new Error(message), { code });
const denied = { code: 'permission-denied', message: 'No current Game Day access was found.' };
const internal = { code: 'internal', message: 'Unable to load Game Day context.' };

function fixture({ team = { teamPermissions: { scorekeeping: selected(uid) } }, user,
  game = {}, rsvp, load = (_, value) => value } = {}) {
  const reads = [];
  const loaders = Object.fromEntries(Object.entries({ Team: team, User: user, Game: game, Rsvp: rsvp })
    .map(([name, value]) => ['load' + name, async (...args) => {
      reads.push([name, ...args]);
      return load(name, value);
    }]));
  const withSnapshot = async (teamId, read) => {
    reads.push(['snapshot', teamId]);
    return load('transaction', await read(loaders));
  };
  const entry = createEntry({ withSnapshot, makeError });
  return { reads, entry, loaders, withSnapshot,
    call: async (data = scope, context = auth()) => (await entry(data, context)).item };
}

test('auth and malformed payloads fail before starting a snapshot; null and omitted scopes match', async () => {
  const f = fixture();
  await assert.rejects(f.entry(scope, {}), { code: 'unauthenticated' });
  const malformed = [null, [], 'team', 42, {}, { teamId: 'team', uid }, { teamId: 'team', full: true }];
  for (const id of ['', ' pad ', 'x'.repeat(129), 'path/child', '.', '..', '__reserved__']) {
    malformed.push({ teamId: id }, { ...scope, gameId: id });
  }
  for (const id of ['shared_game', 'shared::game', 'sharedh_game']) malformed.push({ ...scope, gameId: id });
  for (const data of malformed) await assert.rejects(f.entry(data, auth()), { code: 'invalid-argument' });
  await assert.rejects(f.entry(scope, auth(true, '..')), { code: 'invalid-argument' });
  assert.deepEqual(f.reads, []);
  assert.deepEqual(await f.call({ teamId: 'team' }), await f.call({ teamId: 'team', gameId: null }));
  assert.deepEqual(f.reads, Array(2).fill([['snapshot', 'team'], ['Team'], ['User', uid]]).flat());
});

test('missing and inactive records stay distinct from unsupported game types', async () => {
  for (const team of [null, { active: false }, { archived: true }, ...['Archived', 'INACTIVE', ' disabled '].map(status => ({ status }))]) {
    await assert.rejects(fixture({ team }).call(), { code: 'not-found', message: 'Team not found.' });
  }
  await assert.rejects(fixture({ game: null }).call(), { code: 'not-found', message: 'Game not found.' });
  for (const type of ['practice', 1, {}]) {
    await assert.rejects(fixture({ team: { ownerId: uid }, game: { type } }).call(), denied);
  }
  for (const type of [undefined, null, '  ', ' GAME ']) {
    assert.equal((await fixture({ game: { type, id: 'wrong', sharedGameId: 'legacy' } }).call()).id, 'team');
  }
});

test('only rules-backed managers receive every full role; visibility and near matches do not', async () => {
  const fullModes = { scorekeeping: 'full', streaming: 'full', videography: 'full', media: 'full' };
  for (const options of [{ team: { ownerId: uid } }, { team: {}, user: { isAdmin: true } },
    { team: { adminEmails: [' ' + email + ' '] } }, { team: { ownerEmail: email } },
    { team: { ownerId: '', ownerEmailLower: email } }]) {
    const f = fixture({ ...options, game: { status: 'deleted' } });
    for (const data of [scope, { teamId: 'team' }]) {
      const item = await f.call(data);
      assert.equal(item.delegatedAccess.full, true);
      assert.deepEqual(item.delegatedAccess.modes, fullModes);
      assert.deepEqual(item.teamPermissions, {
        scorekeeping: selected(uid), streaming: selected(uid), videography: selected(uid), teamMediaManagement: selected(uid)
      });
    }
    assert.equal(f.reads.some(([name]) => name === 'Rsvp'), false);
  }
  for (const [team, user, verified] of [
    [{ adminEmails: [email] }, {}, false], [{ adminEmails: ['  ' + email] }, {}, true],
    [{ ownerId: 'other', ownerEmail: email }, {}, true], [{ ownerEmail: email, ownerEmailLower: 'other' }, {}, true],
    [{}, { isPlatformAdmin: true, parentTeamIds: ['team'] }, true], [{}, { parentTeamIds: ['team'] }, true],
    [{ teamPermissions: { teamMediaManagement: selected(uid), videography: confirmed } }, {}, true],
    [{ staff: [{ uid, title: 'Coach' }] }, {}, true], [{}, undefined, true]
  ]) for (const data of [scope, { teamId: 'team' }]) {
    await assert.rejects(fixture({ team, user, rsvp: { response: 'going' } }).call(data, auth(verified)), denied);
  }
});

test('selected grants and informational fields are checked independently and retain selected-only history', async () => {
  const team = { adminEmails: [email], streamAccessMode: 'selected_volunteers', streamVolunteerEmails: [email],
    teamPermissions: { scorekeeping: selected(uid), videography: selected(' ' + uid), teamMediaManagement: selected(uid) } };
  for (const legacyMode of ['selected_volunteers', 'selected', ' SELECTED ']) {
    for (const verified of [true, false]) {
      const item = await fixture({ team: { ...team, adminEmails: [], streamAccessMode: legacyMode },
        user: { isPlatformAdmin: true, parentTeamIds: [' team '] } }).call(scope, auth(verified));
      assert.deepEqual(item.delegatedAccess, { full: false, parent: false, scorekeeping: true, videography: false,
        streaming: verified && legacyMode !== ' SELECTED ', media: true,
        modes: { scorekeeping: 'selected', media: 'selected', ...(verified && legacyMode !== ' SELECTED ' ? { streaming: 'selected' } : {}) } });
    }
  }
  const item = await fixture({ team, user: { parentTeamIds: ['team'] } }).call(scope, auth(false));
  assert.deepEqual(item.teamPermissions, { scorekeeping: selected(uid), teamMediaManagement: selected(uid) });
  assert.equal(item.delegatedAccess.parent, true);
  for (const field of ['status', 'liveStatus']) {
    for (const status of ['completed', 'finished', 'final', 'canceled', 'cancelled', 'deleted']) {
      const f = fixture({ team: { teamPermissions: { videography: selected(uid), streaming: confirmed } },
        game: { [field]: ' ' + status.toUpperCase() }, rsvp: { response: 'yes' } });
      if (['completed', 'finished', 'final'].includes(status)) {
        assert.deepEqual((await f.call()).delegatedAccess.modes, { videography: 'selected' });
      } else await assert.rejects(f.call(), denied);
      assert.equal(f.reads.some(([name]) => name === 'Rsvp'), false);
    }
  }
});

test('only own canonical RSVP adds eligible supported roles, with per-role selected precedence', async () => {
  const team = { teamPermissions: { scorekeeping: confirmed, videography: confirmed, streaming: selected(uid) },
    streamAccessMode: 'confirmed_members' };
  for (const rsvp of [null, { response: '', status: 'yes' }, { response: null, status: 'yes' },
    ...['no', ' YES ', 'YES'].map(response => ({ response })), ...['going', 'yes', 'confirmed', 'attending'].map(response => ({ response })),
    { status: 'attending' }]) {
    const f = fixture({ team, rsvp });
    const item = await f.call();
    const score = ['going', 'yes', 'confirmed', 'attending'].includes(rsvp && (Object.hasOwn(rsvp, 'response') ? rsvp.response : rsvp.status));
    assert.deepEqual(item.teamPermissions, { streaming: selected(uid), ...(score ? { scorekeeping: { ...confirmed, memberIds: [] } } : {}) });
    assert.deepEqual(f.reads, [['snapshot', 'team'], ['Team'], ['User', uid], ['Game', 'game'], ['Rsvp', 'game', uid]]);
  }
  for (const streamAccessMode of [undefined, 'confirmed_members', 'all_confirmed', 'selected_volunteers']) {
    const streaming = streamAccessMode === undefined || streamAccessMode === 'selected_volunteers' ? confirmed : undefined;
    const f = fixture({ team: { streamAccessMode, streamVolunteerEmails: [email],
      teamPermissions: { streaming, scorekeeping: confirmed } }, rsvp: { response: 'yes' } });
    assert.deepEqual((await f.call()).delegatedAccess.modes, {
      scorekeeping: 'all_confirmed', streaming: streamAccessMode === 'selected_volunteers' ? 'selected' : 'all_confirmed'
    });
  }
});

test('existing contracts remain separate and projection does not leak canonical records', async () => {
  const team = { name: 'Fixture', id: 'stored', twitchChannel: 'hidden', privateField: 'hidden',
    excludePlayingTime: true, recordedReplayPaywallEnabled: false, teamPermissions: { videography: selected(uid), scorekeeping: confirmed } };
  const user = { isPlatformAdmin: true, parentTeamIds: [' team '] };
  const rsvp = { response: null, status: 'yes', note: 'hidden' };
  const f = fixture({ team, user, rsvp, game: { privateField: 'hidden' } });
  assert.deepEqual(await f.call(), {
    id: 'team', name: 'Fixture', sport: null, photoUrl: null, active: true, archived: false, status: null,
    isPublic: false, isDelegatedTeamContext: true, excludePlayingTime: true, recordedReplayPaywallEnabled: false,
    delegatedAccess: { full: false, parent: false, scorekeeping: false, videography: true, streaming: false, media: false,
      modes: { videography: 'selected' } },
    teamPermissions: { videography: selected(uid) }
  });
  assert.equal((await createGeneral({ ...f.loaders, makeError })(scope, auth())).item.delegatedAccess.full, true);
  const candidates = createCandidates({ makeError, withSnapshot: (_, read) => read({ ...f.loaders,
    loadGames: async () => [{ id: 'game', fields: {} }], loadRsvps: () => assert.fail('selected role already admits inventory') }) });
  assert.deepEqual((await candidates({ teamId: 'team' }, auth())).items.map(({ id }) => id), ['game']);
});

test('required reads and transaction fail closed, including RSVP for a second role; overlapping invocations stay isolated', async () => {
  const team = { teamPermissions: { videography: selected(uid), scorekeeping: confirmed } };
  for (const stage of ['Team', 'User', 'Game', 'Rsvp', 'transaction']) for (const fail of [true, false]) {
    let release, reached;
    const waiting = new Promise(resolve => { reached = resolve; });
    const f = fixture({ team, rsvp: { response: 'going' }, load: (name, value) => {
      if (name !== stage) return value;
      return new Promise((resolve, reject) => {
        release = () => fail ? reject(new Error('private fixture')) : resolve(value);
        reached();
      });
    } });
    let snapshot = f.withSnapshot;
    const entry = createEntry({ withSnapshot: (...args) => snapshot(...args), makeError });
    const pending = entry(scope, auth());
    const verify = fail ? assert.rejects(pending, internal) : pending.then(({ item }) => {
      assert.deepEqual(item.delegatedAccess.modes, { videography: 'selected', scorekeeping: 'all_confirmed' });
    });
    await Promise.race([waiting, pending.then(() => assert.fail('returned before required read'))]);
    snapshot = fixture({ team: {} }).withSnapshot;
    await assert.rejects(entry(scope, auth()), denied);
    await assert.rejects(entry({ ...scope, gameId: 'second' }, auth(true, 'other')), denied);
    snapshot = fixture({ team: { teamPermissions: { streaming: selected('other') } } }).withSnapshot;
    const recovered = await entry({ ...scope, gameId: 'second' }, auth(true, 'other'));
    assert.deepEqual(recovered.item.teamPermissions, { streaming: selected('other') });
    release();
    await verify;
  }
});

test('an older successful answer cannot satisfy a newer call whose game load is still pending', async () => {
  let releaseOlder, releaseNewer;
  const hold = release => (name, value) => name !== 'Game' ? value : new Promise(resolve => release(() => resolve(value)));
  const older = fixture({ load: hold(fn => { releaseOlder = fn; }) });
  const newer = fixture({ team: {}, load: hold(fn => { releaseNewer = fn; }) });
  const entry = createEntry({ makeError, withSnapshot: (teamId, read) =>
    (teamId === 'team' ? older : newer).withSnapshot(teamId, read) });
  const first = entry(scope, auth());
  const second = entry({ teamId: 'second', gameId: 'other-game' }, auth(true, 'other'));
  await new Promise(resolve => setImmediate(resolve));
  releaseOlder();
  assert.equal((await first).item.id, 'team');
  releaseNewer();
  await assert.rejects(second, denied);
  assert.deepEqual(newer.reads, [['snapshot', 'second'], ['Team'], ['User', 'other'], ['Game', 'other-game']]);
});
