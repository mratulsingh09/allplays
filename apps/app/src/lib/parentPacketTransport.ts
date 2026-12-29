import type { DocumentSnapshot, QuerySnapshot, SnapshotMetadata, Timestamp } from 'firebase/firestore';
import { assertPacketSession, firebaseAuth, packetToken, type PacketSession } from './authService';
import { getPrimaryAppCheckHeaders } from './adapters/legacyFirebaseAppCheck';
import * as db from './adapters/legacyScheduleDb';
import type { FirestoreValue } from './firestore/types';
import { decodeFirestoreFields } from './firestore/mappers';

type Target = Readonly<{ teamId: string; sessionId: string; childId: string }>;
type Payload = { parentUserId: string; childId: string; parentName?: string | null; childName?: string | null };
type Check = () => void;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validValue(value: unknown): boolean {
  if (!record(value) || Object.keys(value).length !== 1) return false;
  const [[type, v]] = Object.entries(value);
  switch (type) {
    case 'mapValue': return record(v) && (v.fields === undefined || validFields(v.fields));
    case 'arrayValue': return record(v) && (v.values === undefined || (Array.isArray(v.values) && v.values.every(validValue)));
    case 'nullValue': return v === null || v === 'NULL_VALUE';
    case 'booleanValue': return typeof v === 'boolean';
    case 'doubleValue': return typeof v === 'number' || ['NaN', 'Infinity', '-Infinity'].includes(String(v));
    case 'geoPointValue': return record(v);
    case 'timestampValue': return typeof v === 'string' && Number.isFinite(Date.parse(v));
    default: return ['integerValue', 'bytesValue', 'referenceValue', 'stringValue'].includes(type) && typeof v === 'string';
  }
}

function validFields(fields: unknown): fields is Record<string, FirestoreValue> {
  return record(fields) && !Object.hasOwnProperty.call(fields, '__proto__') && Object.values(fields).every(validValue);
}

function isFirestoreTimestamp(value: unknown) {
  if (typeof value !== 'string') return false;
  // Firestore responses use UTC RFC 3339 with up to nanosecond precision.
  const match = /^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.[0-9]{1,9})?Z$/.exec(value);
  if (!match || match[0] !== value || value.startsWith('0000')) return false;
  const seconds = match[1] + 'Z';
  const parsed = new Date(seconds);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === match[1] + '.000Z';
}

function mergeBody(data: Payload) {
  const now = { timestampValue: new Date().toISOString() };
  const fields = {
    parentUserId: { stringValue: data.parentUserId },
    parentName: { stringValue: data.parentName },
    childId: { stringValue: data.childId },
    childName: data.childName ? { stringValue: data.childName } : { nullValue: 'NULL_VALUE' },
    status: { stringValue: 'completed' }, completedAt: now, updatedAt: now
  };
  const mask = new URLSearchParams();
  for (const key of Object.keys(fields)) mask.append('updateMask.fieldPaths', key);
  return { query: '?' + mask, body: JSON.stringify({ fields }) };
}

