'use strict';
const { test, before } = require('node:test');
const { deepStrictEqual: eq, notEqual } = require('node:assert');
const { standardFixtures } = require('./standard-stat-fixtures.cjs');
const { resolveStandardStatPolicy } = require('../standard-stat-visibility.cjs');
const { serializePublicOpponentStats } = require('../public-team-api-core.cjs');
const { buildTrackerEventDocument } = require('../../apps/app/src/lib/statTrackingEvent.ts');
const { commitStandardTrackerFinishData } = require('../../js/track-finish.js');
const { buildFinishCompletionPlan } = require('../../js/live-tracker-finish.js');
const { buildGoalSportEvent } = require('../../js/live-scorekeeping-goal-sports.js');
const { liveStatsMetadata, liveStatsMatchEpoch } = require('../../js/live-aggregate-stats.js');
const { playerActions } = require('../../js/player-replay.js');
const { buildReplaySessionState } = require('../../js/live-game-replay.js');
const tools = require('../../js/live-game-state.js');
const overlay = require('../../js/live-game-overlay-model.js');
const { loadReplayActionSource } = require('../../js/replay-action-source.js');
const { fingerprintReplayActions, createOverlayReplayActions, resolveReplayActionRequest } = require('../../js/live-game-overlay-actions.js');
const { buildVerifiedFinalizedReplayAlignment } = require('../../scripts/verified-finalized-replay-alignment.mjs');
const { projectStandardEvent: event, projectStandardTotals: totals, projectStandardOpponents: opponents,
  projectStandardReplay: replay } = require('../standard-stat-projector.cjs');

