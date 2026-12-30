import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const firestoreMocks = vi.hoisted(() => ({
    initializeFirestore: vi.fn(),
    getFirestore: vi.fn(),
    memoryLocalCache: vi.fn(() => ({ kind: 'memoryLocalCache' })),
    persistentLocalCache: vi.fn((options) => ({ kind: 'persistentLocalCache', options })),
    persistentMultipleTabManager: vi.fn(() => ({ kind: 'persistentMultipleTabManager' }))
}));

const appRegistry = vi.hoisted(() => ({ current: [] }));
const mockApp = () => {
    const apps = [];
    appRegistry.current = apps;
    return {
        getApps: () => apps.slice(),
        initializeApp: vi.fn((config) => {
            const app = { name: '[DEFAULT]', options: config };
            apps.push(app);
            return app;
        })
    };
};
vi.mock('../../js/vendor/firebase-app.js', () => mockApp());

vi.mock('../../js/vendor/firebase-auth.js', () => ({
    getAuth: vi.fn((app) => ({ app, currentUser: null })),
    indexedDBLocalPersistence: { kind: 'indexedDBLocalPersistence' },
    initializeAuth: vi.fn((app) => ({ app, currentUser: null })),
    onAuthStateChanged: vi.fn(),
    signInWithEmailAndPassword: vi.fn(),
    createUserWithEmailAndPassword: vi.fn(),
    signOut: vi.fn(),
    GoogleAuthProvider: class GoogleAuthProvider {},
    signInWithCredential: vi.fn(),
    signInWithPopup: vi.fn(),
    signInWithRedirect: vi.fn(),
    getRedirectResult: vi.fn(),
    sendPasswordResetEmail: vi.fn(),
    sendEmailVerification: vi.fn(),
    sendSignInLinkToEmail: vi.fn(),
    isSignInWithEmailLink: vi.fn(),
    signInWithEmailLink: vi.fn(),
    updatePassword: vi.fn(),
    verifyPasswordResetCode: vi.fn(),
    confirmPasswordReset: vi.fn(),
    applyActionCode: vi.fn()
}));

const mockFirestore = () => ({
    initializeFirestore: firestoreMocks.initializeFirestore,
    getFirestore: firestoreMocks.getFirestore,
    memoryLocalCache: firestoreMocks.memoryLocalCache,
    persistentLocalCache: firestoreMocks.persistentLocalCache,
    persistentMultipleTabManager: firestoreMocks.persistentMultipleTabManager,
    collection: vi.fn(),
    getDocs: vi.fn(),
    getDoc: vi.fn(),
    doc: vi.fn(),
    addDoc: vi.fn(),
    updateDoc: vi.fn(),
    deleteDoc: vi.fn(),
    setDoc: vi.fn(),
    query: vi.fn(),
    where: vi.fn(),
    orderBy: vi.fn(),
    Timestamp: Object.assign(class Timestamp {}, { fromDate: vi.fn() }),
    increment: vi.fn(),
    arrayUnion: vi.fn(),
    arrayRemove: vi.fn(),
    deleteField: vi.fn(),
    limit: vi.fn(),
    startAfter: vi.fn(),
    getCountFromServer: vi.fn(),
    onSnapshot: vi.fn(),
    serverTimestamp: vi.fn(),
    collectionGroup: vi.fn(),
    documentId: vi.fn(),
    writeBatch: vi.fn(),
    runTransaction: vi.fn()
});

vi.mock('../../js/vendor/firebase-firestore.js', () => mockFirestore());

vi.mock('../../js/vendor/firebase-storage.js', () => ({
    getStorage: vi.fn(() => ({ kind: 'storage' })),
    ref: vi.fn(),
    uploadBytes: vi.fn(),
    getDownloadURL: vi.fn(),
    deleteObject: vi.fn()
}));

vi.mock('../../js/vendor/firebase-functions.js', () => ({
    getFunctions: vi.fn(() => ({ kind: 'functions' })),
    httpsCallable: vi.fn()
}));

