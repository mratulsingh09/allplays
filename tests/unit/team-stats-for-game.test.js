import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as db from '../../js/db.js';
import { getTeamStatsForGame as appMap } from '../../apps/app/src/lib/adapters/legacyGameReport.ts';

const io = vi.hoisted(() => Object.fromEntries([
    'getDoc', 'getDocs', 'onSnapshot', 'addDoc', 'updateDoc', 'deleteDoc',
    'setDoc', 'writeBatch', 'runTransaction'
].map((name) => [name, vi.fn()])));
const firebase = vi.hoisted(() => ({
    db: {},
    auth: { currentUser: null },
    storage: {},
    collection: vi.fn(),
    getDocs: io.getDocs,
    getDoc: io.getDoc,
    doc: vi.fn((_db, ...segments) => ({ path: segments.join('/') })),
    addDoc: io.addDoc,
    updateDoc: io.updateDoc,
    deleteDoc: io.deleteDoc,
    setDoc: io.setDoc,
    query: vi.fn(),
    where: vi.fn(),
    orderBy: vi.fn(),
    Timestamp: { now: vi.fn() },
    increment: vi.fn(),
    arrayUnion: vi.fn(),
    arrayRemove: vi.fn(),
    deleteField: vi.fn(),
    limit: vi.fn(),
    startAfter: vi.fn(),
    getCountFromServer: vi.fn(),
    onSnapshot: io.onSnapshot,
    serverTimestamp: vi.fn(),
    collectionGroup: vi.fn(),
    documentId: vi.fn(),
    writeBatch: io.writeBatch,
    runTransaction: io.runTransaction,
    functions: {},
    httpsCallable: vi.fn(),
    ref: vi.fn(),
    uploadBytes: vi.fn(),
    getDownloadURL: vi.fn(),
    deleteObject: vi.fn()
}));

vi.mock('../../js/firebase.js?v=4433199', () => firebase);
vi.mock('../../js/firebase.js', () => firebase);
vi.mock('../../js/firebase-images.js?v=18', () => ({
    imageStorage: {},
    ensureImageAuth: vi.fn(),
    requireImageAuth: vi.fn()
}));

const stats = { team_touch: 8, teamtouch: 4, turnovers: 0 };
const fresh = { fromCache: false, hasPendingWrites: false };
const cached = { ...fresh, fromCache: true };
const pending = { ...fresh, hasPendingWrites: true };
const pathFor = (gameId) => ({ path: `teams/t/games/${gameId}/teamStats/team` });
const snapshot = (value, metadata = fresh, exists = true) => ({
    exists: () => exists, data: () => value, metadata
});
const readSnapshot = (...args) => db.getTeamStatsForGameSnapshot(...args);

beforeEach(() => {
    for (const operation of Object.values(io)) operation.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
    for (const [name, operation] of Object.entries(io)) {
        if (name !== 'getDoc') expect(operation).not.toHaveBeenCalled();
    }
    vi.restoreAllMocks();
});

it.each([
    ['g', pathFor('g').path],
    ['shared_organizations%2Fo%2FsharedGames%2Fg', 'organizations/o/sharedGames/g/teamStats/team'],
    ['shared::organizations%2Fo%2FsharedGames%2Fg', 'organizations/o/sharedGames/g/teamStats/team']
])('returns the exact recorded snapshot from %s', async (id, path) => {
    const value = { stats, nonStat: 'retained' };
    const raw = snapshot(value);
    io.getDoc.mockResolvedValueOnce(raw);
    const result = await readSnapshot('t', id);
    expect(result).toBe(raw);
    expect(result.metadata).toBe(fresh);
    expect(result.exists()).toBe(true);
    expect(result.data()).toBe(value);
    expect(io.getDoc).toHaveBeenCalledExactlyOnceWith({ path });
});

