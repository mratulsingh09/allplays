'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createResourcePacketsService, ROOT, taskId } = require('../resource-packets-core.cjs');

function createInMemoryDb(seed = {}) {
  const store = new Map(Object.entries(seed));
  const makeDocRef = (path) => ({ path, id: path.split('/').pop() });
  const makeSnap = (path) => {
    const exists = store.has(path);
    const value = exists ? structuredClone(store.get(path)) : undefined;
    return { exists, id: path.split('/').pop(), ref: makeDocRef(path), data: () => value };
  };
  function makeQuery(collectionPath, filters = [], startAfterId = null, maxCount = Infinity) {
    return {
      where(field, op, expected) {
        return makeQuery(collectionPath, [...filters, { field, op, expected }], startAfterId, maxCount);
      },
      orderBy() { return makeQuery(collectionPath, filters, startAfterId, maxCount); },
      startAfter(cursorId) { return makeQuery(collectionPath, filters, cursorId, maxCount); },
      limit(count) { return makeQuery(collectionPath, filters, startAfterId, count); },
      _execute() {
        const prefix = `${collectionPath}/`;
        let docs = [];
        for (const [docPath] of store.entries()) {
          if (!docPath.startsWith(prefix)) continue;
          const rest = docPath.slice(prefix.length);
          if (rest.includes('/')) continue;
          const snap = makeSnap(docPath);
          const data = snap.data();
          const matches = filters.every(({ field, op, expected }) => {
            if (op === '==') return data?.[field] === expected;
            if (op === 'array-contains') return Array.isArray(data?.[field]) && data[field].includes(expected);
            if (op === 'array-contains-any') return Array.isArray(data?.[field]) && expected.some((id) => data[field].includes(id));
            if (op === 'in') return Array.isArray(expected) && expected.includes(data?.[field]);
            return false;
          });
          if (matches) docs.push(snap);
        }
        docs.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        if (startAfterId) docs = docs.filter((d) => d.id > startAfterId);
        docs = docs.slice(0, maxCount);
        return { docs, size: docs.length };
      }
    };
  }
  return {
    doc(path) { return makeDocRef(path); },
    collection(path) { return makeQuery(path); },
    async runTransaction(fn) {
      return fn({
        async getAll(...refs) { return refs.map((ref) => makeSnap(ref.path)); },
        async get(target) {
          if (target && typeof target._execute === 'function') return target._execute();
          return makeSnap(target.path);
        }
      });
    }
  };
}

