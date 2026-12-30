'use strict';

const text = (value) => String(value || '').trim();
const lower = (value) => text(value).toLowerCase();
const slug = (value) => lower(value).replace(/[^a-z0-9_]+/g, '');
const groups = ['pts points pt', 'reb rebs rebounds', 'ast assists assist', 'goal goals', 'foul fouls']
  .map((group) => group.split(' '));
const map = (value) => value != null && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const entries = (row) => Object.entries(map(row?.stats) ? row.stats : {});
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const scalar = (value) => value === null || Number.isFinite(value) ||
  typeof value === 'string' || typeof value === 'boolean';
// Normalize only for the exclusion check; selected leaves retain their exact spelling.
const reservedId = (key) => slug(key).replaceAll('_', '');
const metadata = new Set([
  ...Object.getOwnPropertyNames(Object.prototype).map(reservedId),
  ...('proto prototype id name firstname lastname fullname number notes photourl ' +
    'playerid playername playernumber jersey jerseynumber teamid gameid didnotplay participated participationstatus participationsource ' +
    'time timems min mins minute minutes playingtime playingtimems minutesplayed secondsplayed ' +
    'updatedat createdat livestatsversion livestatsepoch liveresetat livereseteventid diamondcoverage ' +
    // Tracker event metadata is not a count even when configured and stored as a number.
    'stats score homescore awayscore period createdby timestamp gametime scoreorientation ' +
    'streamrelativetimestampms videotimestampcaptureactive videotimestampunavailablereason ' +
    'type description text value statkey isopponent undodata eventid clientcreatedat note notetype oncourt bench').split(' ')
]);
function safeKey(key) {
  const id = reservedId(key);
  return key === key.trim() && !!id && !/[./]/.test(key) && !/^__.*__$/s.test(key) &&
    !/^(opponent|metadata|(live|game|shot|saved)?clock)/.test(id) && !/revisions?$/.test(id) && !metadata.has(id);
}

function normalize(doc) {
  const data = doc.data();
  if (!map(data)) throw new Error('Invalid stat catalog');
  const raw = { id: doc.id, ...data };
  const columns = Array.isArray(raw.columns) ? raw.columns.map((column) => text(column) || 'Stat') : [];
  const definitions = new Map();
  const duplicates = new Set();
  function add(id, definition, seen) {
    if (!id) return;
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
    definitions.set(id, definition);
  }
  const base = new Set();
  for (const column of columns) add(slug(column), {}, base);
  const supplied = new Set();
  for (const definition of Array.isArray(raw.statDefinitions) ? raw.statDefinitions : []) {
    const { id, acronym, label, scope, visibility, formula, type } = definition;
    const normalizedLabel = text(label || acronym) || 'Stat';
    const normalizedAcronym = text(acronym) || normalizedLabel;
    // Match the coercions in the report normalizer even for display-only fields.
    // A malformed definition must fail the entire catalog before target selection.
    text(definition.group);
    lower(definition.format);
    Number.parseInt(definition.precision, 10);
    lower(definition.rankingOrder);
    if (typeof definition.topStat !== 'boolean') lower(definition.topStat);
    add(slug(id || normalizedAcronym), {
      team: lower(scope) === 'team', private: lower(visibility) === 'private',
      derived: !!text(formula) || lower(type) === 'derived'
    }, supplied);
  }
  return { id: text(raw.id), sport: lower(raw.baseType), columns, definitions, duplicates };
}

// Match buildConfiguredStatFields over the complete legacy and React key sets.
function variations(column) {
  const key = column.toLowerCase();
  const keys = [key, key.endsWith('s') ? key.slice(0, -1) : key + 's'];
  if (['pts', 'points', 'goals'].includes(key)) keys.push('pts', 'points', 'pt', 'goals', 'goal');
  if (['rebs', 'reb'].includes(key)) keys.push('rebs', 'reb', 'rebounds');
  if (['ast', 'assists'].includes(key)) keys.push('ast', 'assists', 'assist');
  return keys;
}