async function native(s: PacketSession, check: Check, target?: Target, data?: Payload) {
  const project = firebaseAuth.app?.options?.projectId;
  if (!project) throw Error('Missing project');
  const id = target ? s.uid + '__' + target.childId : s.uid;
  const parts = target ? ['teams', target.teamId, 'practiceSessions', target.sessionId, 'packetCompletions', id] : ['users', id];
  const base = 'projects/' + encodeURIComponent(project) + '/databases/(default)/documents/';
  const name = base + parts.join('/');
  const { query, body } = data ? mergeBody(data) : { query: '', body: undefined };
  const requestUrl = 'https://firestore.googleapis.com/v1/' + base + parts.map(encodeURIComponent).join('/') + query;
  const send = async (force: boolean) => {
    check();
    const token = await packetToken(s, force, check);
    check();
    if (!token) throw Error('Missing packet token');
    const headers = await getPrimaryAppCheckHeaders({ Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, requestUrl);
    check();
    const response = await fetch(requestUrl, { method: data ? 'PATCH' : 'GET', body, headers, redirect: 'error', cache: 'no-store' });
    check();
    if (response.redirected || (response.url && response.url !== requestUrl)) throw Error('Invalid packet response');
    return response;
  };
  let response = await send(!!data);
  check();
  if (response.status === 401) response = await send(true);
  check();
  const doc = await response.json();
  check();
  if (!record(doc)) throw Error('Invalid packet response');
  if (!response.ok) {
    const e = doc.error;
    // Match the isolated Firestore document error, never a generic endpoint 404.
    if (!data && response.status === 404 && record(e) && e.code === 404 && e.status === 'NOT_FOUND' &&
      e.message === 'Document (' + name + ') not found.' && (e.resourceName === undefined || e.resourceName === name) &&
      (e.details === undefined || (Array.isArray(e.details) && e.details.every(d =>
        record(d) && (d.resourceName === undefined || d.resourceName === name))))) return null;
    throw Error('Packet request failed');
  }
  if (response.status !== 200 || 'error' in doc || doc.name !== name || !validFields(doc.fields)) throw Error('Invalid packet document');
  const f = doc.fields;
  if (target && (f.parentUserId?.stringValue !== s.uid || f.childId?.stringValue !== target.childId || f.status?.stringValue !== 'completed')) {
    throw Error('Invalid packet status');
  }
  if (data && (f.parentName?.stringValue !== data.parentName ||
    (data.childName === null ? (f.childName?.nullValue !== null && f.childName?.nullValue !== 'NULL_VALUE') :
      f.childName?.stringValue !== data.childName) ||
    !isFirestoreTimestamp(f.completedAt?.timestampValue) || !isFirestoreTimestamp(f.updatedAt?.timestampValue))) {
    throw Error('Unconfirmed packet write');
  }
  const row = decodeFirestoreFields(f);
  return target ? { ...row, id } : row;
}

function transport(sdk: boolean) {
  async function run<T>(s: PacketSession, op: (check: Check) => Promise<T>) {
    let end = Date.now() + 15000;
    let timer: number | undefined;
    const check = () => {
      assertPacketSession(s, sdk);
      if (Date.now() >= end) throw Error('Packet request timed out');
    };
    check();
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => {
          end = 0;
          reject(Error('Packet request timed out'));
        }, 15000);
      });
      return await Promise.race([op(check), timeout]);
    } finally {
      window.clearTimeout(timer);
      check();
    }
  }
  function scope(s: PacketSession, { teamId, sessionId, childId }: Target) {
    if (![s.uid, teamId, sessionId, childId].every(db.validPacketId)) throw Error('Invalid packet scope');
    return { teamId, sessionId, childId };
  }
  return {
    profile: (s: PacketSession) => run(s, check => sdk ? db.getConfirmedPacketProfile(s.uid) : native(s, check)),
    async read(s: PacketSession, target: Target) {
      const t = scope(s, target);
      return run(s, check => sdk ? db.getParentPracticePacketCompletion(t.teamId, t.sessionId, s.uid, t.childId) : native(s, check, t));
    },
    async write(s: PacketSession, target: Target, payload: Payload) {
      const t = scope(s, target);
      if (payload.parentUserId !== s.uid || payload.childId !== t.childId) throw Error('Invalid packet owner');
      const data = { parentUserId: s.uid, childId: t.childId, parentName: payload.parentName || 'Parent', childName: payload.childName || null };
      if (typeof data.parentName !== 'string' || (data.childName !== null && typeof data.childName !== 'string')) throw Error('Invalid packet names');
      await run(s, check => sdk ? db.upsertPracticePacketCompletion(t.teamId, t.sessionId, data) : native(s, check, t, data));
    }
  };
}

export const sdkPackets = transport(true);
export const nativePackets = transport(false);

type Caller = Readonly<{ signal: AbortSignal; deadline: number; check: Check }>;
export type PacketOperation = Readonly<{
  original: PacketSession;
  signal: AbortSignal;
  deadline: number;
  check: (requireSdk?: boolean) => void;
  step: <T>(start: () => Promise<T>, requireSdk?: boolean) => Promise<T>;
  require: (condition: boolean) => void;
  pinCredential: (current: () => boolean) => void;
}>;

