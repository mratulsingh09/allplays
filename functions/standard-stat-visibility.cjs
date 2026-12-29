'use strict';
const { getPublicOpponentStatKeys } = require('./public-team-api-core.cjs');

const record = v => v != null && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const segment = v => typeof v === 'string' && v !== '' && v === v.trim() && !v.includes('/') &&
  v !== '.' && v !== '..' && !/^__.*__$/.test(v) && Buffer.byteLength(v) <= 1500;

function timestamp(t) {
  if (Number.isSafeInteger(t?.seconds) && Number.isInteger(t.nanoseconds) &&
      t.nanoseconds >= 0 && t.nanoseconds < 1e9) return { seconds: t.seconds, nanoseconds: t.nanoseconds };
}

async function readExact(readDocument, path) {
  const snap = await readDocument(path);
  if (snap?.ref?.path !== path || snap.exists !== true || typeof snap.data !== 'function') return;
  const createTime = timestamp(snap.createTime), updateTime = timestamp(snap.updateTime);
  if (!createTime || !updateTime || updateTime.seconds < createTime.seconds ||
      (updateTime.seconds === createTime.seconds && updateTime.nanoseconds < createTime.nanoseconds)) return;
  const data = snap.data();
  if (record(data)) return { data, version: { path, createTime, updateTime } };
}

function standardGame(g, teamId) {
  return [undefined, null, '', 'legacy', 'legacy-v1', 'classic', 'standard'].includes(g.trackingEngine)
    && (g.type === 'game' || (g.type === undefined && typeof g.opponent === 'string' && g.opponent.trim()))
    && !g.isPractice && g.isDbGame !== false && !g.isCalendarEvent
    && !['calendar', 'practice-session'].includes(g.sourceType)
    && !g.isSharedGame && !g.isPublicProjection && !g.isVirtual && !g.isMirror && !g.isSeriesMaster
    && !g.sharedGameId && !g.sharedGamePath && !g._sharedGamePath
    && (g.sharedScheduleSourceTeamId == null || g.sharedScheduleSourceTeamId === teamId);
}

// Versions identify individual observations, not a transaction or permission to publish.
async function resolveStandardStatPolicy({ teamId, gameId, readDocument } = {}) {
  const result = { teamId, gameId, status: 'unavailable' };
  // Match the synthetic route prefixes rejected by isTeamScheduleGameId.
  if (!segment(teamId) || !segment(gameId) || /^(shared_|sharedh_|shared::)/.test(gameId) || typeof readDocument !== 'function') return result;
  const root = `teams/${teamId}`;
  const game = await readExact(readDocument, `${root}/games/${gameId}`);
  if (!game) return result;
  result.gameVersion = game.version;
  if (!standardGame(game.data, teamId)) return result;
  const id = game.data.statTrackerConfigId;
  if (!Object.hasOwn(game.data, 'statTrackerConfigId') || id === null) {
    return { ...result, status: 'unconfigured' };
  }
  if (!segment(id)) return result;
  const config = await readExact(readDocument, `${root}/statTrackerConfigs/${id}`);
  if (!config) return result;
  result.configVersion = config.version;
  const index = compile(config.data);
  return index ? { ...result, status: 'configured', index } : result;
}

const reserved = new Set([...Object.getOwnPropertyNames(Object.prototype).map(k => k.toLowerCase()),
  'prototype', 'id', 'name', 'number', 'photourl', 'playerid', 'playername', 'playernumber', 'stats',
  'score', 'homescore', 'awayscore', 'period', 'clock', 'gameclockms', 'participated', 'didnotplay',
  'participationstatus', 'participationsource', 'livestatsversion', 'livestatsepoch', 'createdat', 'updatedat',
  'opponentplayername', 'opponentplayernumber', 'opponentplayerphoto', 'createdby', 'timestamp', 'gametime',
  'teamid', 'gameid', 'scoreorientation', 'streamrelativetimestampms', 'videotimestampcaptureactive',
  'type', 'description', 'text', 'value', 'statkey', 'isopponent', 'undodata',
  'eventid', 'clientcreatedat', 'note', 'notetype', 'oncourt', 'bench', 'opponentstats',
  'videotimestampunavailablereason']);
const slug = k => typeof k === 'string' ? k.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '') : '';
const usable = k => !!slug(k) && !reserved.has(slug(k));
const families = new Map();
for (const group of ['points point pts pt', 'goals goal', 'r run runs', 'foul fouls fls',
  'time timems min mins minute minutes playingtime']) {
  const keys = group.split(' ');
  for (const k of keys) families.set(k, keys[0]);
}
const family = k => families.get(k) || (families.get(k.replaceAll('_', '')) === 'time' ? 'time' : k);