function buildFixture(extra = {}) {
  const db = createInMemoryDb({
    'users/coach-1': { active: true, email: 'coach@example.com' },
    'teams/team-a': { active: true, name: 'Team A', ownerId: 'coach-1', adminEmails: [] },
    'teams/team-a/players/p1': { active: true, name: 'Player One' },
    'teams/team-a/players/p2': { active: true, name: 'Player Two' },
    'teams/team-a/players/p3': { active: true, name: 'Unrelated Player' },
    'teams/team-a/players/p-inactive': { active: false, name: 'Inactive Player' },
    [`${ROOT}/team-a/assignments/a1`]: {
      teamId: 'team-a',
      assignmentId: 'a1',
      title: 'Authorized Packet',
      playerIds: ['p1']
    },
    [`${ROOT}/team-a/assignments/a2`]: {
      teamId: 'team-a',
      assignmentId: 'a2',
      title: 'Other Packet',
      playerIds: ['p2']
    },
    [`${ROOT}/team-a/assignments/a-foreign`]: {
      teamId: 'team-b',
      assignmentId: 'a-foreign',
      title: 'Foreign Team Packet',
      playerIds: ['p1']
    },
    [`${ROOT}/team-a/tasks/${taskId('a1', 'p1')}`]: {
      teamId: 'team-a', assignmentId: 'a1', version: 1, playerId: 'p1', withdrawn: false, items: []
    },
    [`${ROOT}/team-a/tasks/${taskId('a1', 'p3')}`]: {
      teamId: 'team-a', assignmentId: 'a1', version: 1, playerId: 'p3', withdrawn: false, items: []
    },
    [`${ROOT}/team-a/tasks/${taskId('a2', 'p2')}`]: {
      teamId: 'team-a', assignmentId: 'a2', version: 1, playerId: 'p2', withdrawn: false, items: []
    },
    [`${ROOT}/team-a/tasks/${taskId('a-foreign', 'p1')}`]: {
      teamId: 'team-b', assignmentId: 'a-foreign', version: 1, playerId: 'p1', withdrawn: false, items: []
    },
    [`${ROOT}/team-a/outbox/del-a1`]: { teamId: 'team-a', assignmentId: 'a1', version: 1, state: 'sent' },
    [`${ROOT}/team-a/outbox/del-a2`]: { teamId: 'team-a', assignmentId: 'a2', version: 1, state: 'pending' },
    [`${ROOT}/team-a/outbox/del-orphan`]: { teamId: 'team-a', assignmentId: 'missing-assignment', version: 1, state: 'sent' },
    [`${ROOT}/team-a/outbox/del-foreign`]: { teamId: 'team-b', assignmentId: 'a1', version: 1, state: 'sent' },
    ...extra
  });
  const auth = {
    async getUser(uid) {
      return { uid, email: 'coach@example.com', emailVerified: true, disabled: false };
    }
  };
  const service = createResourcePacketsService({ db, auth, enabled: () => true });
  const ctx = { auth: { uid: 'coach-1', token: { email: 'coach@example.com', auth_time: 1000 } } };
  return { service, ctx };
}

test('omits unrelated assignments, tasks, players, and deliveries when scoped to an assignment (#5295)', async () => {
  const { service, ctx } = buildFixture();
  const result = await service.query({ teamId: 'team-a', view: 'staff', assignmentId: 'a1' }, ctx);

  assert.deepEqual(result.assignments.map((a) => a.assignmentId), ['a1']);
  assert.deepEqual(result.tasks.map((t) => `${t.assignmentId}:${t.playerId}`), ['a1:p1']);
  assert.deepEqual(result.players, [{ id: 'p1', name: 'Player One' }]);
  assert.deepEqual(result.deliveries, [{ deliveryId: 'del-a1', assignmentId: 'a1', version: 1, state: 'sent' }]);
});

test('omits unrelated assignments, tasks, players, and deliveries when scoped to playerIds (#5295)', async () => {
  const { service, ctx } = buildFixture();
  const result = await service.query({ teamId: 'team-a', view: 'staff', playerIds: ['p2'] }, ctx);

  assert.deepEqual(result.assignments.map((a) => a.assignmentId), ['a2']);
  assert.deepEqual(result.tasks.map((t) => `${t.assignmentId}:${t.playerId}`), ['a2:p2']);
  assert.deepEqual(result.players, [{ id: 'p2', name: 'Player Two' }]);
  assert.deepEqual(result.deliveries, [{ deliveryId: 'del-a2', assignmentId: 'a2', version: 1, state: 'pending' }]);
});

test('filters out cross-team assignments, untargeted tasks, inactive players, and orphaned deliveries in unscoped staff responses (#5295)', async () => {
  const { service, ctx } = buildFixture();
  const result = await service.query({ teamId: 'team-a', view: 'staff' }, ctx);

  assert.deepEqual(result.assignments.map((a) => a.assignmentId), ['a1', 'a2']);
  assert.deepEqual(result.tasks.map((t) => `${t.assignmentId}:${t.playerId}`), ['a1:p1', 'a2:p2']);
  assert.deepEqual(result.players.map((p) => p.id), ['p1', 'p2', 'p3']);
  assert.deepEqual(result.deliveries.map((d) => d.deliveryId), ['del-a1', 'del-a2']);
});