const f = standardFixtures(), scope = { ...f.scope, instanceId: 'i1', resetEpoch: '' };
const resolve = (config, game = f.game) => resolveStandardStatPolicy({
  ...f.scope,
  readDocument: path => f.snapshot(path, path === f.gamePath ? game : config)
});
let policy;
before(async () => { policy = await resolve(f.config); });
function ctx(kind = 'liveEvents', rowId = 'e1', options = {}) {
  const c = { ...scope, policy, kind, rowId, membership: 'current', complete: true, ...options };
  const path = kind === 'game' ? f.gamePath : f.gamePath + '/' + kind + '/' + rowId;
  const { createTime, updateTime } = f.snapshot(path);
  c.version = { path, createTime, updateTime };
  c.bindings = new Map();
  return c;
}
function bind(c, key = 'point', playerId = 'p1', side = 'team', extra = {}) {
  const { kind, rowId, resetEpoch } = c, metricId = 'm1';
  const identity = { ...scope, resetEpoch, kind, rowId, playerId, side, metricId };
  if (!c.bindings.has(playerId)) c.bindings.set(playerId, new Map());
  c.bindings.get(playerId).set(key, { identity, metricId, status: 'fresh', version: c.version, ...extra });
  return c;
}
const shot = { ...f.liveEvents[0], value: -2 };
const flat = ({ id, data }) => ({ id, ...data });
test('T1: Standard transaction, Live Finish and app rows keep signed values and original positions', async () => {
  const log = [0, null, undefined, -2, 2].map((value, i) => ({
    text: 'detail', clock: '2:05', period: 'Q1', ts: 10,
    timestamp: 10, undoData: { ...shot, value, ...(i === 4 ? { playerId: 'p2', isOpponent: true } : {}) }
  }));
  const writes = [], uid = 'u1';
  let score;
  await commitStandardTrackerFinishData({
    ...f.scope, currentUserUid: uid, gameLog: log, expectedEpoch: '',
    doc: (_, path, id) => ({ path: path + '/' + id, id }), serverTimestamp: () => 12, finalHome: 3, finalAway: 1,
    runTransaction: (_, run) => run({ get: () => f.documents[f.gamePath], set: (ref, data) => writes.push({ ...ref, data }),
      update: (_, data) => { score = data; } })
  });
  const live = buildFinishCompletionPlan({ log, requestedHome: 3, requestedAway: 1, isHome: false });
  eq([score, live.gameUpdate].map(g => [g.homeScore, g.awayScore, g.scoreOrientation]), [[3, 1, 'team-opponent'], [1, 3, 'venue']]);
  const app = log.map(row => buildTrackerEventDocument(row, { uid }));
  for (const rows of [writes.map(w => w.data), live.eventWrites.map(w => w.data), app]) {
    eq(rows.map(r => r.value), rows === app ? [0, 0, null, -2, 2] : [null, null, null, -2, 2]);
    const results = rows.map((r, i) => event(r, bind(ctx('events', writes[i].id), 'point', r.playerId, i === 4 ? 'opponent' : 'team')));
    eq(results.map(r => r.status), ['omit', 'omit', 'omit', 'row', 'row']);
    eq(flat(results[3]), { id: 'finish-log-000004', ...shot, statKey: 'pts', text: '-2 pts', period: 'Q1', gameTime: '2:05', timestamp: 10 });
    eq(results[4].data.isOpponent, true);
  }
});
test('T1–2: live payload, numeric provenance and typed corrections only', () => {
  const src = require('node:fs').readFileSync(require.resolve('../../js/live-tracker.js'), 'utf8');
  const functions = ['baseLiveEvent', 'buildStatEvent'].map(k => src.match(new RegExp('function ' + k + '\\([\\s\\S]*?\\n}'))[0]);
  const build = require('node:vm').runInNewContext(functions.join('\n') + '\nbuildStatEvent', {
    state: { period: 1, clock: 40, home: 3, away: 1 }, currentGame: { isHome: false }, roster: [], currentUser: {} });
  const raw = { ...build({ ...shot, videoTimestampCaptureActive: true, streamRelativeTimestampMs: 0 }, 'remove detail') };
  const c = bind(ctx()), approved = event(raw, c).data;
  eq(approved, { ...shot, statKey: 'pts', period: '1', gameClockMs: 40, homeScore: 1, awayScore: 3,
    scoreOrientation: 'venue', description: 'REMOVE -2 pts' });
  const zero = { ...raw, value: 0, originalValue: 0 };
  const proof = { identity: f.fresh.identity, version: c.version, originalValue: 0 };
  for (const value of [0, null, undefined, '0', Infinity, NaN]) eq(event({ ...zero, value }, c).status, 'omit');
  eq(event(zero, bind(c, 'point', 'p1', 'team', { zeroProof: proof })).data.value, 0);
  eq(event(zero, bind(c, 'point', 'p1', 'team', { zeroProof: { ...proof, version: null } })).status, 'omit');
  eq(event({ ...raw, value: 1 }, c).data.streamRelativeTimestampMs, 0);
  for (const value of [0, null, undefined]) eq(event({ ...build({ ...shot, value, streamRelativeTimestampMs: null }) }, bind(ctx())).status, 'omit');
  for (const value of [-2, 2]) {
    const app = { ...shot, value, ...liveStatsMetadata(), eventId: 'app-live-1', description: 'Undo detail', ...f.score,
      createdAt: { seconds: 10, nanoseconds: 1000000 }, period: 'ET2', createdByName: 'detail' };
    eq(event(app, bind(ctx('liveEvents', 'app-live-1'))).data, { ...shot, ...f.score, statKey: 'pts', value,
      description: value < 0 ? 'UNDO -2 pts' : '2 pts', scoreOrientation: 'venue', createdAt: 10001, period: 'ET2' });
  }
  for (const [description, correctionKind, verb] of [['undo: detail', undefined, 'UNDO '], ['undone', undefined, ''], ['x', 'remove', 'REMOVE ']])
    eq(event({ ...shot, description, correctionKind }, c).data.description, verb + '-2 pts');
  for (const patch of ['note', 'game_log', 'undo', 'log_remove', 'void', 'other'].map(type => ({ type })).concat(
    [{ voided: true }, { void: true }, { status: 'void' }, { teamSide: 'away' }, { isOpponent: 0 }]))
    eq(event({ ...shot, ...patch }, c).status, 'omit');
});
test('T2–3: typed controls, badge and app provenance, goals and explicit football sides', async () => {
  for (const type of ['lineup', 'sub', 'substitution', 'reset', 'clock_start', 'period_change']) {
    const data = event({ type, stats: f.score, onCourt: ['p1', {}, 'x'], bench: [['p2']], period: 'detail' },
      ctx('liveEvents', 'e1', { roster: new Set(['p1']) })).data;
    eq(data, { type, description: type.replaceAll('_', ' '), onCourt: ['p1'], bench: [] });
  }
  for (const type of ['clock_sync', 'clock_pause', 'score_update']) {
    const badge = { type, source: 'badge-score-controller', scoreOrientation: 'venue', liveClockRunning: false,
      ...f.score, gameClockMs: 20, period: 'Q2', timestamp: 21, createdAt: 21, description: 'detail' };
    const { source, timestamp, ...expected } = badge;
    eq(event(badge, ctx()).data, { ...expected, description: type.replaceAll('_', ' ') });
    for (const [rowId, producer, order] of [['e1', source, 'venue'], ['app-live-x', null, 'venue'], ['e1', null, 'team-opponent']])
      eq(event({ ...badge, scoreOrientation: undefined, id: 'app-live-x' }, ctx('liveEvents', rowId, { producer })).data.scoreOrientation, order);
  }
  for (const teamSide of ['home', 'away']) {
    const goal = buildGoalSportEvent({ teamSide, player: { id: 'p1' } }), away = teamSide === 'away';
    eq(event(goal, bind(ctx('liveEvents', 'e1', { policy: await resolve(f.soccer) }), 'goals', 'p1', away ? 'opponent' : 'team')).data.isOpponent, away);
    const undoData = { type: 'football_score', value: 6, teamSide };
    const { data } = buildFinishCompletionPlan({ log: [{ undoData, ts: 1 }] }).eventWrites[0];
    eq(event(data, ctx('events')).status, 'omit');
    eq(event({ ...data, teamSide }, ctx('events')).data.isOpponent, away);
    eq(event({ ...undoData, points: 6, playerId: 'p1' }, ctx()).data,
      { type: 'football_score', points: 6, teamSide, isOpponent: away, description: 'football score' });
  }
});
test('T4–5: independent totals, participation, opponent sources and reset epochs', async () => {
  const raw = { stats: { pts: 0, WR: 2, CP: 3, fouls: 4 }, point: 0, timeMs: 5, ...f.participation };
  const before = structuredClone(raw), c = ctx('aggregatedStats', 'p1');
  for (const k of ['pts', 'point', 'WR', 'CP', 'fouls', 'timeMs']) bind(c, k);
  eq(totals(raw, c).data, { stats: { pts: 0, wins: 3 }, ...f.participation });
  eq(totals({ ...raw, point: 2 }, c).data.stats, { wins: 3 });
  eq(totals({ ...raw, stats: { pts: '2' }, point: NaN }, c).data.stats, {});
  eq(raw, before);
  const timing = { columns: ['timeMs', 'fouls'] };
  eq(totals(raw, { ...c, policy: await resolve(timing) }).data, { ...f.participation, stats: { fouls: 4 }, timeMs: 5 });
  const hidden = await resolve({ statDefinitions: timing.columns.map(id => ({ id, visibility: 'private' })) });
  eq(totals(raw, { ...c, policy: hidden }).data, { ...f.participation, stats: {} });
  eq(totals({ WR: 2, participated: false }, c).data, { stats: {}, participated: false, didNotPlay: true, participationStatus: 'did-not-appear' });
  eq(totals({ points: 0, point: 3 }, c).data, { stats: { pts: 3 } });
  const unavailable = await resolve(null);
  eq(totals(raw, { ...c, policy: unavailable }).data, { stats: {}, ...f.participation });
  eq(event({ type: 'clock_pause' }, ctx('liveEvents', 'e1', { policy: unavailable })).status, 'row');
  const game = { liveResetEventId: 'r' }, tags = liveStatsMetadata(game);
  const currentTotals = bind(ctx('aggregatedStats', 'p1', { resetEpoch: tags.liveStatsEpoch }), 'pts');
  eq(totals({ ...raw, ...tags }, currentTotals).data, { stats: { pts: 0 }, ...f.participation, ...tags });
  for (const [meta, status] of [[tags, 'row'], [{}, 'incomplete'], [{ liveStatsVersion: 1 }, 'incomplete'], [liveStatsMetadata(), 'omit']]) {
    eq(liveStatsMatchEpoch(meta, game), status === 'row');
    eq(totals({ ...raw, ...meta }, { ...c, resetEpoch: tags.liveStatsEpoch, membership: status === 'omit' ? 'obsolete' : 'current' }).status, status);
  }
  for (const [kind, id] of [['game', 'g1'], ['trackerStaff', 'opponents']]) {
    const o = ctx(kind, id, { policy: await resolve(f.soccer) });
    for (const k of ['goals', 'saves', 'WR']) bind(o, k, 'o1', 'opponent');
    const result = opponents({ opponentStats: { o1: f.opponentEntries[0].stats, o2: { WR: 2 } },
      ...(kind === 'game' ? {} : liveStatsMetadata()) }, o);
    eq(result.data, { o1: { goals: 0, saves: 3 } });
    eq(serializePublicOpponentStats(result.data, ['goals', 'saves']), result.data);
    eq(opponents({ opponentStats: {} }, o).data, {});
    eq(opponents({}, { ...o, complete: false }).status, 'incomplete');
  }
});
test('T5–6: exact evidence and deterministic same-ID retries across policy edits', async () => {
  const c = bind(ctx()), first = event(shot, c);
  for (const patch of [{ complete: false }, { membership: 'pending' }, { version: null }, { instanceId: '' }])
    eq(event(shot, { ...c, ...patch }).status, 'incomplete');
  for (const membership of ['obsolete', 'deleted', 'void']) eq(event(null, { ...c, membership }).status, 'omit');
  const later = { ...c.version, updateTime: { ...c.version.updateTime, nanoseconds: 2 } };
  for (const patch of [{ version: later }, { instanceId: 'i2' }, { resetEpoch: 'r' }]) eq(event(shot, { ...c, ...patch }).status, 'omit');
  eq(event(shot, c), first);
  eq(event(shot, { ...c, policy: { ...policy, configVersion: null } }).status, 'incomplete');
  for (const patch of [{ liveStatsVersion: 1 }, { liveStatsEpoch: '' }, { liveStatsEpoch: 'old', liveStatsVersion: 1 }])
    eq(event({ ...shot, ...patch }, c).status, 'incomplete');
  const restricted = await resolve({ statDefinitions: [{ id: 'pts', visibility: 'private' }] });
  const denied = event(shot, { ...c, policy: restricted });
  eq(denied.status, 'omit');
  const historical = history => bind(ctx(), 'point', 'p1', 'team', { status: 'historical-complete', history });
  eq(event(shot, historical(denied.evidence)).status, 'omit');
  eq(event(shot, historical(first.evidence)).status, 'row');
  eq(event(shot, { ...historical(first.evidence), policy: restricted }).status, 'omit');
  const defaults = await resolve(null, { type: 'game' });
  for (const prior of [[], [f.prior]]) {
    const b = bind(ctx('liveEvents', 'e1', { policy: defaults }), 'PTS', 'p1', 'team', { status: 'historical-complete', history: prior });
    eq(event({ ...shot, statKey: 'PTS' }, b).status, prior.length ? 'row' : 'omit');
  }
  const mixed = await resolve({ statDefinitions: [{ id: 'a', label: 'B' }, { id: 'b' }, { id: 'x', scope: 'team' }, { id: 'y', type: 'derived' }] });
  for (const statKey of ['a', 'B', 'x', 'y', 'unknown'])
    eq(event({ ...shot, statKey }, bind(ctx('liveEvents', 'e1', { policy: mixed }), statKey)).status, 'omit');
  eq(event(shot, bind(ctx(), 'point', 'p1', 'team', { privatePlayerStats: { ...f.privatePlayerStats, stats: { pts: 0 } } })).status, 'omit');
  for (const k of ['playerId', 'rowId', 'metricId', 'side', 'kind', 'gameId'])
    eq(event(shot, bind(ctx(), 'point', 'p1', 'team', { identity: { ...f.fresh.identity, [k]: 'other' } })).status, 'omit');
});
const row = (id, extra = {}, kind = 'liveEvents') => ({ raw: { ...f.liveEvents[0], ...extra }, context: bind(ctx(kind, id)) });
const display = rows => rows.map(({ raw, context }) => flat(event(raw, context)));
const final = (n, extra) => row('finish-log-' + String(n).padStart(6, '0'), { timestamp: 5, period: '1', gameTime: '2:05', ...extra }, 'events');
const game = { id: 'g1', isHome: false, scoreOrientation: 'venue', hasRecordedReplay: true };
test('T7: ordinary display consumes ordinal copies once, not verified links', async () => {
  for (const period of ['Extra 1', ' Extra 1 ']) {
    const tap = { period, gameClockMs: 125000, createdAt: 1 };
    const taps = [row('old', tap), row('kept', { ...tap, gameClockMs: 120000, createdAt: 2 })];
    for (const [verb, clock, ids] of [['REMOVE', '02:00', ['kept']], ['UNDO', '02:05', ['old']], ['', '02:00', ['old', 'kept']]]) {
      const live = verb ? taps.concat(row('rev', { ...shot, period, description: verb, createdAt: 3 })) : taps;
      const finalized = [final(3, { period, gameTime: clock }), final(1, { period, value: 1 })];
      for (const item of [...live, ...finalized]) item.context.periods = [period];
      const result = await playerActions({ ...scope, game: { ...game, replayAlignment: { sourceKind: 'live' } }, playerId: 'p1',
        finalized: display(finalized) }, { database: { getLiveEvents: async () => display(live) } });
      eq(result.map(e => e.id), ids.concat('finish-log-000001'), JSON.stringify({ period, verb }));
      for (const e of result) eq(await e.replay, null);
    }
  }
  for (const item of [row('blank', { period: ' \t ' }), final(1, { period: ' \t ' })]) {
    item.context.periods = [item.raw.period];
    eq(Object.hasOwn(display([item])[0], 'period'), false);
  }
});
const videoId = '0123456789a', durationSec = 100, sourceRevision = 'b'.repeat(64);
const current = { ...scope, sourceRevision, sourceKind: 'finalized', complete: true, videoId, durationSec, recordingId: 'r1', game };
const ids = rows => rows.map(e => e.id);
for (const [label, nanos, period] of [
  ['control', 123000000, 'Extra 1'],
  ['Admin timestamp', 123456000, 'Extra 1'],
  ['trusted label', 123000000, ' Extra 1 '],
]) test('T8–9: verified finalized clip matches source: ' + label, async () => {
  const { Timestamp } = require('firebase-admin/firestore');
  const timestamp = new Timestamp(5, nanos);
  const item = final(3, { timestamp, period });
  item.context.periods = [period];
  const rows = [item], id = item.context.rowId;
  const events = [{ ...display(rows)[0], timestamp, period }];
  const source = await loadReplayActionSource({ game, database: { getGameEvents: async () => events }, liveEvents: [] });
  const alignment = await buildVerifiedFinalizedReplayAlignment({ videoId, durationSec, events,
    marks: [{ id, earliestSec: 40, latestSec: 43, verificationRef: 'checked' }] });
  const c = { ...current, revision: alignment.revision };
  const result = replay(rows, c, { ...c, alignment });
  eq(result.events[0].createdAtMs, source.events[0].createdAtMs);
  eq(result.events[0].period, source.events[0].period);
  eq(result.actionRev, source.actionRev);
  eq(result.alignment, alignment);
  checkClip(result, c, id);
});
test('T8–9: full finalized coverage, exact marks and current recording', async () => {
  const rows = [final(3, { id: 'bad', videoTimestampCaptureActive: true, streamRelativeTimestampMs: 0 }), final(1)];
  const events = display(rows), id = events[0].id;
  const source = await loadReplayActionSource({ game, database: { getGameEvents: async () => events }, liveEvents: [] });
  const alignment = await buildVerifiedFinalizedReplayAlignment({ videoId, durationSec, events,
      marks: [{ id, earliestSec: 40, latestSec: 43, verificationRef: 'checked' }] });
  const c = { ...current, revision: alignment.revision }, proof = { ...c, alignment };
  const result = replay(rows, c, proof);
  eq(result.actionRev, source.actionRev);
  eq(ids(result.events), ids(source.events));
  eq(result.alignment, alignment);
  checkClip(result, c, id);
  const many = Array.from({ length: 199 }, (_, i) => final(i + 1));
  eq(replay(many, c).actionRev?.length, 64);
  for (const list of [[], [...many, final(200, { type: 'note' })], [...rows, rows[0]], [final(1), row('!', { type: 'note' }, 'events')], [row('x')]])
    eq(replay(list, c, proof).actionRev, null);
  for (const patch of [{ complete: false }, { videoId: '0123456789b' }, { durationSec: 0 }, { recordingId: 'r2' },
    { instanceId: 'other' }, { sourceRevision: 'a'.repeat(64) }, { revision: sourceRevision }]) eq(replay(rows, { ...c, ...patch }, proof).alignment, null);
  const mark = alignment.events[0];
  for (const marks of [[], [mark, mark], [{ ...mark, id: 'finish-log-000002' }], [{ ...mark, confirmedMediaRange: [99, 101] }],
    [{ ...mark, confirmedMediaRange: [41, 42] }], events.map(e => ({ ...mark, id: e.id, isGameStart: true }))])
    eq(replay(rows, c, { ...proof, alignment: { ...alignment, events: marks } }).alignment, null);
  rows[0].raw.streamRelativeTimestampMs = 1;
  eq(replay(rows, c).actionRev, result.actionRev);
  eq(replay(rows, { ...c, sourceRevision: 'a'.repeat(64) }, proof).alignment, null);
  rows[0].raw.value = 3;
  notEqual(replay(rows, c).actionRev, result.actionRev);
  eq(replay(rows, c, proof).alignment, null);
});
function checkClip(result, c, id) {
  const game = { replayVideo: { provider: 'youtube', status: 'ready', videoId }, replayAlignment: result.alignment };
  const actions = createOverlayReplayActions({ ...result, sourceKind: c.sourceKind, activeVideoId: videoId, game });
  eq(resolveReplayActionRequest({ id, mode: 'clip', actionRev: result.actionRev, replayRev: c.revision }, actions),
    { status: 'ready', id, mode: 'clip', startMs: 32000, endMs: 50000 });
}
test('T8: live session ordering, reset and raw manual side match overlay', async () => {
  const manual = { type: 'score_update', previousHomeScore: 1, previousAwayScore: 1, createdAt: 5 };
  const rows = [row('old', { createdAt: 1, clientCreatedAt: 20 }), ...['reset', 'lineup', 'clock_sync'].map((type, i) => row(type, { type, createdAt: i + 2 })),
    row('app-live-x', { ...manual, homeScore: 1, awayScore: 3 }), row('x', { ...manual, homeScore: 3, awayScore: 1 }), row('rev', { ...shot, createdAt: 6 })];
  const session = buildReplaySessionState(overlay.filterOverlayReplayStreams({ replayEvents: display(rows) }));
  const state = overlay.createOverlayState({ game });
  overlay.reconcileOverlayLiveEvents(state, session.replayEvents, tools);
  const c = { ...current, sourceKind: 'live' }, result = replay(rows, c);
  eq(result.actionRev, await fingerprintReplayActions(state.events.reverse()));
  eq(ids(result.events), ['x', 'app-live-x', 'rev']);
  const mark = { id: 'x', confirmedMediaRange: [40, 43] }, eventListRevision = result.actionRev;
  const revision = require('node:crypto').hash('sha256', JSON.stringify([1, videoId, durationSec, eventListRevision, [mark]]));
  const alignment = { sourceKind: 'live', revision, eventListRevision, recording: { videoId, durationSec, revision },
      events: [{ ...mark, confirmedRevision: revision, confirmedVideoId: videoId, receipt: 'detail' }] };
  const verified = replay(rows, { ...c, revision }, { ...c, alignment });
  checkClip(verified, { ...c, revision }, mark.id);
  eq(verified.alignment.events[0].receipt, undefined);
  for (const [a, b] of [[1, 1], [3, 3]]) {
    const control = row('neutral', { ...manual, homeScore: a, awayScore: b });
    eq(replay([control], c).events[0].manualScoreSide, null);
  }
  eq(result.events.slice(0, 2).map(e => [e.homeScore, e.awayScore, e.manualScoreSide]), [[1, 3, 'home'], [1, 3, 'away']]);
});
