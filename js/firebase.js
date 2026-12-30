import { getApps, initializeApp } from "./vendor/firebase-app.js";
import {
    getAuth,
    indexedDBLocalPersistence,
    initializeAuth,
    onAuthStateChanged,
    signInWithEmailAndPassword,
    createUserWithEmailAndPassword,
    signOut,
    GoogleAuthProvider,
    signInWithCredential,
    signInWithPopup,
    signInWithRedirect,
    getRedirectResult,
    isSignInWithEmailLink,
    signInWithEmailLink,
    updatePassword,
    verifyPasswordResetCode,
    confirmPasswordReset,
    applyActionCode
} from "./vendor/firebase-auth.js";
import {
    getFirestore,
    initializeFirestore,
    memoryLocalCache,
    persistentLocalCache,
    persistentMultipleTabManager,
    collection,
    getDocs,
    getDoc,
    doc,
    addDoc,
    updateDoc,
    deleteDoc,
    setDoc,
    query,
    where,
    orderBy,
    Timestamp,
    increment,
    arrayUnion,
    arrayRemove,
    deleteField,
    limit,
    startAfter,
    getCountFromServer,
    onSnapshot,
    serverTimestamp,
    collectionGroup,
    documentId,
    writeBatch,
    runTransaction
} from "./vendor/firebase-firestore.js";
import { getStorage, ref, uploadBytes, getDownloadURL, deleteObject } from "./vendor/firebase-storage.js";
import { getFunctions, httpsCallable } from "./vendor/firebase-functions.js";
import { initializePrimaryAppCheck } from "./firebase-app-check.js?v=14";
import { resolvePrimaryFirebaseConfig } from "./firebase-runtime-config.js?v=23";

const firebaseConfig = await resolvePrimaryFirebaseConfig();

const existingDefaultApp = getApps().find((candidate) => candidate.name === '[DEFAULT]');
const app = existingDefaultApp || initializeApp(firebaseConfig);
export const appCheckReady = initializePrimaryAppCheck(app);
await appCheckReady;
function isCapacitorNativeRuntime() {
    const protocol = typeof window !== 'undefined' ? window.location?.protocol : '';
    if (protocol === 'capacitor:' || protocol === 'ionic:') {
        return true;
    }
    const capacitor = typeof window !== 'undefined' ? window.Capacitor : null;
    if (!capacitor) {
        return false;
    }
    if (typeof capacitor.isNativePlatform === 'function') {
        return capacitor.isNativePlatform();
    }
    return capacitor.getPlatform?.() === 'ios' || capacitor.getPlatform?.() === 'android';
}

function isCapacitorNativeFirestoreRuntime() {
    if (isCapacitorNativeRuntime()) {
        return true;
    }
    const protocol = typeof window !== 'undefined' ? window.location?.protocol : '';
    const hostname = typeof window !== 'undefined' ? window.location?.hostname : '';
    // Capacitor serves the Android bundle from https://localhost. The native
    // bridge may not be injected yet when this shared module initializes.
    return protocol === 'https:' && hostname === 'localhost';
}

function createFirestoreLocalCache() {
    if (isCapacitorNativeFirestoreRuntime()) {
        return persistentLocalCache({ tabManager: persistentMultipleTabManager() });
    }
    // Browser tabs must not coordinate through a shared IndexedDB primary
    // lease. Each tab keeps an isolated in-memory cache instead.
    return memoryLocalCache();
}

function initializeFirebaseAuth(appInstance) {
    if (!isCapacitorNativeRuntime()) {
        return getAuth(appInstance);
    }

    try {
        return initializeAuth(appInstance, {
            persistence: indexedDBLocalPersistence
        });
    } catch (error) {
        console.warn('[firebase] Native auth initialization fell back to getAuth:', error);
        return getAuth(appInstance);
    }
}

const globalDbKey = '__allplaysFirebaseDb';
const writeTransportKey = Symbol.for('allplays.firebaseWriteTransport.v1');
const readTransportKey = Symbol.for('allplays.firebaseReadTransport.v1');

