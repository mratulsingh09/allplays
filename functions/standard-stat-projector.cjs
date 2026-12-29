'use strict';
const { createHash } = require('node:crypto');
const { classifyStandardStat } = require('./standard-stat-visibility.cjs');
const { getTeamScorePair } = require('./score-orientation-core.cjs');

const finite = Number.isFinite;
const record = v => v && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const id = s => typeof s === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(s) &&
  !['prototype', 'constructor', '__proto__'].includes(s) && !/^__.*__$/.test(s);
const scope = ['teamId', 'gameId', 'instanceId', 'resetEpoch'];
const same = (a, b, keys) => keys.every(k => a[k] === b?.[k]);
const scoped = c => c?.complete === true && [c.teamId, c.gameId, c.instanceId].every(id) && typeof c.resetEpoch === 'string';
const stamp = t => Number.isSafeInteger(t?.seconds) && Number.isInteger(t.nanoseconds) && t.nanoseconds >= 0 && t.nanoseconds < 1e9;
const times = ['createTime', 'updateTime'];
const versioned = v => typeof v?.path === 'string' && times.every(k => stamp(v[k])) &&
  (v.updateTime.seconds > v.createTime.seconds ||
    (v.updateTime.seconds === v.createTime.seconds && v.updateTime.nanoseconds >= v.createTime.nanoseconds));
const sameVersion = (a, b) => a.path === b?.path && times.every(k => same(a[k], b[k], ['seconds', 'nanoseconds']));
const millis = v => stamp(v) ? v.seconds * 1000 + Math.floor(v.nanoseconds / 1e6) : finite(v) ? v : undefined;

// c comes only from server reads. complete includes membership/Finish coverage, policy,
// bindings and companion reads. Only row.data is publishable; revalidate before replacing.
function project(raw, c, kinds, build) {
  const incomplete = { status: 'incomplete' }, evidence = [];
  if (!scoped(c) || !kinds.includes(c.kind) || !id(c.rowId)) return incomplete;
  if (['obsolete', 'deleted', 'void'].includes(c.membership)) return { status: 'omit' };
  const { kind, rowId, policy, version, resetEpoch } = c;
  const root = 'teams/' + c.teamId + '/games/' + c.gameId;
  const path = kind === 'game' ? root : root + '/' + kind + '/' + rowId;
  if (c.membership !== 'current' || !record(raw) || version?.path !== path || !versioned(version) ||
    !(c.bindings instanceof Map) || !versioned(policy?.gameVersion) ||
    !['configured', 'unconfigured', 'unavailable'].includes(policy.status) ||
    (policy.status === 'configured' && (!(policy.index instanceof Map) || !versioned(policy.configVersion) ||
      !policy.configVersion.path.startsWith('teams/' + c.teamId + '/statTrackerConfigs/'))) ||
    !same(c, policy, ['teamId', 'gameId']) || policy.gameVersion?.path !== root ||
    (kind === 'game' && (rowId !== c.gameId || !sameVersion(version, policy.gameVersion))) ||
    (kind === 'trackerStaff' && rowId !== 'opponents')) return incomplete;
  const tagged = Object.hasOwn(raw, 'liveStatsVersion') || Object.hasOwn(raw, 'liveStatsEpoch');
  if (tagged ? raw.liveStatsVersion !== 1 || raw.liveStatsEpoch !== resetEpoch :
    resetEpoch && ['aggregatedStats', 'trackerStaff'].includes(kind)) return incomplete;

  function metric(playerId, side, key, zero = false) {
    const bindings = c.bindings.get(playerId);
    const b = bindings instanceof Map && bindings.get(key);
    if (!b || !id(playerId) || !sameVersion(version, b.version)) return;
    const identity = { ...c, playerId, side, metricId: b.metricId };
    const fields = [...scope, 'rowId', 'kind', 'playerId', 'side', 'metricId'];
    if (!same(identity, b.identity, fields)) return;
    const result = classifyStandardStat(policy, b, key);
    if (result.evidence) evidence.push(result.evidence);
    const proof = b.zeroProof;
    if (zero && !(proof?.originalValue === 0 && same(identity, proof.identity, fields) && sameVersion(version, proof.version))) return;
    if (result.decision === 'public') return result.key;
  }
  const data = build(raw, c, metric, tagged);
  if (data === undefined) return incomplete;
  return data ? { status: 'row', id: rowId, data, evidence } : { status: 'omit', evidence };
}