function compile(config) {
  const columns = Object.hasOwn(config, 'columns') ? config.columns : [];
  const statDefinitions = Object.hasOwn(config, 'statDefinitions') ? config.statDefinitions : [];
  if (!Array.isArray(columns) || !Array.isArray(statDefinitions) || columns.some(k => !slug(k))) return;
  const byAlias = new Map(), entries = [];
  for (const d of statDefinitions) {
    if (!record(d)) return;
    const names = ['id', 'acronym', 'label'].filter(k => Object.hasOwn(d, k)).map(k => d[k]);
    const aliases = names.map(slug).filter(Boolean);
    if (!aliases.length) return;
    const key = aliases[0];
    const valid = names.every(usable) && (!Object.hasOwn(d, 'scope') || d.scope === 'player')
      && (!Object.hasOwn(d, 'visibility') || d.visibility === 'public')
      && (!Object.hasOwn(d, 'type') || d.type === 'base')
      && (!Object.hasOwn(d, 'formula') || d.formula === null || d.formula === '');
    // Site normalization also materializes columns as base definitions.
    const generated = valid && d.type === 'base' && d.scope === 'player' && d.visibility === 'public'
      && d.formula === null && d.group === 'General' && d.format === 'number' && d.precision === 0
      && d.rankingOrder === 'desc' && d.topStat === false
      && d.label === d.acronym && d.id === slug(d.label) && columns.includes(d.label);
    const entry = { key, aliases, valid, generated, private: d.visibility === 'private' };
    entries.push(entry);
    for (const alias of aliases.map(family)) {
      if (!byAlias.has(alias)) byAlias.set(alias, []);
      byAlias.get(alias).push(entry);
    }
  }

  // Resolve connected aliases together so a collision also blocks indirect spellings.
  const index = new Map();
  for (const entry of entries) {
    if (index.has(family(entry.key))) continue;
    const group = new Set([entry]), aliases = new Set();
    for (const member of group) {
      for (const name of member.aliases) {
        if (aliases.has(name)) continue;
        aliases.add(name);
        for (const match of byAlias.get(family(name))) group.add(match);
      }
    }
    const explicit = [...group].filter(d => !d.generated);
    const candidates = explicit.length ? explicit : [...group];
    const decision = candidates.some(d => d.private) ? 'private' :
      candidates.length === 1 && candidates[0].valid ? 'public' : 'unknown';
    const match = { key: candidates[0].key, decision, aliases: [...aliases] };
    for (const name of aliases) index.set(family(name), match);
  }
  for (const key of columns.map(slug)) {
    const alias = family(key);
    if (!usable(key) || byAlias.has(alias)) continue;
    const existing = index.get(alias);
    if (!existing) index.set(alias, { key, decision: 'public', aliases: [key] });
    else if (existing.key !== key) existing.decision = 'unknown';
  }
  return index;
}

const playerScope = ['teamId', 'gameId', 'instanceId', 'resetEpoch', 'side', 'playerId'];
const sourceScope = [...playerScope, 'kind', 'rowId', 'metricId'];
const bound = (identity, fields) => record(identity) && fields.every(k =>
  segment(identity[k]) || (k === 'resetEpoch' && identity[k] === ''));
const matches = (a, b, fields) => fields.every(k => a[k] === b?.[k]);

// Server-only inputs: identity comes from stable source/metric bindings, never a
// display name or value. History contains prior evidence for that exact source.
function classifyStandardStat(policy, source, key) {
  const { identity, status, history = [], privatePlayerStats: companion } = source || {};
  const available = policy?.status === 'configured' || policy?.status === 'unconfigured';
  if (!bound(identity, sourceScope) || !matches(identity, policy, ['teamId', 'gameId'])) {
    return { decision: available ? 'unknown' : 'unavailable' };
  }
  const prior = Array.isArray(history) ? history.filter(h => matches(identity, h?.identity, sourceScope)) : [];
  const names = new Set(prior.flatMap(h => Array.isArray(h.aliases) ? h.aliases.map(slug).filter(Boolean) : []));
  const raw = slug(key), wasKnown = names.has(raw);
  if (raw) names.add(raw);
  const current = new Set();
  for (const name of names) {
    const match = policy.index?.get(family(name));
    if (match) {
      current.add(match);
      for (const alias of match.aliases) names.add(alias);
    }
  }
  const [metric] = current;
  const aliases = [...names].sort();
  const member = name => aliases.some(a => family(a) === family(slug(name)));
  const samePlayer = matches(identity, companion?.identity, playerScope);
  const completeCompanion = companion == null || (bound(companion.identity, playerScope) &&
    (!samePlayer || record(companion.stats)));
  const restricted = prior.some(h => h.decision === 'private') || [...current].some(m => m.decision === 'private')
    || (samePlayer && Object.keys(companion.stats || {}).some(member));
  let decision = restricted ? 'private' : 'unknown';
  let canonical;
  if (available && completeCompanion && !restricted && usable(key) && Array.isArray(history) && prior.length === history.length) {
    const attested = status === 'historical-complete' && prior.length > 0 && prior.every(h =>
      h.decision === 'public' && Array.isArray(h.aliases) && h.aliases.length && h.aliases.every(usable));
    if (policy.status === 'unconfigured') {
      if (attested && getPublicOpponentStatKeys().includes(raw) &&
          prior.every(h => h.aliases.some(a => family(slug(a)) === family(raw)))) canonical = raw;
    } else if (current.size === 1 && metric.decision === 'public') {
      const resolves = k => policy.index.get(family(slug(k))) === metric;
      if ((status === 'fresh' && !prior.length && resolves(key)) ||
          (attested && (wasKnown || resolves(key)) && prior.every(h => h.aliases.some(resolves)))) canonical = metric.key;
    }
  }
  if (canonical) decision = 'public';
  const evidence = { identity: Object.fromEntries(sourceScope.map(k => [k, identity[k]])), aliases, decision };
  return { decision: available ? decision : 'unavailable', evidence, ...(canonical ? { key: canonical } : {}) };
}

module.exports = { resolveStandardStatPolicy, classifyStandardStat };