// One lifetime across queueing, checked starts and retries. An issued SDK call may
// outlive the operation, so keep observing both outcomes without delivering them.
export function runPacketOperation<T>(original: PacketSession, caller: Caller, work: (op: PacketOperation) => Promise<T>) {
  return new Promise<T>((resolve, reject) => {
    const entered = Date.now(), owned = new AbortController();
    const unavailable = Error('Practice packet unavailable.');
    let ended = false, timer: ReturnType<typeof setTimeout>, poll: ReturnType<typeof setInterval>;
    let signal: AbortSignal, credentialCurrent = () => true;
    function finish(deliver?: Check) {
      if (ended) return;
      ended = true;
      signal?.removeEventListener('abort', stop);
      clearTimeout(timer);
      clearInterval(poll);
      owned.abort();
      if (deliver) deliver(); else reject(unavailable);
    }
    function stop() { finish(); }
    function require(condition: boolean) {
      if (!condition || ended) {
        stop();
        throw unavailable;
      }
    }
    try {
      const { deadline: cutoff, check: live } = caller;
      signal = caller.signal;
      const deadline = Math.min(cutoff, entered + 15000);
      const fence = () => require(!signal.aborted && Date.now() < deadline);
      function check(sdk = false) {
        try {
          fence();
          live.call(caller);
          fence();
          assertPacketSession(original, sdk, true);
          require(credentialCurrent());
          fence();
        } catch {
          stop();
          throw unavailable;
        }
      }
      async function step<R>(start: () => Promise<R>, sdk = false) {
        check(sdk);
        try { return await start(); } finally { check(sdk); }
      }
      require(Number.isFinite(cutoff));
      check();
      signal.addEventListener('abort', stop);
      timer = setTimeout(stop, deadline - Date.now());
      poll = setInterval(() => { try { check(); } catch { stop(); } }, 100);
      const pinCredential = (current: () => boolean) => { check(); credentialCurrent = current; check(); };
      const op = Object.freeze({ original, check, step, signal: owned.signal, deadline, require, pinCredential });
      step(() => work(op)).then(value => { check(); finish(() => resolve(value)); }).catch(stop);
    } catch { stop(); }
  });
}

type InventoryScope = { teamId: string; childIds: readonly string[] };
type InventoryRow = { path: string; id: string; data: Record<string, unknown> };
type Source = { kind: 'document'; path: string } | { kind: 'list'; path: string } | { kind: 'group'; field: 'homeTeamId' | 'awayTeamId' };
const maxRows = 8000,
  maxQuery = 2000;

function evidence(condition: unknown): asserts condition {
  if (!condition) throw Error('Invalid packet evidence');
}

function plain(value: unknown): value is Record<string, unknown> {
  return record(value) && [null, Object.prototype].includes(Object.getPrototypeOf(value));
}

function inspectValue(value: unknown) {
  if (typeof value === 'number') {
    evidence(Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)));
  } else if (value instanceof db.Timestamp) {
    const { seconds, nanoseconds } = value as Timestamp;
    evidence(Number.isInteger(seconds) && seconds >= -62135596800 && seconds <= 253402300799);
    evidence(Number.isInteger(nanoseconds) && nanoseconds >= 0 && nanoseconds < 1e9);
  } else if (Array.isArray(value)) {
    for (const item of value) inspectValue(item);
  } else if (plain(value)) {
    Object.values(value).forEach(inspectValue);
  } else {
    // SDK references, bytes and geographic points are opaque, not field maps.
    evidence(value !== undefined);
  }
}

function checkFields(data: InventoryRow['data']) {
  inspectValue(data);
  const text = (v: unknown) => typeof v === 'string' && !!v.trim();
  for (const key of ['active', 'archived', 'hasCalendarSources', 'homePacketGenerated', 'isSharedGame']) {
    if (key in data) evidence(typeof data[key] === 'boolean');
  }
  for (const key of ['type', 'status', 'calendarEventUid', 'uid', 'sharedGameId', 'sharedGamePath', '_sharedGamePath']) {
    if (key in data) evidence(text(data[key]));
  }
  for (const key of [
    'eventId',
    'sharedScheduleId',
    'sharedScheduleSourceTeamId',
    'sharedScheduleOpponentTeamId',
    'sharedScheduleOpponentGameId'
  ]) {
    if (key in data && data[key] !== null) evidence(text(data[key]));
  }
  if ('calendarUrls' in data) evidence(Array.isArray(data.calendarUrls) && data.calendarUrls.every(text));
  const content = data.homePacketContent;
  if ('homePacketContent' in data && content !== null) evidence(plain(content) && Array.isArray(content.blocks));
}