test('unscoped staff reads never present a partial draft as publishable', async () => {
  const draft = { teamId: 'team-a', assignmentId: 'a1', revision: 4, playerIds: ['p1', 'p-inactive'] };
  const seed = { [`${ROOT}/team-a/assignments/a1`]: draft };
  const { service, ctx } = buildFixture(seed);
  const input = { teamId: 'team-a', view: 'staff' };
  const legacy = await service.query(input, ctx);
  assert.deepEqual(legacy.assignments.map((row) => row.assignmentId), ['a2']);

  const review = { ...input, includeIncompleteAssignments: true };
  const flagged = await service.query(review, ctx);
  assert.deepEqual(flagged.assignments[0].playerIds, ['p1']);
  assert.equal(flagged.assignments[0].audienceIncomplete, true);
  assert.ok(!JSON.stringify(flagged).includes('p-inactive'));

  const reactivated = buildFixture({ ...seed, 'teams/team-a/players/p-inactive': { active: true, name: 'Other Player' } });
  for (const query of [input, review]) {
    const current = await reactivated.service.query(query, reactivated.ctx);
    assert.equal(current.assignments[0].revision, 4);
    assert.deepEqual(current.assignments[0].playerIds, ['p1', 'p-inactive']);
    assert.equal(current.assignments[0].audienceIncomplete, undefined);
  }
});

test('staff lists omit orphan tasks even for an active recipient of another assignment', async () => {
  const { service, ctx } = buildFixture({
    [`${ROOT}/team-a/tasks/${taskId('missing-assignment', 'p1')}`]: {
      teamId: 'team-a', assignmentId: 'missing-assignment', version: 1, playerId: 'p1', withdrawn: false, items: []
    }
  });
  const input = { teamId: 'team-a', view: 'staff' };
  for (const scope of [{}, { playerId: 'p1' }]) {
    const result = await service.query({ ...input, ...scope }, ctx);
    assert.deepEqual(result.tasks.filter((t) => t.playerId === 'p1').map((t) => t.assignmentId), ['a1']);
  }
  await assert.rejects(service.query({ ...input, assignmentId: 'missing-assignment', playerId: 'p1' }, ctx),
    { code: 'permission-denied' });
});

test('authorizes each staff page independently without replaying exhausted pages', async () => {
  const extra = {};
  for (let i = 0; i < 100; i++) {
    const key = String(i).padStart(3, '0');
    extra[`teams/team-a/players/${key}`] = { active: true };
    extra[`${ROOT}/team-a/assignments/${key}`] = { assignmentId: key, playerIds: [key] };
  }
  const { service, ctx } = buildFixture(extra);
  for (const scope of [{}, { playerId: 'p1' }, { assignmentId: 'a1' }]) {
    const input = { teamId: 'team-a', view: 'staff', ...scope };
    const first = await service.query(input, ctx);
    assert.ok(first.tasks.some((t) => t.assignmentId === 'a1' && t.playerId === 'p1'));
    assert.ok(first.deliveries.some((d) => d.deliveryId === 'del-a1'));
    const next = await service.query({ ...input, cursors: first.cursors }, ctx);
    assert.deepEqual(next.tasks, []);
    assert.deepEqual(next.deliveries, []);
    assert.deepEqual([...first.players, ...next.players].filter((p) => p.id === 'p1'), [{ id: 'p1', name: 'Player One' }]);
    assert.equal([...first.assignments, ...next.assignments].filter((a) => a.assignmentId === 'a1').length, 1);
  }
});