// Index every spelling, including columns that cannot produce a public target.
// A key can belong to overlapping groups, but each stored leaf counts only once per alias.
function collisionIndex(columns) {
  const index = new Map();
  for (const keys of [...groups, ...columns.map(variations)]) {
    const ids = keys.map(slug);
    for (const id of ids) {
      if (!index.has(id)) index.set(id, new Set());
      for (const alias of ids) index.get(id).add(alias);
    }
  }
  return index;
}

function publicTargets(config, docs) {
  if (!config) return new Map(groups.flat().map((id) => [id, id]));
  const raw = new Set();
  const projected = new Set();
  let implicitFouls = false;
  for (const doc of docs) {
    for (const [key, value] of entries(doc.data())) {
      raw.add(key.toLowerCase());
      if (!scalar(value)) continue;
      projected.add(key.toLowerCase());
      // Unlike configured aliases, the extra report column checks literal .fouls.
      if (key === 'fouls') implicitFouls = true;
    }
  }
  // A disagreeing or ineligible column can still share another column's report cell.
  const rawCounts = new Map();
  const projectedCounts = new Map();
  function recordWinner(aliases, fields, counts) {
    const winner = aliases.find((key) => fields.has(key)) ?? aliases[0];
    const id = slug(winner);
    counts.set(id, (counts.get(id) || 0) + 1);
    return winner;
  }
  const columns = config.columns.map((column) => {
    const aliases = variations(column);
    return { column, winner: recordWinner(aliases, raw, rawCounts),
      projectedWinner: recordWinner(aliases, projected, projectedCounts) };
  });

  // Use slugs for policy and collisions, not to substitute an unselected public key.
  const choices = new Map();
  const allowed = (id) => {
    const def = config.definitions.get(id);
    return !config.duplicates.has(id) && !def?.team && !def?.private && !def?.derived;
  };
  for (const { column, winner, projectedWinner } of columns) {
    const id = slug(winner);
    if (winner !== projectedWinner || rawCounts.get(id) !== 1 || projectedCounts.get(id) !== 1) continue;
    if (safeKey(winner) && safeKey(column) && allowed(slug(column)) && allowed(id)) {
      choices.set(id, winner);
    }
  }
  if (implicitFouls && !rawCounts.has('fouls') && !projectedCounts.has('fouls') && allowed('fouls')) {
    choices.set('fouls', 'fouls');
  }
  return choices;
}

function currentEpoch(game) {
  const id = typeof game.liveResetEventId === 'string' && game.liveResetEventId.trim();
  if (id) return 'id:' + id;
  const value = game.liveResetAt;
  const time = typeof value?.toMillis === 'function' ? value.toMillis()
    : typeof value?.toDate === 'function' ? value.toDate().getTime()
      : value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(time) && time > 0 ? 'time:' + time : '';
}

const dnp = (row) => row?.didNotPlay === true || row?.participated === false ||
  row?.participationStatus === 'did-not-appear';

