import { isSharedGameSyntheticId } from './shared-games.js';
import { getTeamScorePair } from './season-record.js';

const SOURCE_NOTES_PREFIX = '[SHARED SOURCE NOTES] ';

function mirrorNotes(notes) {
  if (!notes) return null;
  return notes.startsWith(SOURCE_NOTES_PREFIX) ? notes : SOURCE_NOTES_PREFIX + notes;
}

function cloneAssignments(assignments) {
  if (!Array.isArray(assignments)) return [];
  return assignments.map((entry) => ({ ...entry }));
}

function clonePlainValue(value) {
  if (Array.isArray(value)) {
    return value.map((entry) => clonePlainValue(entry));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, clonePlainValue(entry)])
    );
  }
  return value;
}

export function shouldMirrorSharedGame(game = {}, sourceTeamId = '') {
  if ((game?.type || 'game') !== 'game') return false;
  const opponentTeamId = String(game?.opponentTeamId || '').trim();
  if (!opponentTeamId) return false;
  if (sourceTeamId && opponentTeamId === sourceTeamId) return false;
  return true;
}

export function createSharedScheduleId(sourceTeamId, sourceGameId) {
  return `shared_${String(sourceTeamId || '').trim()}_${String(sourceGameId || '').trim()}`;
}

export function buildMirroredGamePayload({
  sourceTeamId,
  sourceTeam = {},
  sourceGameId,
  sourceGame = {},
  sharedScheduleId
}) {
  const sourceStatus = String(sourceGame.status || '').trim().toLowerCase();
  const sourceLiveStatus = String(sourceGame.liveStatus || '').trim().toLowerCase();
  const isCancelled = sourceStatus === 'cancelled'
    || sourceStatus === 'canceled'
    || sourceLiveStatus === 'cancelled'
    || sourceLiveStatus === 'canceled';

  const scores = getTeamScorePair(sourceGame);
  const payload = {
    type: 'game',
    date: sourceGame.date || null,
    opponent: sourceTeam.name || sourceGame.opponent || 'Opponent',
    location: sourceGame.location || '',
    opponentTeamId: sourceTeamId || null,
    opponentTeamName: sourceTeam.name || sourceGame.opponent || null,
    opponentTeamPhoto: sourceTeam.photoUrl || null,
    isHome: typeof sourceGame.isHome === 'boolean' ? !sourceGame.isHome : null,
    homeScore: Number(scores.opponentScore) || 0,
    awayScore: Number(scores.teamScore) || 0,
    scoreOrientation: 'team-opponent',
    status: sourceGame.status || 'scheduled',
    competitionType: sourceGame.competitionType || 'league',
    seasonLabel: sourceGame.seasonLabel || null,
    countsTowardSeasonRecord: sourceGame.countsTowardSeasonRecord !== false,
    arrivalTime: sourceGame.arrivalTime || null,
    notes: mirrorNotes(sourceGame.notes),
    assignments: cloneAssignments(sourceGame.assignments),
    tournament: clonePlainValue(sourceGame.tournament) || null,
    cancelledAt: sourceGame.cancelledAt || null,
    cancelledBy: sourceGame.cancelledBy || null,
    sharedScheduleId,
    sharedScheduleSourceTeamId: sourceTeamId || null,
    sharedScheduleOpponentTeamId: sourceTeamId || null,
    sharedScheduleOpponentGameId: sourceGameId || null
  };

  if (isCancelled) {
    payload.liveStatus = 'cancelled';
  }

  return payload;
}

export function buildSharedScheduleSourceUpdate({
  sharedScheduleId,
  counterpartTeamId,
  counterpartGameId
}) {
  return {
    sharedScheduleId: sharedScheduleId || null,
    sharedScheduleOpponentTeamId: counterpartTeamId || null,
    sharedScheduleOpponentGameId: counterpartGameId || null
  };
}

export function buildSharedScheduleDetachUpdate() {
  return {
    sharedScheduleId: null,
    sharedScheduleOpponentTeamId: null,
    sharedScheduleOpponentGameId: null
  };
}

const LINK_FIELDS = ['opponentTeamId', 'sharedScheduleId', 'sharedScheduleSourceTeamId',
  'sharedScheduleOpponentTeamId', 'sharedScheduleOpponentGameId'];