test('later tasks, deliveries and roster rows still resolve an exhausted assignment page', async () => {
  const { service, ctx } = buildFixture();
  const input = { teamId: 'team-a', view: 'staff', playerIds: ['p1'] };
  const result = await service.query({ ...input, cursors: { assignments: null, players: null } }, ctx);
  assert.deepEqual(result.assignments, []);
  assert.deepEqual(result.players, []);
  assert.deepEqual(result.tasks.map((t) => t.playerId), ['p1']);
  assert.deepEqual(result.deliveries.map((d) => d.deliveryId), ['del-a1']);
  const roster = await service.query({ ...input, cursors: { assignments: null, tasks: null, deliveries: null } }, ctx);
  assert.deepEqual(roster.players.map((p) => p.id), ['p1']);
});

test('projects mixed recipients and matches the actual delivery audience, not just the assignment', async () => {
  const { service, ctx } = buildFixture({
    [`${ROOT}/team-a/assignments/a1`]: { assignmentId: 'a1', playerIds: ['p1', 'p2', 'p-inactive', 'missing'] },
    [`${ROOT}/team-a/tasks/${taskId('a1', 'p2')}`]: { teamId: 'team-a', assignmentId: 'a1', playerId: 'p2' },
    [`${ROOT}/team-a/outbox/del-a1`]: { assignmentId: 'a1', playerIds: ['p1', 'p2'], version: 2, state: 'sent' },
    [`${ROOT}/team-a/outbox/individual`]: { assignmentId: 'a1', playerId: 'p2', version: 1, state: 'sent' },
    [`${ROOT}/team-a/outbox/previous`]: { assignmentId: 'a1', playerIds: ['p2'], version: 1, state: 'sent' },
    [`${ROOT}/team-a/resources/other`]: { resourceId: 'other' },
    'teams/team-a/games/other': { type: 'practice' }
  });
  for (const scope of [{ playerId: 'p1' }, { playerIds: ['p1'] }, { assignmentId: 'a1', playerId: 'p1' }]) {
    const result = await service.query({ teamId: 'team-a', view: 'staff', ...scope }, ctx);
    assert.deepEqual(result.assignments.map((a) => a.playerIds), [['p1']]);
    assert.deepEqual(result.players.map((p) => p.id), ['p1']);
    assert.deepEqual(result.tasks.map((t) => t.playerId), ['p1']);
    assert.deepEqual(result.deliveries, [{ deliveryId: 'del-a1', assignmentId: 'a1', version: 2, state: 'sent' }]);
    assert.deepEqual(result.resources, []);
    assert.deepEqual(result.practices, []);
  }
  const packet = await service.query({ teamId: 'team-a', view: 'staff', assignmentId: 'a1' }, ctx);
  assert.deepEqual(packet.assignments[0].playerIds, ['p1', 'p2']);
});

test('explicit scopes fail closed even when the corresponding pages are exhausted', async () => {
  const { service, ctx } = buildFixture();
  const input = { teamId: 'team-a', view: 'staff', cursors: { assignments: null, players: null, tasks: null } };
  for (const scope of [
    { assignmentId: 'a-foreign' }, { assignmentId: 'absent' }, { playerId: 'missing' },
    { playerIds: ['p1', 'p-inactive'] }, { assignmentId: 'a1', playerIds: ['p1', 'p2'] }
  ]) {
    await assert.rejects(service.query({ ...input, ...scope }, ctx), { code: 'permission-denied' });
  }
  await assert.rejects(service.query({ ...input, playerId: 'p1', playerIds: ['p2'] }, ctx), { code: 'invalid-argument' });
});

test('mismatched task identity is omitted from lists and rejected for an explicit pair', async () => {
  const { service, ctx } = buildFixture({
    [`${ROOT}/team-a/tasks/${taskId('a1', 'p1')}`]: { teamId: 'team-a', assignmentId: 'a2', playerId: 'p2' }
  });
  const input = { teamId: 'team-a', view: 'staff' };
  const result = await service.query(input, ctx);
  assert.deepEqual(result.tasks.map((t) => t.playerId), ['p2']);
  await assert.rejects(service.query({ ...input, assignmentId: 'a1', playerId: 'p1', cursors: { tasks: null } }, ctx),
    { code: 'permission-denied' });
});