const controls = ['score_update', 'clock_start', 'clock_pause', 'clock_sync', 'period_change', 'reset', 'lineup', 'substitution', 'sub'];
const clock = /^(\d+):([0-5]\d)$/;
const pair = (r, a, b) => finite(r[a]) && finite(r[b]);
function eventData(r, c, metric) {
  const { type, playerId, isOpponent, value, teamSide, gameClockMs, streamRelativeTimestampMs } = r;
  if (r.voided === true || r.void === true || r.status === 'void') return null;
  const live = c.kind === 'liveEvents', label = live ? 'description' : 'text';
  const out = { type };
  let scoring = false;
  if (type === 'stat' || type === 'goal') {
    if (!id(playerId) || typeof isOpponent !== 'boolean' || !finite(value) || typeof r.statKey !== 'string' ||
      (teamSide !== undefined && teamSide !== (isOpponent ? 'away' : 'home'))) return null;
    const statKey = metric(playerId, isOpponent ? 'opponent' : 'team', r.statKey, value === 0);
    if (!statKey) return null;
    Object.assign(out, { playerId, isOpponent, statKey, value });
    const prose = r[label] ?? (live ? r.text : r.description);
    const verb = r.correctionKind ?? (typeof prose === 'string' && /^(undo|remove)\b/i.exec(prose)?.[1]);
    const prefix = value < 0 && typeof verb === 'string' && /^(undo|remove)$/i.test(verb) ? verb.toUpperCase() + ' ' : '';
    out[label] = prefix + value + ' ' + statKey;
    scoring = value > 0 && (type === 'goal' || (c.scoringKeys || ['pts', 'points', 'goals']).includes(statKey));
  } else if (type === 'football_score') {
    const field = live ? 'points' : 'value';
    if (!['home', 'away'].includes(teamSide) || !finite(r[field]) || !r[field]) return null;
    Object.assign(out, { teamSide, isOpponent: teamSide === 'away', [field]: r[field], [label]: 'football score' });
    scoring = r[field] > 0;
  } else if (controls.includes(type)) {
    out[label] = type.replaceAll('_', ' ');
    if (typeof r.liveClockRunning === 'boolean') out.liveClockRunning = r.liveClockRunning;
    if (type === 'score_update' && typeof isOpponent === 'boolean') out.isOpponent = isOpponent;
    if (type === 'score_update' && pair(r, 'previousHomeScore', 'previousAwayScore')) {
      out.previousHomeScore = r.previousHomeScore;
      out.previousAwayScore = r.previousAwayScore;
    }
    for (const k of ['onCourt', 'bench']) if (Array.isArray(r[k])) out[k] = r[k].filter(p => id(p) && c.roster?.has(p));
  } else return null;
  if (pair(r, 'homeScore', 'awayScore')) {
    out.homeScore = r.homeScore;
    out.awayScore = r.awayScore;
    out.scoreOrientation = ['venue', 'team-opponent'].includes(r.scoreOrientation) ? r.scoreOrientation :
      c.rowId.startsWith('app-live-') || c.producer === 'badge-score-controller' ? 'venue' : 'team-opponent';
  }
  const period = Number.isSafeInteger(r.period) ? String(r.period) : r.period;
  if (typeof period === 'string' && period && (/^(?:(?:[QHPTB]|ET|Set )?\d+|OT\d*|PK|SO)$/i.test(period) || c.periods?.includes(period))) {
    const canonicalPeriod = period.trim();
    if (canonicalPeriod) out.period = canonicalPeriod;
  }
  if (typeof r.gameTime === 'string' && clock.test(r.gameTime) && finite(Number(r.gameTime.split(':')[0]) * 60000)) out.gameTime = r.gameTime;
  if (finite(gameClockMs) && gameClockMs >= 0) out.gameClockMs = gameClockMs;
  for (const k of live ? ['createdAt', 'clientCreatedAt'] : ['timestamp']) {
    const t = millis(r[k]);
    if (t >= 0 && t <= 8640000000000000) out[k] = t;
  }
  if (live && out.createdAt === undefined && millis(r.timestamp) >= 0 && millis(r.timestamp) <= 8640000000000000)
    out.timestamp = millis(r.timestamp);
  if (scoring && r.videoTimestampCaptureActive === true && finite(streamRelativeTimestampMs) && streamRelativeTimestampMs >= 0)
    Object.assign(out, { videoTimestampCaptureActive: true, streamRelativeTimestampMs });
  return out;
}
const projectStandardEvent = (r, c) => project(r, c, ['events', 'liveEvents'], eventData);