// A fresh collector per pass: no projection, cross-source deduplication or partial result.
function collector(teamId: string) {
  let count = 0;
  return (source: Source, rows: InventoryRow[]) => {
    count += rows.length;
    evidence(count <= maxRows && (source.kind === 'document' ? rows.length === 1 : rows.length <= maxQuery));
    const seen = new Set<string>();
    for (const { path, id, data } of rows) {
      evidence(typeof path === 'string');
      const parts = path.split('/');
      evidence(parts.length % 2 === 0 && parts.every(db.validPacketId) && parts.pop() === id);
      evidence(!seen.has(path) && plain(data) && (!('id' in data) || data.id === id));
      seen.add(path);
      if (source.kind === 'group') {
        evidence(parts.pop() === 'sharedGames' && data[source.field] === teamId);
      } else {
        evidence(path === (source.kind === 'document' ? source.path : source.path + '/' + id));
        evidence(!('teamId' in data) || data.teamId === teamId);
      }
      if (source.kind !== 'document') evidence(data.date instanceof db.Timestamp);
      checkFields(data);
    }
    return rows;
  };
}

function confirmed({ fromCache, hasPendingWrites }: SnapshotMetadata) {
  evidence(fromCache === false && hasPendingWrites === false);
}

function sdkRow(snapshot: DocumentSnapshot): InventoryRow {
  confirmed(snapshot.metadata);
  evidence(snapshot.exists() === true);
  return { path: snapshot.ref.path, id: snapshot.id, data: snapshot.data() };
}

class SdkReadFailure extends Error {
  constructor(readonly cause: unknown) {
    super('Packet read failed');
  }
}

async function sdkSource(op: PacketOperation, teamId: string, source: Source) {
  // Only a rejected read is a transport failure. Neither preparation nor invalid evidence is retryable here.
  function read<T>(start: () => Promise<T>) {
    return op.step(() => start().catch(rejected), true);
  }
  function rejected(cause: unknown): never {
    throw new SdkReadFailure(cause);
  }
  if (source.kind === 'document') {
    const ref = db.doc(db.db, source.path);
    const snapshot = await read<DocumentSnapshot>(() => db.getDoc(ref));
    op.check(true);
    return [sdkRow(snapshot)];
  }
  const query =
    source.kind === 'list'
      ? db.collection(db.db, source.path)
      : db.query(db.collectionGroup(db.db, 'sharedGames'), db.where(source.field, '==', teamId));
  const result = await read<QuerySnapshot>(() => db.getDocs(query));
  op.check(true);
  confirmed(result.metadata);
  const docs = result.docs;
  evidence(Array.isArray(docs) && docs.length <= maxQuery && docs.length === result.size && result.empty === (docs.length === 0));
  return Array.from(docs, (snapshot, i) => {
    evidence(Object.prototype.hasOwnProperty.call(docs, i));
    return sdkRow(snapshot);
  });
}

async function sdkInventory(op: PacketOperation, { teamId, childIds }: InventoryScope) {
  op.check(true);
  const collect = collector(teamId);
  async function load(source: Source) {
    op.check(true);
    const rows = await sdkSource(op, teamId, source);
    op.check(true);
    return collect(source, rows);
  }
  const root = 'teams/' + teamId;
  const [team] = await load({ kind: 'document', path: root });
  const players: InventoryRow[] = [];
  for (const id of childIds) players.push(...(await load({ kind: 'document', path: root + '/players/' + id })));
  const games = await load({ kind: 'list', path: root + '/games' });
  const sessions = await load({ kind: 'list', path: root + '/practiceSessions' });
  const home = await load({ kind: 'group', field: 'homeTeamId' });
  const away = await load({ kind: 'group', field: 'awayTeamId' });
  op.check(true);
  return { team, players, games, sessions, home, away };
}

/** Internal only. A complete read is neither an eligibility decision nor a transactional snapshot. */
export async function readPacketInventory(original: PacketSession, caller: Caller, route: 'sdk', input: InventoryScope) {
  let scope: InventoryScope;
  try {
    const { teamId, childIds } = input;
    evidence(route === 'sdk' && db.validPacketId(original.uid) && db.validPacketId(teamId));
    evidence(Array.isArray(childIds) && childIds.length > 0 && childIds.length < maxRows);
    const ids = new Set<string>();
    for (let i = 0, n = childIds.length; i < n; i++) {
      const id = childIds[i];
      evidence(Object.prototype.hasOwnProperty.call(childIds, i) && db.validPacketId(id) && !ids.has(id));
      ids.add(id);
    }
    scope = { teamId, childIds: [...ids] };
  } catch {
    throw Error('Practice packet unavailable.');
  }
  return runPacketOperation(original, caller, (op) => sdkInventory(op, scope));
}