test('requesting several roster members does not include a player without a matching assignment', async () => {
  const { service, ctx } = buildFixture();
  const input = { teamId: 'team-a', view: 'staff', playerIds: ['p1', 'p2', 'p3'] };
  const result = await service.query(input, ctx);
  assert.deepEqual(result.players.map((p) => p.id), ['p1', 'p2']);
  const roster = await service.query({ ...input, cursors: { assignments: null, tasks: null, deliveries: null } }, ctx);
  assert.deepEqual(roster.players, result.players);
});

test('staff verifies versioned tasks and deliveries independently of the editable audience', async () => {
  const base = `${ROOT}/team-a`;
  const assignment = `${base}/assignments/a1`;
  const { service, ctx } = buildFixture({
    [assignment]: { assignmentId: 'a1', publishedVersion: 2, playerIds: ['p3'] },
    [`${assignment}/versions/1`]: { assignmentId: 'a1', version: 1, playerIds: ['p2'] },
    [`${assignment}/versions/2`]: { assignmentId: 'a1', version: 2, playerIds: ['p1', 'p-inactive'] },
    [`${base}/tasks/${taskId('a1', 'p1')}`]: { teamId: 'team-a', assignmentId: 'a1', version: 2, playerId: 'p1', withdrawn: false },
    [`${base}/tasks/${taskId('a1', 'p2')}`]: { teamId: 'team-a', assignmentId: 'a1', version: 1, playerId: 'p2', withdrawn: false },
    [`${base}/tasks/${taskId('a1', 'p3')}`]: { teamId: 'team-a', assignmentId: 'a1', version: 2, playerId: 'p3', withdrawn: false },
    [`${base}/outbox/del-a1`]: { assignmentId: 'a1', playerIds: ['p2'], version: 1 },
    [`${base}/outbox/new`]: { assignmentId: 'a1', playerIds: ['p1'], version: 2 },
    [`${base}/outbox/wrong`]: { assignmentId: 'a1', playerIds: ['p3'], version: 2 },
    [`${base}/outbox/inactive`]: { assignmentId: 'a1', playerIds: ['p-inactive'], version: 2 }
  });
  const input = { teamId: 'team-a', view: 'staff', assignmentId: 'a1' };
  const packet = await service.query(input, ctx);
  assert.deepEqual(packet.assignments.map(a => a.playerIds), [['p3']]);
  assert.deepEqual(packet.tasks.map(t => t.playerId), ['p1']);
  assert.deepEqual(packet.deliveries.map(d => d.version), [1, 2]);
  assert.deepEqual(packet.players.map(p => p.id), ['p1', 'p2', 'p3']);
  const live = await service.query({ ...input, playerId: 'p1', cursors: { assignments: null, players: null } }, ctx);
  assert.deepEqual(live.tasks.map(t => t.playerId), ['p1']);
  assert.deepEqual(live.deliveries.map(d => d.version), [2]);
  const history = await service.query({ ...input, playerId: 'p2',
    cursors: { assignments: null, tasks: null, deliveries: null } }, ctx);
  assert.deepEqual(history.players.map(p => p.id), ['p2']);
  assert.deepEqual(history.deliveries, []);
  const roster = await service.query({ teamId: 'team-a', view: 'staff', playerId: 'p1',
    cursors: { assignments: null, tasks: null, deliveries: null } }, ctx);
  assert.deepEqual(roster.players.map(p => p.id), ['p1']);
});