const TEXT_FIELDS = new Set(['location', 'competitionType', 'seasonLabel', 'notes']);
const plainMap = value => value !== null && typeof value === 'object'
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const pairError = () => new Error('Could not confirm both schedules.');
const requirePair = condition => { if (!condition) throw pairError(); };

function validId(id) {
  return typeof id === 'string' && id !== '' && id === id.trim() && !/[\/\x00-\x1f]/.test(id)
    && id !== '.' && id !== '..' && !/^__.*__$/.test(id);
}

function sameValue(a, b, Timestamp) {
  if (Object.is(a, b)) return true;
  if (a instanceof Date) a = Timestamp.fromDate(a);
  if (b instanceof Date) b = Timestamp.fromDate(b);
  if (a instanceof Timestamp || b instanceof Timestamp) {
    return a instanceof Timestamp && b instanceof Timestamp && a.isEqual(b);
  }
  const arrays = Array.isArray(a) && Array.isArray(b);
  return (arrays || (plainMap(a) && plainMap(b))) && (!arrays || a.length === b.length)
    && Object.keys(a).length === Object.keys(b).length
    && Object.keys(a).every(key => sameField(a, b, key, Timestamp));
}

function sameField(a, b, key, Timestamp) {
  return Object.hasOwn(a, key) === Object.hasOwn(b, key) && sameValue(a[key], b[key], Timestamp);
}

function cloneEdit(value, Timestamp, inArray = false) {
  if (value instanceof Timestamp) return new Timestamp(value.seconds, value.nanoseconds);
  if (value instanceof Date && Number.isFinite(value.getTime())) return new Date(value.getTime());
  if (Array.isArray(value)) {
    requirePair(!inArray);
    return Array.from(value, entry => cloneEdit(entry, Timestamp, true));
  }
  if (plainMap(value)) {
    return Object.fromEntries(Reflect.ownKeys(value).map(key => {
      requirePair(typeof key === 'string' && !/^__.*__$/.test(key));
      return [key, cloneEdit(value[key], Timestamp)];
    }));
  }
  requirePair(value === null || ['string', 'boolean'].includes(typeof value) || Number.isFinite(value));
  return value;
}

function validateScheduleTime(value, optional, Timestamp) {
  if (optional && (value === null || value === '')) return value;
  requirePair(value instanceof Date || value instanceof Timestamp || typeof value === 'string');
  if (typeof value !== 'string') return cloneEdit(value, Timestamp);
  const date = new Date(value);
  requirePair(Number.isFinite(date.getTime()));
  // Game date range queries use Timestamp bounds. Arrival strings remain readable as-is.
  return optional ? value : Timestamp.fromDate(date);
}

function projectFinalEdit(patch, [source, mirror], Timestamp, deleteField) {
  requirePair(plainMap(patch));
  const edits = Reflect.ownKeys(patch).map(key => {
    const value = patch[key];
    if (key === 'date' || key === 'arrivalTime') {
      return [key, validateScheduleTime(value, key === 'arrivalTime', Timestamp)];
    }
    const valid = TEXT_FIELDS.has(key) ? typeof value === 'string'
      : key === 'countsTowardSeasonRecord' ? typeof value === 'boolean'
      : key === 'assignments' ? Array.isArray(value) && Array.from(value).every(plainMap)
      : key === 'tournament' ? plainMap(value)
      : undefined;
    requirePair(valid !== undefined && (value === null || valid));
    return [key, cloneEdit(value, Timestamp)];
  }).filter(([key, value]) => {
    if (key === 'tournament' && value === null) {
      // A clear deletes the source key and stores explicit null on the mirror.
      return Object.hasOwn(source, key) || !sameField(mirror, { tournament: null }, key, Timestamp);
    }
    return !sameField(source, { [key]: value }, key, Timestamp);
  });
  const oneNotePrefix = value => {
    while (value?.startsWith(SOURCE_NOTES_PREFIX)) value = value.slice(SOURCE_NOTES_PREFIX.length);
    return mirrorNotes(value);
  };
  return {
    keys: edits.map(([key]) => key),
    source: Object.fromEntries(edits.map(([key, value]) => [key, key === 'tournament' && value === null ? deleteField() : value])),
    mirror: Object.fromEntries(edits.map(([key, value]) => [key, key === 'notes' ? oneNotePrefix(value) : value]))
  };
}