vi.mock('../../js/firebase-app-check.js?v=14', () => ({
    initializePrimaryAppCheck: vi.fn(async () => ({ state: 'skipped' }))
}));

vi.mock('../../js/firebase-runtime-config.js?v=23', () => ({
    resolvePrimaryFirebaseConfig: vi.fn(async () => ({
        apiKey: 'test-key',
        authDomain: 'example.test',
        projectId: 'test-project',
        messagingSenderId: '123',
        appId: 'app-123'
    }))
}));

const dbKey = '__allplaysFirebaseDb';
const readKey = Symbol.for('allplays.firebaseReadTransport.v1');
const writeKey = Symbol.for('allplays.firebaseWriteTransport.v1');
const keys = [dbKey, readKey, writeKey];
const browser = { location: { protocol: 'https:', hostname: 'allplays.ai' } };

describe('firebase firestore initialization', () => {
    let descriptors;
    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        firestoreMocks.initializeFirestore.mockImplementation((_app, options) => ({
            kind: 'initialized-firestore',
            options
        }));
        firestoreMocks.getFirestore.mockReturnValue({ kind: 'default-firestore' });
        firestoreMocks.memoryLocalCache.mockImplementation(() => ({ kind: 'memoryLocalCache' }));
        firestoreMocks.persistentLocalCache.mockImplementation((options) => ({
            kind: 'persistentLocalCache',
            options
        }));
        firestoreMocks.persistentMultipleTabManager.mockImplementation(() => ({
            kind: 'persistentMultipleTabManager'
        }));
        descriptors = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
        keys.forEach(key => delete globalThis[key]);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        keys.forEach((key, i) => {
            delete globalThis[key];
            if (descriptors[i]) Object.defineProperty(globalThis, key, descriptors[i]);
        });
    });

    async function loadFirebaseForWindow(windowValue) {
        vi.stubGlobal('window', windowValue);
        return import('../../js/firebase.js?v=4433200');
    }

    it.each([
        ['canonical web', { location: { protocol: 'https:', hostname: 'allplays.ai' } }],
        ['local web development', { location: { protocol: 'http:', hostname: 'localhost' } }]
    ])('uses memory-only Firestore caching for %s', async (_label, windowValue) => {
        const module = await loadFirebaseForWindow(windowValue);

        expect(module.db).toEqual({
            kind: 'initialized-firestore',
            options: { localCache: { kind: 'memoryLocalCache' } }
        });
        expect(firestoreMocks.memoryLocalCache).toHaveBeenCalledTimes(1);
        expect(firestoreMocks.persistentLocalCache).not.toHaveBeenCalled();
        expect(firestoreMocks.persistentMultipleTabManager).not.toHaveBeenCalled();
    });

    it.each([
        ['Capacitor protocol', { location: { protocol: 'capacitor:', hostname: 'localhost' } }],
        ['Ionic protocol', { location: { protocol: 'ionic:', hostname: 'localhost' } }],
        ['Android cold start before bridge injection', { location: { protocol: 'https:', hostname: 'localhost' } }],
        ['Capacitor native bridge', {
            location: { protocol: 'https:', hostname: 'allplays.ai' },
            Capacitor: { isNativePlatform: () => true }
        }],
        ['Capacitor iOS platform fallback', {
            location: { protocol: 'https:', hostname: 'allplays.ai' },
            Capacitor: { getPlatform: () => 'ios' }
        }],
        ['Capacitor Android platform fallback', {
            location: { protocol: 'https:', hostname: 'allplays.ai' },
            Capacitor: { getPlatform: () => 'android' }
        }]
    ])('preserves persistent Firestore caching for %s', async (_label, windowValue) => {
        const module = await loadFirebaseForWindow(windowValue);

        expect(module.db).toEqual({
            kind: 'initialized-firestore',
            options: {
                localCache: {
                    kind: 'persistentLocalCache',
                    options: {
                        tabManager: { kind: 'persistentMultipleTabManager' }
                    }
                }
            }
        });
        expect(firestoreMocks.memoryLocalCache).not.toHaveBeenCalled();
        expect(firestoreMocks.persistentMultipleTabManager).toHaveBeenCalledTimes(1);
        expect(firestoreMocks.persistentLocalCache).toHaveBeenCalledWith({
            tabManager: { kind: 'persistentMultipleTabManager' }
        });
    });

    it('reuses the existing global Firestore instance without constructing another cache', async () => {
        const existingDb = { kind: 'shared-db' };
        globalThis.__allplaysFirebaseDb = existingDb;

        const module = await loadFirebaseForWindow({
            location: { protocol: 'https:', hostname: 'allplays.ai' }
        });

        expect(module.db).toBe(existingDb);
        expect(module.getFirebaseWriteTransport()).toBeUndefined();
        expect(firestoreMocks.initializeFirestore).not.toHaveBeenCalled();
        expect(firestoreMocks.memoryLocalCache).not.toHaveBeenCalled();
        expect(firestoreMocks.persistentLocalCache).not.toHaveBeenCalled();
    });

    it.each([
        ['raw first', false], ['bundle first', false],
        ['raw first', true], ['bundle first', true]
    ])('pins the exact owner with %s (recovered=%s)', async (order, recovered) => {
        const sdk = mockFirestore();
        const copies = { raw: sdk, bundle: mockFirestore() };
        async function load(copy) {
            vi.resetModules();
            vi.doMock('../../js/vendor/firebase-app.js', () => mockApp());
            vi.doMock('../../js/vendor/firebase-firestore.js', () => copies[copy]);
            return loadFirebaseForWindow(browser);
        }
        firestoreMocks.initializeFirestore.mockImplementation(app => {
            if (recovered) throw Object.assign(new Error('initializeFirestore() has already been called'), {
                code: 'failed-precondition'
            });
            return { app };
        });
        firestoreMocks.getFirestore.mockImplementation(app => ({ app }));
        const [first, second] = order.startsWith('raw') ? ['raw', 'bundle'] : ['bundle', 'raw'];
        try {
            const owner = await load(first);
            const registry = appRegistry.current;
            const other = await load(second);
            const read = owner.firebaseReadTransport;
            expect(Object.isFrozen(read)).toBe(true);
            expect(read).toEqual({
                db: owner.db, doc: owner.doc, auth: owner.auth,
                onSnapshot: owner.onSnapshot, onAuthStateChanged: owner.onAuthStateChanged
            });
            expect(other.firebaseReadTransport).toBe(read);
            expect(other.db).toBe(owner.db);
            expect(other.auth.app).not.toBe(owner.auth.app);
            expect(other.auth.app).toEqual(owner.auth.app);
            for (const name of ['doc', 'updateDoc', 'Timestamp', 'auth']) {
                expect(other[name]).not.toBe(owner[name]);
            }
            const tuple = owner.getFirebaseWriteTransport();
            expect(Object.keys(tuple).sort()).toEqual(['Timestamp', 'auth', 'db', 'doc', 'updateDoc']);
            expect(Object.isFrozen(tuple)).toBe(true);
            for (const name of Object.keys(tuple)) expect(tuple[name]).toBe(owner[name]);
            expect(owner.getFirebaseWriteTransport()).toBe(tuple);
            expect(other.getFirebaseWriteTransport()).toBe(tuple);

            const companion = globalThis[writeKey];
            for (const [key, replacement] of [
                [dbKey, { ...owner.db }], [readKey, Object.freeze({ ...read })],
                [readKey, Object.freeze({ ...read, auth: other.auth })],
                [writeKey, undefined], [writeKey, Object.freeze({})],
                [writeKey, Object.freeze({ ...companion })]
            ]) {
                const original = globalThis[key];
                globalThis[key] = replacement;
                const newcomer = await load(second);
                for (const client of [owner, other, newcomer]) {
                    expect(client.getFirebaseWriteTransport()).toBeUndefined();
                }
                expect(globalThis[key]).toBe(replacement);
                globalThis[key] = original;
                expect(newcomer.getFirebaseWriteTransport()).toBeUndefined();
                expect(other.getFirebaseWriteTransport()).toBe(tuple);
            }
            owner.auth.app = other.auth.app;
            expect(other.getFirebaseWriteTransport()).toBeUndefined();
            owner.auth.app = owner.db.app;
            expect(other.getFirebaseWriteTransport()).toBe(tuple);
            const registeredApp = registry.pop();
            expect(other.getFirebaseWriteTransport()).toBeUndefined();
            registry.push(registeredApp);
            Object.defineProperty(owner.db, 'app', { get() { throw new Error('deleted'); } });
            expect(owner.getFirebaseWriteTransport()).toBeUndefined();
            expect(other.getFirebaseWriteTransport()).toBeUndefined();
            expect(firestoreMocks.initializeFirestore).toHaveBeenCalledTimes(1);
            expect(firestoreMocks.getFirestore).toHaveBeenCalledTimes(Number(recovered));
            expect(firestoreMocks.memoryLocalCache).toHaveBeenCalledTimes(1);
            for (const name of ['doc', 'updateDoc', 'getDoc', 'onSnapshot', 'onAuthStateChanged']) {
                expect(owner[name]).not.toHaveBeenCalled();
                expect(other[name]).not.toHaveBeenCalled();
            }
        } finally {
            vi.doMock('../../js/vendor/firebase-app.js', () => mockApp());
            vi.doMock('../../js/vendor/firebase-firestore.js', () => mockFirestore());
        }
    });

    it('does not retrofit a legacy read owner', async () => {
        const db = {};
        const read = Object.freeze({ db, doc: vi.fn(), onSnapshot: vi.fn(), auth: {}, onAuthStateChanged: vi.fn() });
        globalThis[dbKey] = db;
        globalThis[readKey] = read;
        const legacy = await loadFirebaseForWindow(browser);
        expect(legacy.firebaseReadTransport).toBe(read);
        expect(legacy.getFirebaseWriteTransport()).toBeUndefined();
        expect(globalThis[writeKey]).toBeUndefined();
        expect(firestoreMocks.initializeFirestore).not.toHaveBeenCalled();
    });

    it('falls back to getFirestore when initializeFirestore was already called elsewhere', async () => {
        const existingDb = { kind: 'existing-db' };
        firestoreMocks.initializeFirestore.mockImplementation(() => {
            const error = new Error('initializeFirestore() has already been called with different options.');
            error.code = 'failed-precondition';
            throw error;
        });
        firestoreMocks.getFirestore.mockReturnValue(existingDb);

        const module = await loadFirebaseForWindow({
            location: { protocol: 'https:', hostname: 'allplays.ai' }
        });

        expect(module.db).toBe(existingDb);
        expect(firestoreMocks.initializeFirestore).toHaveBeenCalledTimes(1);
        expect(firestoreMocks.getFirestore).toHaveBeenCalledTimes(1);
        expect(globalThis.__allplaysFirebaseDb).toBe(existingDb);
    });

    it('does not mask an unrelated failed-precondition initialization error', async () => {
        const initializationError = Object.assign(
            new Error('Persistent cache could not obtain exclusive access.'),
            { code: 'failed-precondition' }
        );
        firestoreMocks.initializeFirestore.mockImplementation(() => {
            throw initializationError;
        });

        await expect(loadFirebaseForWindow({
            location: { protocol: 'https:', hostname: 'allplays.ai' }
        })).rejects.toBe(initializationError);
        expect(firestoreMocks.getFirestore).not.toHaveBeenCalled();
    });

    it('propagates unexpected Firestore initialization failures', async () => {
        const initializationError = new Error('IndexedDB is unavailable.');
        firestoreMocks.initializeFirestore.mockImplementation(() => {
            throw initializationError;
        });

        await expect(loadFirebaseForWindow({
            location: { protocol: 'https:', hostname: 'allplays.ai' }
        })).rejects.toBe(initializationError);
        expect(firestoreMocks.getFirestore).not.toHaveBeenCalled();
    });
});