test('missing or mismatched publications cannot fall back to draft recipients', async () => {
  const assignment = `${ROOT}/team-a/assignments/a1`;
  const published = { assignmentId: 'a1', version: 1, playerIds: ['p1'] };
  for (const publication of [undefined, { ...published, assignmentId: 'a2' }, { ...published, teamId: 'team-b' },
    { ...published, version: 2 }, { ...published, playerIds: ['p2'] }]) {
    const { service, ctx } = buildFixture({
      [assignment]: { assignmentId: 'a1', publishedVersion: 1, playerIds: ['p1'] },
      ...(publication && { [`${assignment}/versions/1`]: publication })
    });
    const result = await service.query({ teamId: 'team-a', view: 'staff', assignmentId: 'a1', playerId: 'p1' }, ctx);
    assert.deepEqual(result.tasks, []);
    assert.deepEqual(result.deliveries, []);
  }
});

test('staff lists normalize standalone legacy tasks only for the exact active recipient', async () => {
  const base = `${ROOT}/team-a`;
  const item = { resourceId: 'drill', url: 'https://example.com/drill' };
  const extra = {};
  function seed(assignmentId, playerId, fields = {}, key = taskId(assignmentId, playerId)) {
    extra[`${base}/tasks/${key}`] = { teamId: 'team-a', assignmentId, playerId, ...item, ...fields };
  }
  seed('legacy', 'p3');
  seed('inactive', 'p-inactive');
  seed('absent', 'unknown');
  seed('foreign', 'p3', { teamId: 'team-b' });
  seed('wrong-key', 'p3', {}, 'wrong');
  seed('withdrawn', 'p3', { withdrawn: true });
  seed('modern', 'p3', { version: 1, withdrawn: false });
  seed('schema', 'p3', { schemaVersion: 1, withdrawn: false });
  seed('invalid', 'p3', { url: 'invalid' });
  seed('empty', 'p3', { resourceId: undefined, url: undefined });
  seed('a-foreign', 'p3');
  seed('a2', 'p3');
  extra[`${base}/outbox/legacy`] = { assignmentId: 'legacy', version: 1, playerIds: ['p3'] };
  const { service, ctx } = buildFixture(extra);
  const input = { teamId: 'team-a', view: 'staff' };
  const all = await service.query({ ...input, cursors: { players: null, assignments: null } }, ctx);
  assert.deepEqual(all.tasks.map(t => t.assignmentId).sort(), ['a1', 'a2', 'legacy']);
  const scoped = await service.query({ ...input, playerId: 'p3' }, ctx);
  assert.deepEqual(scoped.tasks.map(t => t.assignmentId), ['legacy']);
  assert.equal(scoped.tasks[0].items[0].resourceVersion, 1);
  assert.equal(scoped.tasks[0].url, undefined);
  assert.deepEqual(scoped.assignments, []);
  assert.deepEqual(scoped.deliveries, []);
  assert.deepEqual(scoped.players.map(p => p.id), ['p3']);
  const roster = await service.query({ ...input, playerId: 'p3', cursors: { tasks: null, assignments: null } }, ctx);
  assert.deepEqual(roster.players, scoped.players);
  assert.deepEqual(roster.tasks, []);
  const sibling = await service.query({ ...input, playerId: 'p2' }, ctx);
  assert.deepEqual(sibling.tasks.map(t => t.assignmentId), ['a2']);
  await assert.rejects(service.query({ ...input, assignmentId: 'legacy', playerId: 'p3' }, ctx),
    { code: 'permission-denied' });
});

test('a saved draft retains only the prior legacy audience for live staff tasks', async () => {
  const base = `${ROOT}/team-a`;
  const assignmentId = 'converted';
  const task = { teamId: 'team-a', assignmentId, items: [{ resourceId: 'old', url: 'https://example.com/old' }] };
  const { service, ctx } = buildFixture({
    [`${base}/assignments/${assignmentId}`]: { assignmentId, schemaVersion: 1, publishedVersion: 0,
      playerIds: ['p2'], legacyAudience: ['p3'], legacyVersionFloor: 1, lastMutation: { action: 'saveDraft' } },
    [`${base}/tasks/${taskId(assignmentId, 'p3')}`]: { ...task, playerId: 'p3' },
    [`${base}/tasks/${taskId(assignmentId, 'p2')}`]: { ...task, playerId: 'p2' }
  });
  const input = { teamId: 'team-a', view: 'staff', assignmentId };
  const result = await service.query(input, ctx);
  assert.deepEqual(result.tasks.map(t => t.playerId), ['p3']);
  assert.deepEqual(result.assignments, [{ assignmentId, schemaVersion: 1, publishedVersion: 0, playerIds: ['p2'] }]);
  const live = await service.query({ ...input, playerId: 'p3' }, ctx);
  assert.deepEqual(live.assignments, []);
  assert.deepEqual(live.tasks[0].items.map(i => i.resourceId), ['old']);
});