function isRawFinal(game) {
  return game?.type === 'game' && !game.isPublicProjection
    && [game.status, game.liveStatus].some(state =>
      typeof state === 'string' && ['completed', 'final'].includes(state.trim().toLowerCase()));
}

// Bind the SDK and the active session in db.js. Keep all pinned refs and
// baselines private; the SDK materializes a separate source object for the UI.
export function createFinalSchedulePairWriter({ currentUser, gameRef, transact, Timestamp, deleteField }) {
  const baselines = new WeakMap();
  const checkUser = user => requirePair(user?.uid && currentUser() === user);
  const read = async (tx, ref, user) => {
    checkUser(user);
    const snapshot = await tx.get(ref);
    checkUser(user);
    requirePair(snapshot.exists() && snapshot.ref.path === ref.path
      && snapshot.metadata?.fromCache === false && snapshot.metadata?.hasPendingWrites === false);
    return snapshot;
  };

  function validate(rows, ids) {
    requirePair(ids[0][0] !== ids[1][0] && ids[0][1] !== ids[1][1]
      && typeof rows[0].sharedScheduleId === 'string' && rows[0].sharedScheduleId.trim()
      && rows[0].sharedScheduleId === rows[1].sharedScheduleId);
    rows.forEach((row, i) => {
      const [peerTeam, peerGame] = ids[1 - i];
      requirePair(isRawFinal(row) && row.opponentTeamId === peerTeam
        && row.sharedScheduleOpponentTeamId === peerTeam && row.sharedScheduleOpponentGameId === peerGame
        && (!Object.hasOwn(row, 'sharedScheduleSourceTeamId')
          || ids.some(([team]) => team === row.sharedScheduleSourceTeamId)));
    });
  }

  const refFor = ([team, game]) => {
    requirePair(validId(team) && validId(game) && !isSharedGameSyntheticId(game));
    return gameRef(team, game);
  };

  async function openFinalSchedulePair(teamId, gameId) {
    try {
      const user = currentUser();
      checkUser(user);
      const baseline = await transact(async tx => {
        const sourceId = [teamId, gameId];
        const sourceRef = refFor(sourceId);
        const source = await read(tx, sourceRef, user);
        const raw = source.data();
        requirePair(isRawFinal(raw));
        const peerId = [raw.sharedScheduleOpponentTeamId, raw.sharedScheduleOpponentGameId];
        requirePair(peerId[0] !== teamId && peerId[1] !== gameId);
        const peerRef = refFor(peerId);
        const rows = [raw, (await read(tx, peerRef, user)).data()];
        const ids = [sourceId, peerId];
        validate(rows, ids);
        return { ids, refs: [sourceRef, peerRef], rows, source: source.data() };
      });
      checkUser(user);
      const handle = Object.freeze({ source: baseline.source });
      baselines.set(handle, { refs: baseline.refs, ids: baseline.ids, rows: baseline.rows, user });
      return handle;
    } catch {
      throw pairError();
    }
  }

  async function saveFinalSchedulePair(handle, patch) {
    try {
      const baseline = baselines.get(handle);
      requirePair(baseline);
      const { user, ids, refs, rows } = baseline;
      checkUser(user);
      const edit = projectFinalEdit(patch, rows, Timestamp, deleteField);
      if (!edit.keys.length) return 'unchanged';
      // Consume before awaiting: no overlapping saves or replay after an unknown commit.
      requirePair(baselines.delete(handle));
      await transact(async tx => {
        const current = [(await read(tx, refs[0], user)).data(), (await read(tx, refs[1], user)).data()];
        validate(current, ids);
        requirePair(current.every((row, i) => [...LINK_FIELDS, ...edit.keys]
          .every(key => sameField(rows[i], row, key, Timestamp))));
        checkUser(user);
        tx.update(refs[0], edit.source);
        tx.update(refs[1], edit.mirror);
      });
      checkUser(user);
      return 'confirmed';
    } catch {
      throw pairError();
    }
  }
  return { openFinalSchedulePair, saveFinalSchedulePair };
}