function selectStatTargets(game, team, [catalog, publicRows, privateRows, teamDoc], validId) {
  const configs = catalog.map(normalize);
  const id = text(game.statTrackerConfigId);
  const sport = lower(game.sport || team.sport);
  const config = (id && configs.find((item) => item.id === id)) ||
    (sport && configs.find((item) => item.sport === sport && item.columns.length)) ||
    (configs.length === 1 && configs[0].columns.length ? configs[0] : null);
  const aliases = collisionIndex(config?.columns ?? []);
  const publicKeys = publicTargets(config, publicRows);
  const epoch = currentEpoch(game);
  const current = (row) => row && (row.liveStatsVersion === 1 && row.liveStatsEpoch === epoch ||
    !epoch && !Object.hasOwn(row, 'liveStatsVersion') && !Object.hasOwn(row, 'liveStatsEpoch'));
  const players = new Map();
  const teamTargets = new Map();
  const privateById = new Map(privateRows.map((doc) => [doc.id, doc]));
  const publicById = new Map(publicRows.map((doc) => [doc.id, doc]));

  function select(sources, targets) {
    const leaves = sources.flatMap(([kind, doc, row]) => {
      const eligible = current(row);
      return entries(row).map(([key, value]) => ({ kind, doc, key, value, eligible, id: slug(key) }));
    });
    const frequencies = new Map();
    for (const { id } of leaves) {
      for (const alias of aliases.get(id) ?? [id]) {
        frequencies.set(alias, (frequencies.get(alias) || 0) + 1);
      }
    }
    for (const { kind, doc, key, value, eligible, id } of leaves) {
      const def = config?.definitions.get(id);
      // Configured reports fold case to choose a column, then read stats[winner] literally.
      // Without a config the reports discover the stored keys with their original case.
      const selectedPublic = publicKeys.get(id) === (config ? key : key.toLowerCase());
      if (!safeKey(key) || !count(value) || !eligible || frequencies.get(id) !== 1 ||
          config?.duplicates.has(id) || def?.derived) continue;
      if (kind === 'public' ? selectedPublic : def && (kind === 'team' ? def.team : !def.team && def.private)) {
        targets.set(key, { ref: doc.ref, value });
      }
    }
  }

  for (const playerId of [...new Set([...publicById.keys(), ...privateById.keys()])].sort()) {
    const pub = publicById.get(playerId);
    const priv = privateById.get(playerId);
    const row = pub?.data();
    const restricted = priv?.data();
    if (!validId(playerId) || dnp(row) || dnp(restricted)) continue;
    const stats = new Map();
    select([['public', pub, row], ['private', priv, restricted]], stats);
    if (stats.size) players.set(playerId, { stats, timeMs: current(row) && count(row.timeMs) &&
      game.excludePlayingTime !== true && team.excludePlayingTime !== true ? row.timeMs : null });
  }
  select([['team', teamDoc, teamDoc?.data()]], teamTargets);
  return { players, teamTargets };
}

// Callable maps must contain only their own JSON fields.
function patchKeys(value) {
  if (!map(value)) return [];
  const keys = Object.keys(value);
  return keys.length === Reflect.ownKeys(value).length && keys.every((key) =>
    Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value')) ? keys : [];
}

function parseCountEdits(patch, fields, validId, invalid) {
  const parseStats = (stats) => {
    const keys = patchKeys(stats);
    if (!keys.length || keys.some((key) => !safeKey(key) || !count(stats[key]))) throw invalid();
    return keys.map((key) => [key, stats[key]]);
  };
  const players = new Map();
  if (fields.includes('players')) {
    const rows = patch.players;
    if (!Array.isArray(rows) || Object.getPrototypeOf(rows) !== Array.prototype ||
        !rows.length || Reflect.ownKeys(rows).length !== rows.length + 1) throw invalid();
    for (let i = 0; i < rows.length; i++) {
      const row = Object.getOwnPropertyDescriptor(rows, i)?.value;
      const keys = patchKeys(row);
      if (keys.length !== 2 || !keys.includes('playerId') || !keys.includes('stats') ||
          !validId(row.playerId) || players.has(row.playerId)) throw invalid();
      players.set(row.playerId, parseStats(row.stats));
    }
  }
  return { players, team: fields.includes('teamStats') ? parseStats(patch.teamStats) : [] };
}

function prepareCountUpdates(edits, targets, invalid) {
  if (!edits.players.size && !edits.team.length) return [];
  const { FieldPath, FieldValue } = require('firebase-admin/firestore');
  const groups = new Map();
  function add(leaves, selected, isTeam = false) {
    for (const [key, value] of leaves) {
      const target = selected?.get(key);
      if (!target || target.value === value) throw invalid();
      const { ref } = target;
      if (!groups.has(ref.path)) groups.set(ref.path, { ref, args: [], isTeam });
      groups.get(ref.path).args.push(new FieldPath('stats', key), value);
    }
  }
  for (const [id, leaves] of edits.players) add(leaves, targets.players.get(id)?.stats);
  add(edits.team, targets.teamTargets, true);
  for (const { args, isTeam } of groups.values()) {
    if (isTeam) args.push(new FieldPath('updatedAt'), FieldValue.serverTimestamp());
  }
  return groups.values();
}

module.exports = { selectStatTargets, patchKeys, parseCountEdits, prepareCountUpdates };