test('assignment roster traverses long delivery history independently and pages recipients once', async () => {
  const base = `${ROOT}/team-a`;
  const assignment = `${base}/assignments/history`;
  const extra = { [assignment]: { assignmentId: 'history', publishedVersion: 101, playerIds: ['p1'] } };
  const historical = Array.from({ length: 100 }, (_, i) => `z${String(i).padStart(3, '0')}`);
  for (const pid of historical) extra[`teams/team-a/players/${pid}`] = { active: true };
  for (let version = 1; version <= 101; version++) {
    const playerIds = version === 1 ? historical : ['p1'];
    extra[`${assignment}/versions/${version}`] = { assignmentId: 'history', version, playerIds };
    extra[`${base}/outbox/${version === 1 ? 'last' : String(version).padStart(3, '0')}`] =
      { assignmentId: 'history', version, playerIds };
  }
  const { service, ctx } = buildFixture(extra);
  const input = { teamId: 'team-a', view: 'staff', assignmentId: 'history' };
  const first = await service.query(input, ctx);
  assert.equal(first.deliveries.length, 100);
  assert.equal(first.players.length, 100);
  assert.equal(first.cursors.players, historical[98]);
  const next = await service.query({ ...input, cursors: first.cursors }, ctx);
  assert.deepEqual(next.deliveries.map(d => d.version), [1]);
  assert.deepEqual([...first.players, ...next.players].map(p => p.id), ['p1', ...historical]);
  assert.equal(next.cursors.players, null);
  const roster = await service.query({ ...input, cursors: { deliveries: null } }, ctx);
  assert.deepEqual(roster.players, first.players);
  assert.deepEqual(roster.deliveries, []);
});

test('roster-only reads use the first validated task or delivery, not the first candidate', async () => {
  const base = `${ROOT}/team-a`;
  const assignment = `${base}/assignments/history`;
  const { service, ctx } = buildFixture({
    [`${base}/assignments/a2`]: { assignmentId: 'a2', playerIds: ['p1'] },
    [assignment]: { assignmentId: 'history', publishedVersion: 2, playerIds: ['p1'] },
    [`${assignment}/versions/1`]: { assignmentId: 'history', version: 1, playerIds: ['p3'] },
    [`${assignment}/versions/2`]: { assignmentId: 'history', version: 2, playerIds: ['p2'] },
    [`${base}/tasks/000-stale`]: { teamId: 'team-a', assignmentId: 'a2', playerId: 'p2', version: 1, withdrawn: false },
    [`${base}/tasks/${taskId('history', 'p2')}`]: { teamId: 'team-a', assignmentId: 'history', playerId: 'p2', version: 2, withdrawn: false },
    [`${base}/outbox/000-invalid`]: { assignmentId: 'history', version: 2, playerIds: ['p3'] },
    [`${base}/outbox/last-valid`]: { assignmentId: 'history', version: 1, playerIds: ['p3'] }
  });
  const input = { teamId: 'team-a', view: 'staff', cursors: { assignments: null, tasks: null, deliveries: null } };
  const tasks = await service.query({ ...input, playerId: 'p2' }, ctx);
  assert.deepEqual(tasks.players.map(p => p.id), ['p2']);
  const history = await service.query({ ...input, assignmentId: 'history', playerId: 'p3' }, ctx);
  assert.deepEqual(history.players.map(p => p.id), ['p3']);
});