it.each([
    fresh, cached, pending, { fromCache: true, hasPendingWrites: true },
    undefined, { fromCache: false }, { hasPendingWrites: false }
])('does not invent freshness for missing data: %j', async (metadata) => {
    const raw = { ...snapshot(undefined, fresh, false), metadata };
    io.getDoc.mockResolvedValueOnce(raw);
    const result = await readSnapshot('t', 'g');
    expect(result).toBe(raw);
    expect(result.exists()).toBe(false);
    expect(result.data()).toBeUndefined();
    expect(result.metadata).toBe(metadata);
    expect(io.getDoc).toHaveBeenCalledExactlyOnceWith(pathFor('g'));
});

it.each([cached, pending])('preserves recorded data and metadata: %j', async (metadata) => {
    const raw = snapshot({ stats }, metadata);
    io.getDoc.mockResolvedValueOnce(raw);
    expect(await readSnapshot('t', 'g')).toBe(raw);
    expect(io.getDoc).toHaveBeenCalledExactlyOnceWith(pathFor('g'));
});

describe.each([['web', db.getTeamStatsForGame], ['app', appMap]])('%s map', (_name, read) => {
    it.each([
        ...[fresh, cached, pending].map((flags) => [snapshot({ stats, nonStat: true }, flags), stats]),
        [snapshot(undefined, cached, false), {}], [snapshot({}, pending), {}],
        [snapshot({ stats: null }), {}], [snapshot(undefined), {}]
    ])('returns only the stats or the existing empty fallback', async (raw, expected) => {
        io.getDoc.mockResolvedValueOnce(raw);
        expect(await read('t', 'g')).toEqual(expected);
        expect(io.getDoc).toHaveBeenCalledExactlyOnceWith(pathFor('g'));
    });
});

describe.each([
    ['snapshot', readSnapshot], ['web', db.getTeamStatsForGame], ['app', appMap]
])('%s concurrent reads', (name, read) => {
    const expected = (raw) => name === 'snapshot' ? raw : raw.data().stats;
    it.each(['A first', 'B first'].flatMap((order) =>
        ['success', 'unavailable', 'permission-denied'].map((outcome) => [order, outcome])
    ))('%s, A: %s', async (order, outcome) => {
        const a = Promise.withResolvers();
        const b = Promise.withResolvers();
        const first = snapshot({ stats: { team_touch: 3 } }, cached);
        const second = snapshot({ stats });
        const error = Object.assign(new Error(outcome), { code: outcome });
        const settledA = vi.fn();
        const settledB = vi.fn();
        io.getDoc.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
        const A = read('t', 'a').then(settledA, settledA);
        const B = read('t', 'b').then(settledB);
        await Promise.resolve();
        expect(settledA).not.toHaveBeenCalled();
        expect(settledB).not.toHaveBeenCalled();
        const finishA = async () => {
            if (outcome === 'success') a.resolve(first);
            else a.reject(error);
            await A;
            const [result] = settledA.mock.lastCall;
            if (outcome === 'success') expect(result).toBe(expected(first));
            else if (name === 'snapshot') expect(result).toBe(error);
            else expect(result).toEqual(new Error(`Unable to load team stats: ${outcome}`));
        };
        const finishB = async () => {
            b.resolve(second);
            await B;
            expect(settledB).toHaveBeenCalledExactlyOnceWith(expected(second));
        };
        if (order === 'A first') {
            await finishA();
            expect(settledB).not.toHaveBeenCalled();
            await finishB();
        } else {
            await finishB();
            expect(settledA).not.toHaveBeenCalled();
            await finishA();
        }
        expect(io.getDoc.mock.calls).toEqual([[pathFor('a')], [pathFor('b')]]);
        if (outcome !== 'success') {
            io.getDoc.mockResolvedValueOnce(first);
            expect(await read('t', 'a')).toBe(expected(first));
            expect(io.getDoc.mock.calls).toEqual([[pathFor('a')], [pathFor('b')], [pathFor('a')]]);
        }
    });
});