function approvedTotals(r, player, side, metric) {
  const values = new Map();
  let timeKey;
  for (const [key, value] of [...Object.entries(r), ...Object.entries(record(r.stats) ? r.stats : {})]) {
    if (!finite(value) || ['liveStatsVersion', 'createdAt', 'updatedAt', 'number', 'playerNumber'].includes(key)) continue;
    const canonical = metric(player, side, key);
    if (key === 'timeMs' && finite(r.timeMs)) timeKey = canonical;
    if (canonical) values.set(canonical, values.has(canonical) && values.get(canonical) !== value ? null : value);
  }
  return { stats: Object.fromEntries([...values].filter(([, v]) => finite(v))), timeKey };
}
function projectStandardTotals(raw, context) {
  return project(raw, context, ['aggregatedStats'], (r, c, metric, tagged) => {
    const { stats, timeKey } = approvedTotals(r, c.rowId, 'team', metric), data = { stats };
    if (timeKey && finite(stats[timeKey])) {
      data.timeMs = stats[timeKey];
      delete stats[timeKey];
    }
    const flags = [r.participated, typeof r.didNotPlay === 'boolean' ? !r.didNotPlay : undefined,
      ['appeared', 'did-not-appear'].includes(r.participationStatus) ? r.participationStatus === 'appeared' : undefined]
      .filter(v => typeof v === 'boolean');
    if (new Set(flags).size === 1) {
      data.participated = flags[0];
      data.participationStatus = flags[0] ? 'appeared' : 'did-not-appear';
      if (!flags[0] || r.didNotPlay === false) data.didNotPlay = !flags[0];
    }
    if (tagged) Object.assign(data, { liveStatsVersion: 1, liveStatsEpoch: c.resetEpoch });
    return data;
  });
}
function projectStandardOpponents(raw, context) {
  return project(raw, context, ['game', 'trackerStaff'], (r, c, metric) => {
    if (!record(r.opponentStats)) return;
    const entries = Object.entries(r.opponentStats).filter(([k, v]) => id(k) && record(v));
    return Object.fromEntries(entries.map(([k, v]) => [k, approvedTotals(v, k, 'opponent', metric).stats])
      .filter(([, v]) => Object.keys(v).length));
  });
}