test('withdrawn history does not consume the selected roster limit', async () => {
  const base = `${ROOT}/team-a`;
  const extra = {};
  for (let i = 0; i < 101; i++) {
    const assignmentId = `republished-${i}`;
    const assignment = `${base}/assignments/${assignmentId}`;
    extra[assignment] = { assignmentId, publishedVersion: 2, playerIds: ['p3'] };
    extra[`${assignment}/versions/2`] = { assignmentId, version: 2, playerIds: ['p3'] };
    for (const playerId of ['former', 'p3']) {
      extra[`${base}/tasks/${taskId(assignmentId, playerId)}`] =
        { teamId: 'team-a', assignmentId, playerId, version: playerId === 'former' ? 1 : 2, withdrawn: playerId === 'former' };
    }
  }
  extra['teams/team-a/players/former'] = { active: true };
  const { service, ctx } = buildFixture(extra);
  const input = { teamId: 'team-a', view: 'staff', playerIds: ['former', 'p3'] };
  const first = await service.query(input, ctx);
  const next = await service.query({ ...input, cursors: first.cursors }, ctx);
  assert.deepEqual([...first.players, ...next.players].map(p => p.id), ['p3']);
  const tasks = [...first.tasks, ...next.tasks];
  assert.equal(tasks.length, 101);
  assert.ok(tasks.every(t => t.playerId === 'p3'));
});

test('all scoped cursors are returned rows and preserve later matches without replay', async () => {
  const base = `${ROOT}/team-a`;
  const extra = { 'teams/team-a/players/no-match': { active: true } };
  const expected = [];
  const taskKeys = new Set();
  for (let i = 0; expected.length < 101 || i < 202; i++) {
    const assignmentId = `scan-${String(i).padStart(4, '0')}`;
    const key = taskId(assignmentId, 'p3');
    const playerId = key[0] >= '8' && expected.length < 101 ? 'p3' : 'p2';
    extra[`${base}/assignments/${assignmentId}`] = { assignmentId, playerIds: [playerId] };
    // Use query order for the assignments and delivery streams; tasks retain canonical document IDs.
    extra[`${base}/tasks/${taskId(assignmentId, playerId)}`] =
      { teamId: 'team-a', assignmentId, playerId, version: 1, withdrawn: false };
    extra[`${base}/outbox/${assignmentId}`] = { assignmentId, playerIds: [playerId] };
    if (playerId === 'p3') {
      expected.push(assignmentId);
      taskKeys.add(key);
    }
  }
  const { service, ctx } = buildFixture(extra);
  const input = { teamId: 'team-a', view: 'staff', playerId: 'p3' };
  const first = await service.query(input, ctx);
  assert.equal(first.assignments.length, 100);
  assert.equal(first.tasks.length, 100);
  assert.equal(first.deliveries.length, 100);
  assert.equal(first.cursors.assignments, first.assignments.at(-1).assignmentId);
  assert.equal(first.cursors.deliveries, first.deliveries.at(-1).deliveryId);
  assert.equal(first.cursors.tasks, taskId(first.tasks.at(-1).assignmentId, 'p3'));
  assert.ok(taskKeys.has(first.cursors.tasks));
  const next = await service.query({ ...input, cursors: first.cursors }, ctx);
  for (const name of ['assignments', 'tasks', 'deliveries']) {
    assert.equal(next.cursors[name], null);
    assert.deepEqual([...first[name], ...next[name]].map(row => row.assignmentId).sort(), expected);
  }
  const noMatch = await service.query({ ...input, playerId: 'no-match' }, ctx);
  for (const name of ['assignments', 'tasks', 'deliveries']) {
    assert.deepEqual(noMatch[name], []);
    assert.equal(noMatch.cursors[name], null);
  }
});