function initializeFirebaseDb(appInstance) {
    const existingDb = globalThis?.[globalDbKey];
    if (existingDb) {
        return existingDb;
    }

    // The raw module and app bundle can have distinct SDK constructors.
    // Publish both capabilities from the SDK copy that owns this instance.
    function share(firestore) {
        const read = Object.freeze({
            db: firestore, doc, onSnapshot, auth, onAuthStateChanged
        });
        const tuple = Object.freeze({ db: firestore, doc, updateDoc, auth, Timestamp });
        const companion = Object.freeze({
            resolve(candidate, candidateRead, candidateDb) {
                if (candidate !== companion || candidateRead !== read || candidateDb !== tuple.db
                    || read.db !== tuple.db || read.doc !== tuple.doc || read.auth !== tuple.auth
                    || ![tuple.doc, tuple.updateDoc, tuple.Timestamp, tuple.Timestamp?.fromDate,
                        read.onSnapshot, read.onAuthStateChanged].every(fn => typeof fn === 'function')
                    || tuple.db.app !== appInstance || tuple.auth.app !== appInstance
                    || !getApps().includes(appInstance)) return undefined;
                return tuple;
            }
        });
        globalThis[readTransportKey] = read;
        globalThis[writeTransportKey] = companion;
        globalThis[globalDbKey] = firestore;
        return firestore;
    }

    try {
        return share(initializeFirestore(appInstance, {
            localCache: createFirestoreLocalCache()
        }));
    } catch (error) {
        const alreadyInitialized = error?.code === 'failed-precondition'
            && String(error?.message || '').includes('initializeFirestore() has already been called');
        if (alreadyInitialized) {
            return share(getFirestore(appInstance));
        }
        throw error;
    }
}

export const auth = initializeFirebaseAuth(app);
export const db = initializeFirebaseDb(app);
const sharedReadTransport = globalThis[readTransportKey];
export const firebaseReadTransport = sharedReadTransport?.db === db ? sharedReadTransport : undefined;
const sharedWriteCompanion = globalThis[writeTransportKey];

function resolveWriteTransport() {
    try {
        if (globalThis[globalDbKey] !== db || !firebaseReadTransport
            || globalThis[readTransportKey] !== firebaseReadTransport
            || globalThis[writeTransportKey] !== sharedWriteCompanion) return undefined;
        return sharedWriteCompanion?.resolve(sharedWriteCompanion, firebaseReadTransport, db);
    } catch {
        // A deleted SDK app can throw when its properties are accessed.
        return undefined;
    }
}

const pinnedWriteTransport = resolveWriteTransport();

// This is SDK ownership, not permission to write. Acquire again at dispatch.
export function getFirebaseWriteTransport() {
    if (pinnedWriteTransport && resolveWriteTransport() === pinnedWriteTransport) {
        return pinnedWriteTransport;
    }
    return undefined;
}

export const storage = getStorage(app);
export const functions = getFunctions(app);

export {
    collection,
    getDocs,
    getDoc,
    doc,
    addDoc,
    updateDoc,
    deleteDoc,
    setDoc,
    query,
    where,
    orderBy,
    Timestamp,
    increment,
    arrayUnion,
    arrayRemove,
    deleteField,
    limit,
    startAfter,
    getCountFromServer,
    onSnapshot,
    serverTimestamp,
    collectionGroup,
    documentId,
    writeBatch,
    runTransaction
};

export {
    onAuthStateChanged,
    signInWithEmailAndPassword,
    createUserWithEmailAndPassword,
    signOut,
    GoogleAuthProvider,
    indexedDBLocalPersistence,
    initializeAuth,
    signInWithCredential,
    signInWithPopup,
    signInWithRedirect,
    getRedirectResult,
    isSignInWithEmailLink,
    signInWithEmailLink,
    updatePassword,
    verifyPasswordResetCode,
    confirmPasswordReset,
    applyActionCode
};

export { ref, uploadBytes, getDownloadURL, deleteObject };

export { getFunctions, httpsCallable };