// Mirror the overlay's two stable sorts and latest marker on a fresh replay state.
function normalize(e, live, game) {
  e.period = e.period?.trim() ?? '';
  e.description ??= e.text;
  const server = e.createdAt || e.timestamp;
  e.createdAtMs = e.clientCreatedAt || server || 0;
  e.serverCreatedAtMs = server || 0;
  const match = !live && clock.exec(e.gameTime);
  if (match) e.gameClockMs ??= (Number(match[1]) * 60 + Number(match[2])) * 1000;
  if (e.type === 'score_update') {
    const h = e.homeScore !== e.previousHomeScore, a = e.awayScore !== e.previousAwayScore;
    e.manualScoreSide = pair(e, 'homeScore', 'awayScore') && pair(e, 'previousHomeScore', 'previousAwayScore') ?
      h === a ? null : h ? 'home' : 'away' : typeof e.isOpponent === 'boolean' ? e.isOpponent ? 'away' : 'home' : null;
  }
  if (live && game.isHome === false && e.scoreOrientation) {
    const venue = getTeamScorePair({ ...game, homeScore: 0, awayScore: 1 }).teamScore === 1;
    if (venue !== (e.scoreOrientation === 'venue')) {
      [e.homeScore, e.awayScore] = [e.awayScore, e.homeScore];
      e.scoreOrientation = venue ? 'venue' : 'team-opponent';
    }
  }
  return e;
}
function liveActions(rows, game) {
  const marker = list => list.reduce((n, e) => e.type === 'reset' ? Math.max(n, e.serverCreatedAtMs) : n, 0);
  const boundary = millis(game.liveResetAt) || marker(rows);
  const session = rows.filter(e => !boundary || e.serverCreatedAtMs >= boundary);
  const reset = marker(session);
  return session.filter(e => e.serverCreatedAtMs >= reset && !['reset', 'lineup', 'clock_sync'].includes(e.type))
    .sort((a, b) => (a.gameClockMs || 0) - (b.gameClockMs || 0))
    .sort((a, b) => b.createdAtMs - a.createdAtMs).reverse();
}
const digest = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const revisionId = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
function verified(c, proof, events, eventListRevision) {
  const { sourceKind, videoId, durationSec, revision } = c, a = proof?.alignment;
  if (!a || !scoped(proof) || !same(c, proof, [...scope, 'recordingId', 'sourceRevision', 'sourceKind']) || !revisionId(c.sourceRevision) ||
    !id(c.recordingId) || !revisionId(revision) || typeof videoId !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(videoId) || !finite(durationSec) || durationSec <= 0 ||
    !same(c, a, ['sourceKind', 'revision']) || !same(c, a.recording, ['videoId', 'durationSec', 'revision']) ||
    a.eventListRevision !== eventListRevision || !Array.isArray(a.events) || !a.events.length) return null;
  const clean = [], ids = new Set(events.map(e => e.id));
  let starts = 0;
  for (const mark of a.events) {
    if (!ids.delete(mark?.id) || mark.confirmedRevision !== revision || mark.confirmedVideoId !== videoId ||
      !Array.isArray(mark.confirmedMediaRange) || mark.confirmedMediaRange.length !== 2) return null;
    const [lo, hi] = mark.confirmedMediaRange, { isGameStart = false } = mark;
    if (!finite(lo) || !finite(hi) || lo < 0 || hi < lo || hi > durationSec || hi - lo > 5 ||
      typeof isGameStart !== 'boolean' || (isGameStart && ++starts > 1)) return null;
    clean.push({ id: mark.id, confirmedMediaRange: [lo, hi], ...(isGameStart ? { isGameStart } : {}) });
  }
  if (digest([1, videoId, durationSec, eventListRevision, clean]) !== revision) return null;
  return {
    sourceKind, eventListRevision, revision, recording: { videoId, durationSec, revision },
    events: clean.map(m => ({ ...m, confirmedRevision: revision, confirmedVideoId: videoId }))
  };
}

// One authoritative raw list in reader order, before approval. Never infer coverage from length.
function projectStandardReplay(rows, c, proof) {
  const unavailable = { actionRev: null, alignment: null }, ids = new Set(), approved = [];
  if (!scoped(c) || !Array.isArray(rows) || !['live', 'finalized'].includes(c.sourceKind)) return unavailable;
  const live = c.sourceKind === 'live';
  if (live ? !record(c.game) : rows.length >= 200) return unavailable;
  for (const row of rows) {
    const ctx = row?.context;
    if (!same(c, ctx, scope) || ctx.kind !== (live ? 'liveEvents' : 'events') || ids.has(ctx.rowId)) return unavailable;
    ids.add(ctx.rowId);
    const result = projectStandardEvent(row.raw, ctx);
    if (result.status === 'incomplete') return unavailable;
    if (result.data) approved.push(normalize({ id: result.id, ...result.data }, live, c.game));
  }
  const events = live ? liveActions(approved, c.game) : approved.reverse();
  if (!events.length) return unavailable;
  const actionRev = digest(events.map(e => [e.id, e.type, e.period, e.gameClockMs, e.createdAtMs, e.serverCreatedAtMs,
    e.statKey, e.value, e.isOpponent, e.teamId, e.playerId, e.playerName, ...(e.type === 'football_score' ? [e.points, e.teamSide] : []),
    e.description, e.homeScore, e.awayScore]));
  return { events, actionRev, alignment: verified(c, proof, events, actionRev) };
}

module.exports = { projectStandardEvent, projectStandardTotals, projectStandardOpponents, projectStandardReplay };
