import { Capacitor } from '@capacitor/core';
import { FirebaseAuthentication } from '@capacitor-firebase/authentication';
import { isNativeRuntime } from './nativeRuntime';
import {
  auth,
  applyActionCode,
  confirmPasswordReset,
  createUserWithEmailAndPassword,
  getRedirectResult,
  GoogleAuthProvider,
  isSignInWithEmailLink,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  beforeAuthStateChanged,
  updateCurrentUser,
  withNativeWebViewUser,
  signInWithEmailLink,
  signInWithPopup,
  signInWithRedirect,
  signOut as firebaseSignOut,
  updatePassword,
  verifyPasswordResetCode
} from './firebaseAuthRuntime';
import {
  loadLegacyAdminInvite,
  loadLegacyAuthEmail,
  loadLegacyAuthDb,
  loadLegacyInviteFlow,
  loadLegacyParentMembershipUtils,
  loadLegacySignupFlow
} from './adapters/legacyAuth';
import { createLogger } from './logger';
import type { PacketOperation } from './parentPacketTransport';
import { getGuardedPrimaryAppCheckHeaders, getPrimaryAppCheckHeaders } from './adapters/legacyFirebaseAppCheck';
import { readMyParentMembershipRequests, readUserProfile, type AuthReadResult } from './adapters/authLinkReads';
import { loadAuthProfileViaRest } from './adapters/legacyAuthProfileRest';
import { raceFirstSuccessfulRead } from './adapters/legacyHedgedRead';
import {
  clearAppDataCache,
  getParentHomeSecondaryCacheKey,
  getParentScheduleScopeCacheKey,
  getParentScheduleSummaryCacheKey,
  getTeamsSummaryBootstrapCacheKey,
  invalidateCachedAppData
} from './appDataCache';
import { buildFirebaseSdkActionHref } from './appLinks';
import { buildPendingInviteRoute, getVerificationContinuationRoute, isAcceptInviteRoute } from './authNextRoute';
import { normalizeAppInviteType } from './inviteUrls';
import { mergeOwnedTeamIds } from './teamAccess';
import { callNativeFirebaseFunctionWithAuth } from './nativeCallable';
import type { AuthUser, ParentLinkStatus, ProfileHydrationStatus, UserRole } from './types';

export const firebaseAuth = auth;
export const passwordResetConfirmationMessage = 'If an account exists for that email, a reset email has been queued.';

const pendingActivationCodeKey = 'pendingActivationCode';
const pendingInviteCodeKey = 'allplays-app-pending-invite-code';
const pendingInviteTypeKey = 'allplays-app-pending-invite-type';
const verificationInviteKey = 'allplays-app-verification-invite';
const authTimeoutMs = 15000;
const nativeWebAuthBridgeTimeoutMs = 15000;
const nativeWebAuthBridgeMaxAttempts = 2;
const nativeWebAuthBridgeRetryBaseMs = 2000;
const nativeWebAuthBridgeRetryMaxMs = 30000;
const profileHydrationTimeoutMs = 8000;
const profileRestHedgeDelayMs = 750;
const accessEnrichmentTimeoutMs = 1500;
const signOutCleanupTimeoutMs = 2500;
const firebaseAuthStorageDb = 'firebaseLocalStorageDb';
const firebaseAuthStorageStore = 'firebaseLocalStorage';
const nativeAuthSessionStorageKey = 'allplays-native-auth-session';
const logger = createLogger('app-auth');

type FirebaseUser = {
  uid: string;
  email?: string | null;
  displayName?: string | null;
  photoURL?: string | null;
  emailVerified?: boolean;
  phoneNumber?: string | null;
  metadata?: {
    creationTime?: string;
    lastSignInTime?: string;
  };
  reload?: () => Promise<void>;
  delete?: () => Promise<void>;
  getIdToken?: (forceRefresh?: boolean) => Promise<string>;
  isNativeRestSession?: boolean;
  isNewUser?: boolean;
};

type UserCredential = {
  user: FirebaseUser;
  nativeRest?: boolean;
  activationCodeRedeemed?: boolean;
  wasNewUser?: boolean;
  pendingFamilyInvite?: { code: string; type: string };
};

type HydratedUser = {
  user: AuthUser;
  profile: Record<string, unknown>;
  profileHydration: ProfileHydrationStatus;
  parentLinkStatus: ParentLinkStatus;
};

type HydrateFirebaseUserOptions = {
  onAccessEnriched?: (hydrated: HydratedUser) => void;
  onAccessEnrichment?: (hydrated: HydratedUser) => void;
};

type NativeAuthSession = {
  uid: string;
  email: string;
  displayName?: string | null;
  photoUrl?: string | null;
  emailVerified?: boolean;
  provider?: 'rest' | 'native-plugin';
};

type VolatileNativeRestSession = NativeAuthSession & {
  idToken: string;
  refreshToken: string;
  expirationTime: number;
  apiKey: string;
};

let volatileNativeRestSession: VolatileNativeRestSession | null = null;

const nativePluginTokenReuseMs = 30 * 1000;
type NativePluginTokenCache = {
  uid: string;
  token: string;
  expiresAt: number;
};
type NativePluginTokenRequest = {
  uid: string;
  forceRefresh: boolean;
  generation: number;
  sequence: number;
  promise: Promise<string>;
};
type NativePluginUserVerificationRequest = {
  uid: string;
  generation: number;
  promise: Promise<void>;
};
let nativePluginTokenCache: NativePluginTokenCache | null = null;
let nativePluginTokenRequest: NativePluginTokenRequest | null = null;
let nativePluginUserVerificationRequest: NativePluginUserVerificationRequest | null = null;
let nativePluginAuthStateListenerRegistration: Promise<void> | null = null;
let nativePluginAuthStateDrain: Promise<void> | null = null;
let nativePluginAuthStateDrained = false;
let nativePluginTokenGeneration = 0;
let nativePluginTokenSequence = 0;
type NativeWebAuthBridgeRequest = {
  uid: string;
  generation: number;
  promise: Promise<FirebaseUser>;
};
let nativeWebAuthBridgeGeneration = 0;
let nativeWebAuthBridgeRequest: NativeWebAuthBridgeRequest | null = null;
let nativeWebAuthPublication = Promise.resolve();
type NativeSignInAttempt = { uid?: string; preparing: boolean; previousUid: string };
let activeNativeSignIn: NativeSignInAttempt | null = null;

function resetNativeWebAuthBridge() {
  nativeWebAuthBridgeGeneration += 1;
  nativeWebAuthBridgeRequest = null;
}

function resetNativePluginTokenBroker() {
  nativePluginTokenGeneration += 1;
  nativePluginTokenCache = null;
  nativePluginTokenRequest = null;
  nativePluginUserVerificationRequest = null;
  resetNativeWebAuthBridge();
}

async function ensureNativePluginAuthStateListener() {
  if (nativePluginAuthStateListenerRegistration) {
    return nativePluginAuthStateListenerRegistration;
  }
  if (typeof FirebaseAuthentication.addListener !== 'function') {
    return;
  }

  const registration = Promise.resolve(
    FirebaseAuthentication.addListener('authStateChange', (event) => {
      resetNativePluginTokenBroker();
      const nativeUid = normalizeNativeAuthUid(event?.user?.uid);
      const storedUid = normalizeNativeAuthUid(readNativeAuthSession()?.uid);
      const attempt = activeNativeSignIn;
      const attemptUid = attempt?.preparing ? attempt.previousUid : attempt?.uid;
      if (!nativeUid || (storedUid && storedUid !== nativeUid) || (attemptUid && attemptUid !== nativeUid)) {
        // With no prior app session and no provider dispatched, draining retained
        // events still retires credentials but cannot retire the pending login.
        const coldStartReplay = attempt?.preparing && !attempt.previousUid && !nativePluginAuthStateDrained;
        // A provider can announce the new principal before returning its result.
        const expectedSwitch = nativeUid && attempt && !attempt.preparing && (!attemptUid || attemptUid === nativeUid);
        clearNativeAuthSession(Boolean(coldStartReplay || expectedSwitch));
        clearCachedUserData();
        void signOutWebAuth(auth).catch((error) => {
          logger.warn('Unable to clear WebView authentication after a native auth change.', { error });
        });
        return;
      }
      if (auth.currentUser?.uid && auth.currentUser.uid !== nativeUid) {
        void signOutWebAuth(auth).catch((error) => {
          logger.warn('Unable to clear mismatched WebView authentication.', { error });
        });
      }
    })
  )
    .then(() => undefined)
    .catch((error) => {
      if (nativePluginAuthStateListenerRegistration === registration) {
        nativePluginAuthStateListenerRegistration = null;
      }
      logger.warn('Unable to observe native Firebase auth state.', { error });
    });
  nativePluginAuthStateListenerRegistration = registration;
  return registration;
}

async function prepareNativePluginSignIn() {
  await ensureNativePluginAuthStateListener();
  if (!nativePluginAuthStateListenerRegistration || nativePluginAuthStateDrained) return;

  // Capacitor's listener handle is not a native acknowledgment. A subsequent
  // call through the same bridge follows registration and its retained events.
  nativePluginAuthStateDrain ??= withTimeout(
    FirebaseAuthentication.getCurrentUser(),
    'Native auth listener setup timed out.'
  ).then(() => {
    nativePluginAuthStateDrained = true;
  }).finally(() => {
    nativePluginAuthStateDrain = null;
  });
  await nativePluginAuthStateDrain;
}

class NativeUserVerificationInterrupted extends Error {
  constructor() {
    super('Native Firebase auth session changed while verifying the current user.');
  }
}

async function verifyNativePluginUser(expectedUid: string) {
  const generation = nativePluginTokenGeneration;
  const pendingVerification = nativePluginUserVerificationRequest;
  if (pendingVerification?.uid === expectedUid && pendingVerification.generation === generation) {
    return pendingVerification.promise;
  }

  const promise = FirebaseAuthentication.getCurrentUser()
    .then((result) => {
      if (generation !== nativePluginTokenGeneration) {
        throw new NativeUserVerificationInterrupted();
      }
      const currentUid = normalizeNativeAuthUid(result?.user?.uid);
      if (!currentUid) {
        resetNativePluginTokenBroker();
        throw new Error('Native Firebase auth has no signed-in user.');
      }
      if (currentUid !== expectedUid) {
        resetNativePluginTokenBroker();
        throw new Error('Native Firebase auth session does not match the saved app session.');
      }
    })
    .catch((error) => {
      if (generation === nativePluginTokenGeneration) {
        resetNativePluginTokenBroker();
      }
      throw error;
    })
    .finally(() => {
      if (nativePluginUserVerificationRequest?.promise === promise) {
        nativePluginUserVerificationRequest = null;
      }
    });
  nativePluginUserVerificationRequest = { uid: expectedUid, generation, promise };
  return promise;
}

type NativeRestLookupUser = {
  email?: string;
  emailVerified?: boolean;
  displayName?: string;
  photoUrl?: string;
  phoneNumber?: string;
  createdAt?: string;
  lastLoginAt?: string;
};

type NativePluginUser = {
  uid?: string;
  email?: string | null;
  displayName?: string | null;
  photoUrl?: string | null;
  emailVerified?: boolean;
  metadata?: {
    creationTime?: number;
    lastSignInTime?: number;
  };
};

type NativePluginSignInResult = {
  user?: NativePluginUser | null;
  credential?: {
    idToken?: string;
    accessToken?: string;
    authorizationCode?: string;
    nonce?: string;
    serverAuthCode?: string;
  } | null;
  additionalUserInfo?: {
    isNewUser?: boolean;
  } | null;
};

export function normalizeAuthEmail(email: string | null | undefined) {
  return String(email || '')
    .trim()
    .toLowerCase();
}

export function isValidAuthEmail(email: string | null | undefined) {
  const normalizedEmail = normalizeAuthEmail(email);
  const parts = normalizedEmail.split('@');
  if (parts.length !== 2) {
    return false;
  }

  const [localPart, domain] = parts;
  return Boolean(localPart && domain && domain.includes('.') && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail));
}

function requireValidAuthEmail(email: string | null | undefined) {
  const normalizedEmail = normalizeAuthEmail(email);
  if (!isValidAuthEmail(normalizedEmail)) {
    throw new Error('Enter a valid email address.');
  }
  return normalizedEmail;
}

function normalizeCode(code: string | null | undefined) {
  return String(code || '')
    .trim()
    .toUpperCase();
}

function withTimeout<T>(promise: Promise<T>, message: string, timeoutMs = authTimeoutMs): Promise<T> {
  let timeoutId: number | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timeoutId = window.setTimeout(() => {
      const error = new Error(message) as Error & { code?: string };
      error.code = 'auth/network-request-failed';
      reject(error);
    }, timeoutMs);
  });

  return Promise.race([promise, timeout]).finally(() => {
    if (timeoutId) {
      window.clearTimeout(timeoutId);
    }
  });
}

async function runBestEffortAuthCleanup(label: string, cleanup: () => Promise<unknown>) {
  try {
    await withTimeout(Promise.resolve().then(cleanup), `${label} timed out.`, signOutCleanupTimeoutMs);
  } catch (error) {
    logger.warn('Operation failed during sign-out.', { label, error });
  }
}

export function describeAuthError(error: any) {
  const code = error?.code || '';
  const message = `${code} ${error?.message || ''} ${error?.restCode || ''}`;

  if (
    (message.includes('requests-from-referer-') && message.includes('are-blocked')) ||
    message.includes('HTTP_REFERRER_BLOCKED') ||
    message.includes('API_KEY_HTTP_REFERRER_BLOCKED')
  ) {
    const origin = window.location.origin || window.location.href;
    if (origin.startsWith('capacitor://')) {
      return 'Firebase is blocking this app origin. Add capacitor://localhost to the web API key restrictions.';
    }
    return `Firebase is blocking this local origin (${origin}). Add it to the Firebase web API key restrictions.`;
  }

  if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') {
    return 'Email or password is incorrect.';
  }

  if (code === 'auth/invalid-email' || message.includes('auth/invalid-email') || message.includes('INVALID_EMAIL')) {
    return 'Enter a valid email address.';
  }

  if (code === 'auth/too-many-requests' || message.includes('TOO_MANY_ATTEMPTS_TRY_LATER')) {
    return 'Too many attempts. Wait a few minutes and try again.';
  }

  if (code === 'auth/network-request-failed') {
    const connectivity = classifyAuthConnectivity(error);
    if (connectivity === 'offline') {
      return 'This device is offline. Reconnect to the internet, then try again.';
    }
    if (connectivity === 'timeout') {
      return 'Sign-in services took too long to respond. Try again.';
    }
    return 'ALL PLAYS could not reach sign-in services. Check your connection and try again.';
  }

  if (code === 'auth/account-exists-with-different-credential') {
    return 'An account already exists for that email with a different sign-in method.';
  }

  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
    return 'Google sign-in was cancelled.';
  }

  return error?.message || 'Authentication failed.';
}

export function classifyAuthConnectivity(error: any, online = typeof navigator === 'undefined' ? undefined : navigator.onLine) {
  if (online === false) return 'offline';

  const diagnosticText = `${error?.code || ''} ${error?.message || ''} ${error?.name || ''}`.toLowerCase();
  if (diagnosticText.includes('timed out') || diagnosticText.includes('timeout') || diagnosticText.includes('aborterror')) {
    return 'timeout';
  }
  if (
    diagnosticText.includes('auth/network-request-failed') ||
    diagnosticText.includes('networkerror') ||
    diagnosticText.includes('failed to fetch')
  ) {
    return 'service-unreachable';
  }
  return 'unknown';
}

function getFirebaseAuthStorageKey() {
  const apiKey = auth.app?.options?.apiKey || '';
  const appName = auth.app?.name || '[DEFAULT]';
  return `firebase:authUser:${apiKey}:${appName}`;
}

function readNativeAuthSession(quiet = false): NativeAuthSession | null {
  try {
    const rawSession = window.localStorage?.getItem(nativeAuthSessionStorageKey);
    if (!rawSession) return null;
    const parsed = JSON.parse(rawSession) as Partial<VolatileNativeRestSession>;
    if (!parsed?.uid) return null;
    if (quiet && (('idToken' in parsed || 'refreshToken' in parsed) ||
      (parsed.provider !== 'rest' && parsed.provider !== 'native-plugin'))) return null;
    if (parsed.idToken && parsed.refreshToken) {
      packetEpoch++;
      volatileNativeRestSession = parsed as VolatileNativeRestSession;
      window.localStorage?.setItem(nativeAuthSessionStorageKey, JSON.stringify(sanitizeNativeAuthSession(parsed)));
      void clearFirebaseAuthStorageSession();
    }
    return sanitizeNativeAuthSession(parsed);
  } catch (error) {
    if (!quiet) logger.warn('Unable to read native auth fallback session.', { error });
    return null;
  }
}

function sanitizeNativeAuthSession(session: Partial<VolatileNativeRestSession>): NativeAuthSession {
  return {
    uid: normalizeNativeAuthUid(session.uid),
    email: String(session.email || ''),
    displayName: session.displayName || null,
    photoUrl: session.photoUrl || null,
    emailVerified: session.emailVerified === true,
    provider: session.provider === 'rest' ? 'rest' : 'native-plugin'
  };
}

function writeNativeAuthSession(session: NativeAuthSession | VolatileNativeRestSession) {
  try {
    window.localStorage?.setItem(nativeAuthSessionStorageKey, JSON.stringify(sanitizeNativeAuthSession(session)));
  } catch (error) {
    logger.warn('Unable to update native auth fallback session.', { error });
  }
}

function clearNativeAuthSession(preserveSignIn = false) {
  retirePacketSession(true, preserveSignIn);
  resetNativePluginTokenBroker();
  try {
    volatileNativeRestSession = null;
    window.localStorage?.removeItem(nativeAuthSessionStorageKey);
  } catch (error) {
    logger.warn('Unable to clear native auth fallback session.', { error });
  }
}

/**
 * Drop every persisted app-data cache entry (schedule summary, home dashboard,
 * fees, event details, etc.). Sign-out and account switches must call this so a
 * previous user's data is never served from localStorage on a shared device.
 */
function clearCachedUserData() {
  try {
    clearAppDataCache();
  } catch (error) {
    logger.warn('Unable to clear cached app data during auth change.', { error });
  }
}

async function clearFirebaseAuthStorageSession(check?: () => void) {
  if (!window.indexedDB) {
    return;
  }

  let database: IDBDatabase | null = null;
  try {
    database = await openFirebaseAuthStorage();
    check?.();
    await new Promise<void>((resolve, reject) => {
      const transaction = database?.transaction(firebaseAuthStorageStore, 'readwrite');
      if (!transaction) {
        resolve();
        return;
      }
      transaction.objectStore(firebaseAuthStorageStore).delete(getFirebaseAuthStorageKey());
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('Unable to clear auth storage.'));
      transaction.onabort = () => reject(transaction.error || new Error('Auth storage clear was aborted.'));
    });
  } catch (error) {
    logger.warn('Unable to clear Firebase auth storage session.', { error });
  } finally {
    database?.close();
  }
}

function openFirebaseAuthStorage(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) {
      reject(new Error('Auth storage is unavailable in this WebView.'));
      return;
    }

    const request = window.indexedDB.open(firebaseAuthStorageDb, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(firebaseAuthStorageStore)) {
        database.createObjectStore(firebaseAuthStorageStore, { keyPath: 'fbase_key' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Unable to open auth storage.'));
  });
}

async function guardedRefresh(session: VolatileNativeRestSession, requestUrl: string, op: PacketOperation) {
  op.pinCredential(() => volatileNativeRestSession === session);
  op.require(nonblank(session.refreshToken));
  const headers = await op.step(() => getGuardedPrimaryAppCheckHeaders(
    { 'Content-Type': 'application/x-www-form-urlencoded' }, requestUrl, op.check));
  const response = await op.step(() => fetch(requestUrl, {
    method: 'POST', headers, signal: op.signal, redirect: 'error',
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: session.refreshToken })
  }));
  op.check();
  if (!response.ok) throw Error('Packet refresh failed');
  const data = await op.step(() => response.json());
  op.check();
  const lifetime = data?.expires_in === undefined ? 3600 : data.expires_in;
  const expiry = Date.now() + Number(lifetime) * 1000;
  if (data?.user_id !== session.uid || !nonblank(data.id_token) ||
      (data.refresh_token !== undefined && !nonblank(data.refresh_token)) ||
      !['string', 'number'].includes(typeof lifetime) || !/^[0-9]+$/.test(String(lifetime)) ||
      Number(lifetime) <= 0 || !Number.isSafeInteger(expiry)) throw Error('Invalid packet session refresh');
  const next = { ...session, idToken: data.id_token, refreshToken: data.refresh_token ?? session.refreshToken,
    expirationTime: expiry - 30000 };
  op.check();
  op.require(volatileNativeRestSession === session);
  volatileNativeRestSession = session = next;
  writeNativeAuthSession(next);
  op.check();
  return next;
}

async function refreshNativeAuthSession(session: VolatileNativeRestSession, check?: () => void, op?: PacketOperation) {
  const apiKey = session.apiKey || auth.app?.options?.apiKey || '';
  if (!apiKey || !session.refreshToken) {
    throw new Error('Native auth refresh is unavailable.');
  }

  const requestUrl = `https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(apiKey)}`;
  if (op) return guardedRefresh(session, requestUrl, op);
  const headers = await getPrimaryAppCheckHeaders({ 'Content-Type': 'application/x-www-form-urlencoded' }, requestUrl);
  check?.();
  const response = await withTimeout(
    fetch(requestUrl, {
      method: 'POST',
      headers,
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: session.refreshToken
      })
    }),
    'Firebase Auth refresh timed out.'
  );
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload?.error?.message || 'Unable to refresh native auth session.');
  }

  const expiresInSeconds = Number.parseInt(payload.expires_in || '3600', 10);
  const nextSession: VolatileNativeRestSession = {
    ...session,
    uid: payload.user_id || session.uid,
    idToken: payload.id_token || session.idToken,
    refreshToken: payload.refresh_token || session.refreshToken,
    expirationTime: Date.now() + Math.max(expiresInSeconds - 30, 60) * 1000
  };
  check?.();
  if (check && (payload.user_id !== session.uid || typeof payload.id_token !== 'string' || !payload.id_token)) {
    throw Error('Invalid packet session refresh');
  }
  volatileNativeRestSession = nextSession;
  writeNativeAuthSession(nextSession);
  return nextSession;
}

async function getNativePluginToken(forceRefresh = false, expectedUid = '', check?: () => void) {
  if (!(Capacitor as any).isPluginAvailable?.('FirebaseAuthentication')) {
    throw new Error('Native Firebase auth is unavailable.');
  }

  const uid = expectedUid || readNativeAuthSession()?.uid || auth.currentUser?.uid || '';
  if (!uid) {
    throw new Error('Native Firebase auth has no signed-in user.');
  }
  await ensureNativePluginAuthStateListener();
  // Keep bounded packet work separate from shared token requests and their cache.
  if (check) {
    check();
    if (!nativePluginAuthStateListenerRegistration) throw Error('Unconfirmed native packet session');
    await verifyNativePluginUser(uid);
    check();
    const result = await FirebaseAuthentication.getIdToken({ forceRefresh });
    check();
    await verifyNativePluginUser(uid);
    check();
    return result.token;
  }
  try {
    await verifyNativePluginUser(uid);
  } catch (error) {
    if (!(error instanceof NativeUserVerificationInterrupted)) throw error;
    // The plugin may deliver its retained initial auth event after registering
    // the listener. Re-read the principal once before requesting any token.
    // Different users and a second event still fail closed; in-flight tokens
    // retain their stricter generation checks below.
    await verifyNativePluginUser(uid);
  }
  const now = Date.now();
  const cachedToken = nativePluginTokenCache;
  if (!forceRefresh && cachedToken && cachedToken.uid === uid && cachedToken.expiresAt > now) {
    return cachedToken.token;
  }
  const pendingTokenRequest = nativePluginTokenRequest;
  if (pendingTokenRequest && pendingTokenRequest.uid === uid && (!forceRefresh || pendingTokenRequest.forceRefresh)) {
    return pendingTokenRequest.promise;
  }

  const generation = nativePluginTokenGeneration;
  const sequence = ++nativePluginTokenSequence;
  const promise = FirebaseAuthentication.getIdToken({ forceRefresh })
    .then(async (result) => {
      if (generation !== nativePluginTokenGeneration) {
        throw new Error('Native Firebase auth session changed while loading a token.');
      }
      if (!result?.token) {
        throw new Error('Native Firebase auth did not return an ID token.');
      }
      // The plugin returns the current native user's token without a UID claim in
      // its response. Re-check the native principal before labeling or caching it.
      await verifyNativePluginUser(uid);
      if (generation !== nativePluginTokenGeneration) {
        throw new Error('Native Firebase auth session changed while loading a token.');
      }
      if (sequence === nativePluginTokenSequence) {
        nativePluginTokenCache = {
          uid,
          token: result.token,
          expiresAt: Date.now() + nativePluginTokenReuseMs
        };
      }
      return result.token;
    })
    .finally(() => {
      if (nativePluginTokenRequest?.promise === promise) {
        nativePluginTokenRequest = null;
      }
    });
  nativePluginTokenRequest = { uid, forceRefresh, generation, sequence, promise };
  return promise;
}

async function refreshNativePluginAuthSession(session: NativeAuthSession) {
  const currentUserResult = await FirebaseAuthentication.getCurrentUser().catch(() => ({ user: null }));
  const currentUser = currentUserResult?.user as NativePluginUser | null;
  if (!currentUser?.uid) {
    throw new Error('Native Firebase auth has no signed-in user.');
  }
  if (session.uid && currentUser.uid !== session.uid) {
    throw new Error('Native Firebase auth session does not match the saved app session.');
  }

  const nextSession: NativeAuthSession = {
    ...session,
    uid: currentUser.uid,
    email: currentUser.email || session.email || '',
    displayName: currentUser.displayName || session.displayName || null,
    photoUrl: currentUser.photoUrl || session.photoUrl || null,
    emailVerified: currentUser.emailVerified === true || session.emailVerified === true,
    provider: 'native-plugin'
  };
  writeNativeAuthSession(nextSession);
  return nextSession;
}

function getNativeAuthFallbackUser(): FirebaseUser | null {
  const session = readNativeAuthSession();
  if (!session?.uid || (session.provider !== 'native-plugin' && volatileNativeRestSession?.uid !== session.uid)) {
    return null;
  }

  return {
    uid: session.uid,
    email: session.email || '',
    emailVerified: session.emailVerified === true,
    displayName: session.displayName || session.email || '',
    photoURL: session.photoUrl || null,
    isNativeRestSession: true,
    async getIdToken(forceRefresh = false) {
      if (session.provider === 'native-plugin') {
        if (forceRefresh) await refreshNativePluginAuthSession(session);
        return getNativePluginToken(forceRefresh, session.uid);
      }
      let currentSession = volatileNativeRestSession;
      if (!currentSession) throw new Error('Legacy native auth session must be signed in again.');
      if (forceRefresh || Number(currentSession.expirationTime || 0) < Date.now() + 60000) {
        currentSession = await refreshNativeAuthSession(currentSession);
      }
      return currentSession.idToken;
    },
    async delete() {
      await deleteNativeAuthUser();
    }
  };
}

// One lazy SDK observer, independent of UI subscriptions and UID-based delivery.
let packetEpoch = 0;
let packetTransitions = 0;
let observedSdk: FirebaseUser | null | undefined;
let retiredSdk: WeakSet<FirebaseUser> | undefined;
let packetNativeRetired = false;

function retirePacketSession(retireNative = false, preserveSignIn = false) {
  // A cleanup attempt does not make the same SDK principal a fresh sign-in.
  packetEpoch++;
  if (retireNative) {
    packetNativeRetired = true;
    if (!preserveSignIn) activeNativeSignIn = null;
  }
  if (auth.currentUser) (retiredSdk ??= new WeakSet()).add(auth.currentUser);
}

function signOutWebAuth(authInstance: typeof auth) {
  retirePacketSession();
  packetTransitions++;
  return (async () => firebaseSignOut(authInstance))().finally(endPacketTransition);
}

function endPacketTransition() {
  packetTransitions--;
}

function trackPacketUser(user: FirebaseUser | null) {
  if (observedSdk !== user) packetEpoch++;
  observedSdk = user;
}

export function capturePacketSession(uid: string) {
  if (!normalizeNativeAuthUid(uid) || uid.trim() !== uid || uid.includes('/') || uid === '.' || uid === '..') {
    throw Error('Invalid packet account');
  }
  if (observedSdk === undefined) onAuthStateChanged(auth, trackPacketUser);
  const sdk: FirebaseUser | null = auth.currentUser;
  trackPacketUser(sdk);
  const native = isNativeRuntime() ? readNativeAuthSession() : null;
  const session = Object.freeze({ uid, sdk, provider: native?.provider, epoch: packetEpoch, generation: nativePluginTokenGeneration });
  assertPacketSession(session);
  if (native?.provider === 'native-plugin') void ensureNativePluginAuthStateListener();
  return session;
}

export type PacketSession = ReturnType<typeof capturePacketSession>;

export function assertPacketSession(s: PacketSession, requireSdk = false, quiet = false) {
  const device = isNativeRuntime();
  const native = device ? readNativeAuthSession(quiet) : null;
  if (quiet && device && !native) throw Error('Packet session changed');
  if (!quiet) trackPacketUser(auth.currentUser);
  const retired = (s.sdk && retiredSdk?.has(s.sdk)) || (native && packetNativeRetired);
  if (packetTransitions || activeNativeSignIn || retired || packetEpoch !== s.epoch || nativePluginTokenGeneration !== s.generation ||
      s.sdk !== auth.currentUser || (s.sdk ? s.sdk.uid !== s.uid : requireSdk || !native) ||
      native?.provider !== s.provider || (native && native.uid !== s.uid) ||
      (s.provider === 'rest' && volatileNativeRestSession?.uid !== s.uid)) {
    throw Error('Packet session changed');
  }
}

function nonblank(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}

async function guardedToken(s: PacketSession, force: boolean, op: PacketOperation) {
  op.require(s === op.original);
  op.check();
  let token: unknown;
  if (!s.provider) {
    token = await op.step(() => s.sdk!.getIdToken!(force), true);
  } else if (s.provider === 'native-plugin') {
    const ready = nativePluginAuthStateListenerRegistration;
    op.pinCredential(() => !!ready && ready === nativePluginAuthStateListenerRegistration &&
      Capacitor.isPluginAvailable('FirebaseAuthentication'));
    await op.step(() => ready!);
    const verify = async () => {
      const result = await op.step(() => FirebaseAuthentication.getCurrentUser());
      op.check();
      op.require(normalizeNativeAuthUid(result?.user?.uid) === s.uid);
    };
    await verify();
    const result = await op.step(() => FirebaseAuthentication.getIdToken({ forceRefresh: force }));
    await verify();
    token = result?.token;
  } else {
    const current = volatileNativeRestSession!;
    if (!force && current.expirationTime > Date.now() + 60000) {
      op.pinCredential(() => volatileNativeRestSession === current);
      token = current.idToken;
    } else token = (await refreshNativeAuthSession(current, op.check, op)).idToken;
  }
  op.check();
  if (!nonblank(token)) throw Error('Missing packet token');
  return token;
}

export async function packetToken(s: PacketSession, force: boolean, deadline: () => void, op?: PacketOperation) {
  if (op) return op.step(() => guardedToken(s, force, op));
  const check = () => {
    assertPacketSession(s);
    deadline();
  };
  check();
  try {
    if (s.provider === 'native-plugin') return await getNativePluginToken(force, s.uid, check);
    if (!s.provider) return await s.sdk?.getIdToken?.(force);
    const current = volatileNativeRestSession!;
    if (!force && current.expirationTime > Date.now() + 60000) return current.idToken;
    return (await refreshNativeAuthSession(current, check)).idToken;
  } finally {
    check();
  }
}

export async function getNativeAuthIdToken(forceRefresh = false): Promise<string | null> {
  const webUser = auth.currentUser;
  if (!isNativeRuntime() && webUser?.getIdToken) {
    return webUser.getIdToken(forceRefresh);
  }

  const fallbackUser = getNativeAuthFallbackUser();
  if (fallbackUser?.getIdToken) {
    return fallbackUser.getIdToken(forceRefresh);
  }

  return webUser?.getIdToken ? webUser.getIdToken(forceRefresh) : null;
}

export function getNativeAuthUserId(): string | null {
  if (isNativeRuntime()) {
    return getNativeAuthFallbackUser()?.uid || auth.currentUser?.uid || null;
  }
  return auth.currentUser?.uid || null;
}

function normalizeNativeAuthUid(value: unknown) {
  if (typeof value !== 'string') return '';
  if (!value || value.length > 128) return '';
  return value;
}

export async function ensureNativeWebViewAuthSession(expectedUid = getNativeAuthUserId()): Promise<FirebaseUser | null> {
  if (!isNativeRuntime()) return auth.currentUser || null;

  const uid = normalizeNativeAuthUid(expectedUid);
  if (!uid) return null;
  if (packetNativeRetired && activeNativeSignIn?.uid !== uid) {
    throw new Error('Native sign-in is no longer current.');
  }
  if (!packetTransitions && auth.currentUser?.uid === uid && !retiredSdk?.has(auth.currentUser)) {
    return auth.currentUser;
  }

  const generation = nativeWebAuthBridgeGeneration;
  const pendingRequest = nativeWebAuthBridgeRequest;
  if (pendingRequest?.uid === uid && pendingRequest.generation === generation) {
    return pendingRequest.promise;
  }

  const promise = (async () => {
    const idToken = await getNativeAuthIdToken(true);
    if (!idToken || generation !== nativeWebAuthBridgeGeneration || getNativeAuthUserId() !== uid) {
      throw new Error('Native authentication changed while preparing the WebView session.');
    }

    let result: { customToken?: unknown } | undefined;
    for (let attempt = 1; attempt <= nativeWebAuthBridgeMaxAttempts; attempt += 1) {
      try {
        result = await callNativeFirebaseFunctionWithAuth<{ customToken?: unknown }>(
          'createNativeWebAuthToken',
          {},
          {
            projectId: String(auth.app?.options?.projectId || ''),
            idToken
          },
          {
            timeoutMs: nativeWebAuthBridgeTimeoutMs,
            errorLabel: 'Native WebView authentication'
          }
        );
        break;
      } catch (error) {
        if (attempt === nativeWebAuthBridgeMaxAttempts || classifyAuthConnectivity(error) !== 'timeout') {
          throw error;
        }
      }
    }
    const customToken = typeof result?.customToken === 'string' ? result.customToken.trim() : '';
    if (!customToken) {
      throw new Error('Native WebView authentication response is invalid.');
    }
    const check = () => {
      if (generation !== nativeWebAuthBridgeGeneration || getNativeAuthFallbackUser()?.uid !== uid) {
        throw new Error('Native authentication changed while applying the WebView session.');
      }
    };
    check();
    const user = await withNativeWebViewUser(customToken, (stagedUser: FirebaseUser) =>
      publishNativeWebViewUser(stagedUser, uid, check)
    );
    check();
    return user;
  })().finally(() => {
    if (nativeWebAuthBridgeRequest?.promise === promise) {
      nativeWebAuthBridgeRequest = null;
    }
  });

  nativeWebAuthBridgeRequest = { uid, generation, promise };
  return promise;
}

function publishNativeWebViewUser(stagedUser: FirebaseUser, uid: string, check: () => void) {
  // Serialize only the local SDK commit, not network exchanges. A newer
  // confirmed sign-in can complete even if a superseded exchange is pending.
  const result = nativeWebAuthPublication.then(async () => {
    check();
    if (stagedUser?.uid !== uid) {
      throw new Error('Native WebView authentication did not match the current account.');
    }

    if (auth.currentUser && auth.currentUser.uid !== uid) {
      await signOutWebAuth(auth);
      check();
    }

    let candidate: FirebaseUser | null = null;
    const unsubscribe = beforeAuthStateChanged(auth, (user: FirebaseUser | null) => {
      if (!user) return; // Never block sign-out.
      check();
      candidate = user;
    });
    packetTransitions++;
    try {
      await updateCurrentUser(auth, stagedUser);
      check();
      if (!candidate || auth.currentUser !== candidate) throw new Error('WebView session was not confirmed.');
      return candidate;
    } catch (error) {
      // If retirement raced the local SDK commit, retire only our own SDK
      // object. Even if sign-out fails, it cannot back a new packet session.
      if (candidate && auth.currentUser === candidate) {
        await runBestEffortAuthCleanup('Unconfirmed WebView session cleanup', () => signOutWebAuth(auth));
      }
      throw error;
    } finally {
      unsubscribe();
      endPacketTransition();
    }
  });
  nativeWebAuthPublication = result.then(() => undefined, () => undefined);
  return result;
}

async function getNativeAccessCodeValidationOptions(result: UserCredential) {
  if (!result.nativeRest || auth.currentUser) {
    return undefined;
  }

  const nativeAuthToken = await getNativeAuthIdToken().catch((error: unknown) => {
    logger.warn('Unable to attach native auth token for access code validation.', { error });
    return null;
  });
  return nativeAuthToken ? { nativeAuthToken } : undefined;
}

type FriendInviteRedeemer = {
  redeemFriendInvite: (userId: string, code: string, email?: string | null) => Promise<unknown>;
};

async function postNativeFriendInviteRedemption(userId: string, code: string) {
  if (getNativeAuthUserId() !== userId) {
    throw new Error('Unable to redeem friend invite.');
  }

  const idToken = await getNativeAuthIdToken(true).catch(() => null);
  const projectId = String(auth.app?.options?.projectId || '').trim();
  if (!idToken || !projectId) {
    throw new Error('Unable to redeem friend invite.');
  }

  const requestUrl = `https://us-central1-${projectId}.cloudfunctions.net/redeemFriendInvite`;
  const response = await fetch(requestUrl, {
    method: 'POST',
    headers: await getPrimaryAppCheckHeaders(
      {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json'
      },
      requestUrl
    ),
    body: JSON.stringify({ data: { code } })
  });
  const payload = await response.json().catch(() => ({}));
  const result = payload?.result ?? payload?.data;
  if (!response.ok || payload?.error || result?.success !== true) {
    throw new Error('Unable to redeem friend invite.');
  }
  return result;
}

async function redeemFriendInviteForCurrentSession(dbModule: FriendInviteRedeemer, userId: string, code: string, email?: string | null) {
  const normalizedCode = normalizeCode(code);
  if (isNativeRuntime()) {
    await FirebaseAuthentication.reload();
  }
  const currentUser = isNativeRuntime()
    ? (await FirebaseAuthentication.getCurrentUser().catch(() => ({ user: null }))).user
    : getCurrentFirebaseUser();
  if (currentUser?.uid === userId && currentUser.emailVerified === false && !currentUser.phoneNumber) {
    throw Object.assign(new Error('Verify your email before accepting this friend invite.'), {
      details: { reason: 'email-verification-required', inviteType: 'friend' }
    });
  }
  if (!isNativeRuntime()) {
    return dbModule.redeemFriendInvite(userId, normalizedCode, email);
  }
  return postNativeFriendInviteRedemption(userId, normalizedCode);
}

function nativeMetadataToAuthMetadata(metadata: NativePluginUser['metadata'] = {}) {
  const creationTime = metadata.creationTime ? new Date(metadata.creationTime).toISOString() : undefined;
  const lastSignInTime = metadata.lastSignInTime ? new Date(metadata.lastSignInTime).toISOString() : undefined;
  return {
    creationTime,
    lastSignInTime
  };
}

async function persistNativePluginAuthSession(signIn: () => Promise<NativePluginSignInResult>): Promise<FirebaseUser> {
  const attempt: NativeSignInAttempt = {
    preparing: true,
    previousUid: normalizeNativeAuthUid(readNativeAuthSession()?.uid || auth.currentUser?.uid)
  };
  activeNativeSignIn = attempt;
  resetNativePluginTokenBroker();
  packetEpoch++;
  try {
    await prepareNativePluginSignIn();
    if (activeNativeSignIn !== attempt) throw new Error('Native sign-in changed. Please sign in again.');
    attempt.preparing = false;
    return await establishNativeSession(await signIn(), attempt);
  } finally {
    if (activeNativeSignIn === attempt) activeNativeSignIn = null;
  }
}

async function establishNativeSession(nativeResult: NativePluginSignInResult, attempt: NativeSignInAttempt): Promise<FirebaseUser> {
  const check = () => {
    if (activeNativeSignIn !== attempt) throw new Error('Native sign-in changed. Please sign in again.');
  };
  check();
  const currentUserResult = await FirebaseAuthentication.getCurrentUser().catch(() => ({ user: null }));
  check();
  const pluginUser = nativeResult.user || (currentUserResult?.user as NativePluginUser | null);
  if (!pluginUser?.uid) {
    throw new Error('Native Firebase sign-in did not return a user.');
  }
  attempt.uid = pluginUser.uid;
  const previousUid = auth.currentUser?.uid || readNativeAuthSession()?.uid || null;
  if (previousUid && previousUid !== pluginUser.uid) {
    resetNativePluginTokenBroker();
    clearCachedUserData();
  }

  const idToken = await getNativePluginToken(true, pluginUser.uid);
  check();
  const lookupPayload = (await callFirebaseAuthRest('accounts:lookup', {
    idToken
  }).catch((error) => {
    logger.warn('Unable to load native Firebase auth profile.', { error });
    return {};
  })) as { users?: NativeRestLookupUser[] };
  const lookupUser = Array.isArray(lookupPayload.users) ? lookupPayload.users[0] || {} : {};
  const email = pluginUser.email || lookupUser.email || '';
  const displayName = pluginUser.displayName || lookupUser.displayName || null;
  const photoUrl = pluginUser.photoUrl || lookupUser.photoUrl || null;
  const metadata = nativeMetadataToAuthMetadata(pluginUser.metadata);
  const isNewUser = nativeResult.additionalUserInfo?.isNewUser === true;

  check();
  await clearFirebaseAuthStorageSession(check);
  check();
  writeNativeAuthSession({
    uid: pluginUser.uid,
    email,
    displayName,
    photoUrl,
    emailVerified: pluginUser.emailVerified === true || lookupUser.emailVerified === true,
    provider: 'native-plugin'
  });
  let bridgedUser: FirebaseUser | null;
  try {
    bridgedUser = await ensureNativeWebViewAuthSession(pluginUser.uid);
  } catch (error) {
    check();
    clearNativeAuthSession();
    clearCachedUserData();
    await Promise.allSettled([FirebaseAuthentication.signOut(), signOutWebAuth(auth)]);
    logger.warn('Unable to finish native WebView authentication.', { error });
    throw new Error('Unable to finish signing in. Check the connection and try again.');
  }

  check();
  if (bridgedUser) retiredSdk?.delete(bridgedUser);
  packetNativeRetired = false;
  return {
    uid: pluginUser.uid,
    email,
    emailVerified: pluginUser.emailVerified === true || lookupUser.emailVerified === true,
    displayName,
    photoURL: photoUrl,
    metadata: {
      creationTime: isNewUser ? `${Date.now()}` : metadata.creationTime || lookupUser.createdAt,
      lastSignInTime: metadata.lastSignInTime || lookupUser.lastLoginAt || `${Date.now()}`
    },
    isNativeRestSession: true,
    isNewUser,
    async getIdToken(forceRefresh = false) {
      if (forceRefresh) {
        await refreshNativePluginAuthSession(
          readNativeAuthSession() || {
            uid: pluginUser.uid || '',
            email,
            provider: 'native-plugin'
          }
        );
      }
      return getNativePluginToken(forceRefresh, pluginUser.uid || '');
    },
    async delete() {
      await deleteNativeAuthUser();
    }
  };
}

function createRestAuthError(payload: any, fallbackMessage = 'Authentication failed.') {
  const restCode = payload?.error?.message || '';
  const error = new Error(fallbackMessage || restCode || 'Authentication failed.') as Error & { code?: string; restCode?: string };
  error.restCode = restCode;
  if (restCode === 'EMAIL_NOT_FOUND' || restCode === 'INVALID_PASSWORD' || restCode === 'INVALID_LOGIN_CREDENTIALS') {
    error.code = 'auth/invalid-credential';
  } else if (restCode === 'TOO_MANY_ATTEMPTS_TRY_LATER') {
    error.code = 'auth/too-many-requests';
  } else if (restCode.includes('REFERER') || restCode.includes('REFERRER')) {
    error.code = 'auth/requests-from-referer-are-blocked';
  } else {
    error.code = 'auth/network-request-failed';
  }
  return error;
}

async function callFirebaseAuthRest(endpoint: string, payload: Record<string, unknown>) {
  const apiKey = auth.app?.options?.apiKey;
  if (!apiKey) {
    throw new Error('Firebase API key is missing.');
  }

  const requestUrl = `https://identitytoolkit.googleapis.com/v1/${endpoint}?key=${encodeURIComponent(apiKey)}`;
  const response = await withTimeout(
    fetch(requestUrl, {
      method: 'POST',
      headers: await getPrimaryAppCheckHeaders(
        {
          'Content-Type': 'application/json'
        },
        requestUrl
      ),
      body: JSON.stringify(payload)
    }),
    'Firebase Auth request timed out.'
  );
  const responsePayload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw createRestAuthError(responsePayload);
  }
  return responsePayload;
}

async function deleteNativeAuthUser() {
  retirePacketSession(true);
  const session = readNativeAuthSession();
  if (!session?.uid) {
    clearNativeAuthSession();
    await clearFirebaseAuthStorageSession();
    return;
  }

  try {
    if (session.provider === 'native-plugin' && (Capacitor as any).isPluginAvailable?.('FirebaseAuthentication')) {
      await FirebaseAuthentication.deleteUser();
    } else if (volatileNativeRestSession?.idToken) {
      await callFirebaseAuthRest('accounts:delete', {
        idToken: volatileNativeRestSession.idToken
      });
    } else {
      throw new Error('Legacy native auth session must be signed in again.');
    }
  } finally {
    clearNativeAuthSession();
    await clearFirebaseAuthStorageSession();
  }
}

function getNativeGoogleSignInOptions() {
  const options: {
    skipNativeAuth: boolean;
    useCredentialManager?: boolean;
  } = {
    skipNativeAuth: false
  };

  if (Capacitor.getPlatform?.() === 'android') {
    options.useCredentialManager = false;
  }

  return options;
}

function isNewFirebaseUser(user: FirebaseUser) {
  if (typeof user.isNewUser === 'boolean') {
    return user.isNewUser;
  }
  return Boolean(user.metadata?.creationTime && user.metadata.creationTime === user.metadata.lastSignInTime);
}

function rolesFromProfile(profile: Record<string, unknown> = {}): UserRole[] {
  const roleSet = new Set<UserRole>();
  const storedRoles = Array.isArray(profile.roles) ? profile.roles : [];

  storedRoles.forEach((role) => {
    if (role === 'parent' || role === 'coach' || role === 'admin' || role === 'platformAdmin') {
      roleSet.add(role);
    }
  });

  if (
    (Array.isArray(profile.parentOf) && profile.parentOf.length > 0) ||
    (Array.isArray(profile.parentTeamIds) && profile.parentTeamIds.length > 0) ||
    (Array.isArray(profile.parentPlayerKeys) && profile.parentPlayerKeys.length > 0)
  ) {
    roleSet.add('parent');
  }

  if (Array.isArray(profile.coachOf) && profile.coachOf.length > 0) {
    roleSet.add('coach');
  }

  if (profile.isAdmin === true) {
    roleSet.add('admin');
  }

  if (profile.isPlatformAdmin === true || profile.platformAdmin === true) {
    roleSet.add('platformAdmin');
  }

  if (!roleSet.size) {
    roleSet.add('parent');
  }

  return [...roleSet];
}

function toAuthUser(user: FirebaseUser, profile: Record<string, unknown>): AuthUser {
  // AuthUser.email is an authorization input throughout the app. Never fill
  // it from a mutable profile document when Firebase Auth has no email.
  const email = String(user.email || '');
  const displayName = String(user.displayName || profile.fullName || profile.displayName || email || 'ALL PLAYS User');
  const coachOf = Array.isArray(profile.coachOf) ? profile.coachOf.filter((teamId): teamId is string => typeof teamId === 'string') : [];

  return {
    uid: user.uid,
    email,
    displayName,
    photoUrl: typeof user.photoURL === 'string' ? user.photoURL : typeof profile.photoUrl === 'string' ? profile.photoUrl : undefined,
    emailVerified: user.emailVerified === true,
    roles: rolesFromProfile(profile),
    parentOf: Array.isArray(profile.parentOf) ? (profile.parentOf as Array<Record<string, unknown>>) : [],
    parentTeamIds: Array.isArray(profile.parentTeamIds)
      ? profile.parentTeamIds.filter((teamId): teamId is string => typeof teamId === 'string')
      : [],
    parentPlayerKeys: Array.isArray(profile.parentPlayerKeys)
      ? profile.parentPlayerKeys.filter((playerKey): playerKey is string => typeof playerKey === 'string')
      : [],
    coachOf,
    isAdmin: profile.isAdmin === true,
    teamMediaUploadTeamIds: Array.isArray(profile.teamMediaUploadTeamIds)
      ? profile.teamMediaUploadTeamIds.filter((teamId): teamId is string => typeof teamId === 'string')
      : undefined,
    mediaUploadTeamIds: Array.isArray(profile.mediaUploadTeamIds)
      ? profile.mediaUploadTeamIds.filter((teamId): teamId is string => typeof teamId === 'string')
      : undefined
  };
}

async function cleanupFailedNewUser(user: FirebaseUser | null, context: string, options: { activationCode?: string | null } = {}) {
  retirePacketSession(isNativeRuntime());
  const activationCode = normalizeCode(options.activationCode);
  if (user?.uid && activationCode) {
    try {
      const dbModule = await loadLegacyAuthDb();
      if (typeof dbModule.rollbackParentInviteRedemption === 'function') {
        await dbModule.rollbackParentInviteRedemption(user.uid, activationCode);
      }
    } catch (rollbackError) {
      logger.error('Error rolling back invite redemption after auth operation.', { context, error: rollbackError });
    }
  }

  if (user?.delete) {
    try {
      await user.delete();
    } catch (deleteError) {
      logger.error('Error deleting user after auth operation.', { context, error: deleteError });
    }
  }

  try {
    await signOutWebAuth(auth);
  } catch (signOutError) {
    logger.error('Error signing out after auth operation.', { context, error: signOutError });
  }
}

export async function hydrateFirebaseUser(user: FirebaseUser, options: HydrateFirebaseUserOptions = {}): Promise<HydratedUser> {
  let profile: Record<string, unknown> = {};
  let profileHydration: ProfileHydrationStatus = 'success';
  let parentLinkStatus: ParentLinkStatus = 'pending';
  let profileServerConfirmed = false;
  const dbModulePromise = loadLegacyAuthDb();
  let membershipRequestsResult: PromiseSettledResult<AuthReadResult<unknown[]>> | undefined;
  let ownedTeamsResult: PromiseSettledResult<Array<Record<string, unknown>>> | undefined;
  const membershipRequestsTask = readMyParentMembershipRequests(user.uid)
    .then(
      (value): PromiseSettledResult<AuthReadResult<unknown[]>> => ({ status: 'fulfilled', value }),
      (reason): PromiseSettledResult<AuthReadResult<unknown[]>> => ({ status: 'rejected', reason })
    )
    .then((result) => {
      membershipRequestsResult = result;
      return result;
    });
  const ownedTeamsTask = dbModulePromise
    .then((dbModule) => dbModule.getUserTeams(user.uid))
    .then(
      (value): PromiseSettledResult<Array<Record<string, unknown>>> => ({ status: 'fulfilled', value }),
      (reason): PromiseSettledResult<Array<Record<string, unknown>>> => ({ status: 'rejected', reason })
    )
    .then((result) => {
      ownedTeamsResult = result;
      return result;
    });
  let accessEnrichmentTimer: number | undefined;
  const accessEnrichmentDeadline = Promise.race([
    Promise.all([membershipRequestsTask, ownedTeamsTask]),
    new Promise<void>((resolve) => {
      accessEnrichmentTimer = window.setTimeout(resolve, accessEnrichmentTimeoutMs);
    })
  ]).finally(() => {
    if (accessEnrichmentTimer !== undefined) window.clearTimeout(accessEnrichmentTimer);
  });

  try {
    const profileResult = await raceFirstSuccessfulRead({
      primary: () => readUserProfile(user.uid),
      fallback: async () => ({
        value: await loadAuthProfileViaRest({ auth, user, timeoutMs: profileHydrationTimeoutMs }),
        serverConfirmed: true
      }),
      label: 'Profile load',
      fallbackDelayMs: profileRestHedgeDelayMs,
      primaryTimeoutMs: profileHydrationTimeoutMs
    });
    profile = profileResult.value.value || {};
    profileServerConfirmed = profileResult.value.serverConfirmed;
    if (profileResult.source === 'fallback') {
      logger.warn('Loaded profile through authenticated REST after the SDK read was slow.', {
        error: profileResult.primaryError || new Error('Profile SDK read exceeded the REST hedge delay.')
      });
    }
  } catch (error) {
    logger.warn('Failed to load profile; continuing with auth identity.', { error });
    profileHydration = 'fallback';
    profile = {
      email: user.email || ''
    };
  }

  // Membership repair and ownerId discovery are authoritative access reads.
  // Give them a bounded opportunity to enrich this hydration result so
  // one-shot route consumers receive delayed successes without an unbounded
  // signed-in shell wait.
  await accessEnrichmentDeadline;

  const syncApprovedMemberships = async (result: PromiseSettledResult<AuthReadResult<unknown[]>>): Promise<void> => {
    try {
      if (result.status === 'rejected') throw result.reason;
      const { mergeApprovedParentMembershipRequests } = await loadLegacyParentMembershipUtils();
      const parentRequestSync = mergeApprovedParentMembershipRequests(profile, result.value.value);
      // Neither a cache hit nor an optimistic local write proves a link is absent.
      const canConfirmEmpty = profileServerConfirmed && result.value.serverConfirmed;
      parentLinkStatus = canConfirmEmpty || parentRequestSync.changed ? 'ready' : 'failed';
      if (!parentRequestSync.changed) return;
      Object.assign(profile, parentRequestSync.userUpdate);
      const persistence = dbModulePromise
        .then((dbModule) => dbModule.updateUserProfile(user.uid, parentRequestSync.userUpdate))
        .catch((error) => logger.warn('Failed to persist approved parent membership sync.', { error }));
      void persistence;
    } catch (error) {
      parentLinkStatus = 'failed';
      logger.warn('Failed to sync approved parent membership requests.', { error });
    }
  };

  const mergeOwnedTeams = (result: PromiseSettledResult<Array<Record<string, unknown>>>): boolean => {
    try {
      if (result.status === 'rejected') throw result.reason;
      const previousCoachOf = Array.isArray(profile.coachOf)
        ? profile.coachOf.filter((teamId): teamId is string => typeof teamId === 'string')
        : [];
      const coachOf = mergeOwnedTeamIds(previousCoachOf, result.value);
      if (coachOf.length === previousCoachOf.length && coachOf.every((teamId, index) => teamId === previousCoachOf[index])) {
        return false;
      }
      profile.coachOf = coachOf;
      return true;
    } catch (error) {
      logger.warn('Failed to load owned teams.', { error });
      return false;
    }
  };

  if (membershipRequestsResult) {
    await syncApprovedMemberships(membershipRequestsResult);
  }

  if (ownedTeamsResult) {
    mergeOwnedTeams(ownedTeamsResult);
  }

  const hydrated = {
    user: toAuthUser(user, profile),
    profile,
    profileHydration,
    parentLinkStatus
  };

  const publishAccessEnrichment = () => {
    const enrichedUser = toAuthUser(user, profile);
    const callback = options.onAccessEnriched ?? options.onAccessEnrichment;
    if (!callback) return;
    try {
      callback({
        user: enrichedUser,
        profile: { ...profile },
        profileHydration,
        parentLinkStatus
      });
    } catch (error) {
      logger.warn('Failed to publish late auth access enrichment.', { error });
    }
  };

  if (!membershipRequestsResult) {
    void membershipRequestsTask.then(async (result) => {
      await syncApprovedMemberships(result);
      publishAccessEnrichment();
    });
  }
  if (!ownedTeamsResult) {
    void ownedTeamsTask.then((result) => {
      if (mergeOwnedTeams(result)) publishAccessEnrichment();
    });
  }

  return hydrated;
}

export function observeFirebaseUser(callback: (user: FirebaseUser | null) => void) {
  const nativeRuntime = isNativeRuntime();
  let lastObservedUid: string | null | undefined;
  let lastEmissionSource: 'native-fallback' | 'web-sdk' | undefined;
  let disposed = false;
  let webAuthUserObserved = false;
  let fallbackEmitted = false;
  let bridgedUidEmittedBeforeObserver: string | null = null;
  let bootstrapRequest: Promise<void> | null = null;
  let bridgeRetryTimeoutId: number | undefined;
  let bridgeRetryAttempt = 0;

  const emit = (user: FirebaseUser | null, source: 'native-fallback' | 'web-sdk' = 'web-sdk') => {
    if (disposed) return;
    const nextUid = user?.uid ?? null;
    const isFallbackToWebSdkTransition = Boolean(
      user && lastObservedUid === nextUid && lastEmissionSource === 'native-fallback' && source === 'web-sdk'
    );
    if (lastObservedUid === nextUid && !isFallbackToWebSdkTransition) return;
    // When the signed-in account changes (including sign-out), purge any cached
    // app data so the incoming user can never read the previous user's data.
    if (lastObservedUid !== undefined && lastObservedUid !== nextUid) {
      clearCachedUserData();
    }
    lastObservedUid = nextUid;
    lastEmissionSource = source;
    callback(user);
  };

  const emitNativeFallback = (fallbackUser = getNativeAuthFallbackUser()) => {
    if (webAuthUserObserved || fallbackEmitted) return;
    fallbackEmitted = true;
    emit(fallbackUser, 'native-fallback');
  };

  const clearBridgeRetry = () => {
    if (bridgeRetryTimeoutId !== undefined) {
      window.clearTimeout(bridgeRetryTimeoutId);
      bridgeRetryTimeoutId = undefined;
    }
  };

  function scheduleBridgeRetry() {
    if (
      disposed ||
      webAuthUserObserved ||
      bootstrapRequest ||
      bridgeRetryTimeoutId !== undefined ||
      !getNativeAuthFallbackUser()?.uid ||
      (typeof navigator !== 'undefined' && navigator.onLine === false)
    ) {
      return;
    }

    const delayMs = Math.min(nativeWebAuthBridgeRetryBaseMs * 2 ** bridgeRetryAttempt, nativeWebAuthBridgeRetryMaxMs);
    bridgeRetryAttempt += 1;
    bridgeRetryTimeoutId = window.setTimeout(() => {
      bridgeRetryTimeoutId = undefined;
      bootstrapNativeWebAuth();
    }, delayMs);
  }

  function bootstrapNativeWebAuth() {
    const fallbackUser = getNativeAuthFallbackUser();
    if (!fallbackUser?.uid) {
      emitNativeFallback(null);
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      emitNativeFallback(fallbackUser);
      return;
    }
    if (bootstrapRequest) return;

    let shouldRetryBridge = false;
    bootstrapRequest = ensureNativeWebViewAuthSession(fallbackUser.uid)
      .then((bridgedUser) => {
        clearBridgeRetry();
        bridgeRetryAttempt = 0;
        // SDK publication normally reaches the observer first. This
        // keeps bootstrap deterministic in tests and unusual WebView runtimes.
        if (!webAuthUserObserved) {
          const bootstrapUser = bridgedUser || fallbackUser;
          bridgedUidEmittedBeforeObserver = bootstrapUser.uid;
          emit(bootstrapUser, 'web-sdk');
        }
      })
      .catch((error) => {
        logger.warn('Unable to authenticate the WebView Firebase session.', { error });
        const currentFallback = packetNativeRetired ? null : getNativeAuthFallbackUser();
        emitNativeFallback(currentFallback);
        shouldRetryBridge = Boolean(currentFallback);
      })
      .finally(() => {
        bootstrapRequest = null;
        if (shouldRetryBridge && !webAuthUserObserved) {
          scheduleBridgeRetry();
        }
      });
  }

  const handleOnline = () => {
    if (disposed || webAuthUserObserved || !getNativeAuthFallbackUser()?.uid) return;
    clearBridgeRetry();
    bridgeRetryAttempt = 0;
    bootstrapNativeWebAuth();
  };

  if (nativeRuntime) {
    window.addEventListener('online', handleOnline);
  }

  const unsubscribe = onAuthStateChanged(auth, (user: FirebaseUser | null) => {
    if (!nativeRuntime) {
      emit(user);
      return;
    }

    const fallbackUser = getNativeAuthFallbackUser();
    if (user) {
      if (!fallbackUser?.uid || user.uid !== fallbackUser.uid) {
        webAuthUserObserved = false;
        fallbackEmitted = false;
        bridgedUidEmittedBeforeObserver = null;
        void signOutWebAuth(auth).finally(bootstrapNativeWebAuth);
        return;
      }
      webAuthUserObserved = true;
      fallbackEmitted = false;
      clearBridgeRetry();
      bridgeRetryAttempt = 0;
      // SDK publication may resolve just before Firebase dispatches its
      // observer. The bootstrap path already exposed this exact principal, so
      // suppress the one redundant callback that would otherwise hydrate and
      // load Home twice on native startup.
      if (bridgedUidEmittedBeforeObserver === user.uid) {
        bridgedUidEmittedBeforeObserver = null;
        return;
      }
      emit(user);
      return;
    }

    webAuthUserObserved = false;
    fallbackEmitted = false;
    bridgedUidEmittedBeforeObserver = null;
    bootstrapNativeWebAuth();
  });

  return () => {
    disposed = true;
    clearBridgeRetry();
    if (nativeRuntime) {
      window.removeEventListener('online', handleOnline);
    }
    unsubscribe();
  };
}

export function getCurrentFirebaseUser(): FirebaseUser | null {
  return auth.currentUser || null;
}

export async function signInWithEmail(email: string, password: string) {
  const normalizedEmail = requireValidAuthEmail(email);
  const { updateUserProfile } = await loadLegacyAuthDb();

  if (isNativeRuntime()) {
    if (!(Capacitor as any).isPluginAvailable?.('FirebaseAuthentication')) {
      throw new Error('Native Firebase auth is unavailable.');
    }
    const user = await persistNativePluginAuthSession(() =>
      withTimeout(
        FirebaseAuthentication.signInWithEmailAndPassword({
          email: normalizedEmail,
          password
        }) as Promise<NativePluginSignInResult>,
        'Firebase sign-in timed out.'
      )
    );
    updateUserProfile(user.uid, {
      email: normalizedEmail,
      lastLogin: new Date()
    }).catch((error: unknown) => {
      logger.warn('Unable to update native lastLogin before session restore.', { error });
    });
    return {
      user,
      nativeRest: true
    } as UserCredential;
  }

  const credential = await withTimeout<UserCredential>(
    signInWithEmailAndPassword(auth, normalizedEmail, password) as Promise<UserCredential>,
    'Firebase sign-in timed out.'
  );
  await updateUserProfile(credential.user.uid, {
    email: normalizedEmail,
    lastLogin: new Date()
  });
  return credential as UserCredential;
}

export async function signUpWithEmail(email: string, password: string, activationCode: string, requestedVerificationNextRoute = '') {
  const normalizedEmail = requireValidAuthEmail(email);
  const [dbModule, { redeemAdminInviteAcceptance }, { executeEmailPasswordSignup }] = await Promise.all([
    loadLegacyAuthDb(),
    loadLegacyAdminInvite(),
    loadLegacySignupFlow()
  ]);
  let verificationRequested = false;
  const nativeSignup = isNativeRuntime();
  const signupAuth = nativeSignup
    ? {
        get currentUser() {
          const user = getNativeAuthFallbackUser();
          return user
            ? {
                ...user,
                reload: () => FirebaseAuthentication.reload()
              }
            : null;
        }
      }
    : auth;
  const credential = (await executeEmailPasswordSignup({
    email: normalizedEmail,
    password,
    activationCode: normalizeCode(activationCode),
    auth: signupAuth,
    dependencies: {
      validateAccessCode: async (code: string) => {
        const nativeAuthToken = nativeSignup ? await getNativeAuthIdToken().catch(() => null) : null;
        return dbModule.validateAccessCode(code, nativeAuthToken ? { nativeAuthToken } : undefined);
      },
      createUserWithEmailAndPassword: nativeSignup
        ? async (_auth: unknown, signupEmail: string, signupPassword: string) => {
            if (!(Capacitor as any).isPluginAvailable?.('FirebaseAuthentication')) {
              throw new Error('Native Firebase auth is unavailable.');
            }
            return {
              user: await persistNativePluginAuthSession(() =>
                FirebaseAuthentication.createUserWithEmailAndPassword({
                  email: signupEmail,
                  password: signupPassword
                }) as Promise<NativePluginSignInResult>
              ),
              nativeRest: true
            };
          }
        : createUserWithEmailAndPassword,
      redeemParentInvite: dbModule.redeemParentInvite,
      redeemFriendInvite: (userId: string, code: string, email?: string | null) =>
        redeemFriendInviteForCurrentSession(dbModule, userId, code, email),
      redeemHouseholdInvite: dbModule.redeemHouseholdInvite,
      redeemCoParentInvite: dbModule.redeemCoParentInvite,
      rollbackParentInviteRedemption: dbModule.rollbackParentInviteRedemption,
      redeemAdminInviteAcceptance,
      updateUserProfile: dbModule.updateUserProfile,
      markAccessCodeAsUsed: dbModule.markAccessCodeAsUsed,
      getTeam: dbModule.getTeam,
      getUserProfile: dbModule.getUserProfile,
      // Defer delivery until the shared flow returns this signup's authoritative invite.
      sendVerificationEmail: async () => {
        verificationRequested = true;
      },
      signOut: nativeSignup
        ? async () => {
            clearNativeAuthSession();
            await clearFirebaseAuthStorageSession();
            await FirebaseAuthentication.signOut();
          }
        : signOutWebAuth
    }
  })) as UserCredential;
  const { user, pendingFamilyInvite } = credential;
  if (pendingFamilyInvite) {
    rememberPendingInvite(pendingFamilyInvite.code, pendingFamilyInvite.type, user.uid);
  }
  if (verificationRequested) {
    await queueVerificationForUser(user.uid, requestedVerificationNextRoute, () => pendingFamilyInvite, nativeSignup).catch(
      (error: unknown) => {
        // As in the shared signup flow, delivery failure must not undo account creation.
        logger.warn('Unable to queue signup verification; recipient can retry from verification screen.', { error });
      }
    );
  }
  return credential;
}

async function signInWithNativeGoogleCredential() {
  if (!(Capacitor as any).isPluginAvailable?.('FirebaseAuthentication')) {
    throw new Error('Native Google sign-in is only available in the iOS or Android app.');
  }

  logger.info('Native Google: requesting Google ID token.');
  const user = await persistNativePluginAuthSession(() =>
    withTimeout(
      FirebaseAuthentication.signInWithGoogle(getNativeGoogleSignInOptions()) as Promise<NativePluginSignInResult>,
      'Native Google sign-in timed out.',
      authTimeoutMs
    )
  );
  return {
    user,
    nativeRest: true
  } as UserCredential;
}

async function signInWithNativeAppleCredential() {
  if (!(Capacitor as any).isPluginAvailable?.('FirebaseAuthentication') || Capacitor.getPlatform?.() !== 'ios') {
    throw new Error('Sign in with Apple is available in the iOS app.');
  }

  const user = await persistNativePluginAuthSession(() =>
    withTimeout(
      FirebaseAuthentication.signInWithApple({ skipNativeAuth: false } as any) as Promise<NativePluginSignInResult>,
      'Sign in with Apple timed out.',
      authTimeoutMs
    )
  );
  return {
    user,
    nativeRest: true
  } as UserCredential;
}

export async function revokeCurrentAppleAuthorizationForDeletion() {
  if (!(Capacitor as any).isPluginAvailable?.('FirebaseAuthentication') || Capacitor.getPlatform?.() !== 'ios') {
    throw new Error('Sign in with Apple account deletion is only available in the iOS app.');
  }

  let authorizationCode = '';
  await persistNativePluginAuthSession(async () => {
    const result = await withTimeout(
      FirebaseAuthentication.signInWithApple({ skipNativeAuth: false } as any) as Promise<NativePluginSignInResult>,
      'Sign in with Apple timed out.',
      authTimeoutMs
    );
    authorizationCode = String(result?.credential?.authorizationCode || '').trim();
    if (!authorizationCode) {
      throw new Error('Sign in with Apple did not return an authorization code for account deletion.');
    }
    return result;
  });
  await withTimeout(
    FirebaseAuthentication.revokeAccessToken({ token: authorizationCode }),
    'Apple authorization revocation timed out.',
    authTimeoutMs
  );
}

async function processGoogleResult(
  result: UserCredential | null,
  activationCode?: string | null,
  options: { preserveMissingProfileFields?: boolean } = {}
) {
  if (!result?.user) {
    return null;
  }
  const dbModule = await loadLegacyAuthDb();

  const code = normalizeCode(activationCode || window.sessionStorage.getItem(pendingActivationCodeKey));
  if (!isNewFirebaseUser(result.user)) {
    if (code) {
      try {
        await redeemInviteForUser(result.user.uid, code, result.user.email);
        result.activationCodeRedeemed = true;
      } catch (error: any) {
        if (error?.details?.reason !== 'email-verification-required' || !result.user.email) throw error;
        const pendingType = error.details.inviteType || readPendingInvite().type;
        rememberPendingInvite(code, pendingType, result.user.uid);
        result.pendingFamilyInvite = { code, type: pendingType };
        await resendVerificationEmail().catch((verificationError: unknown) => {
          logger.warn('Unable to queue verification for pending invitation.', { error: verificationError });
        });
      }
    }
    const profileUpdate: Record<string, unknown> = {
      email: result.user.email || '',
      lastLogin: new Date()
    };
    if (!options.preserveMissingProfileFields || result.user.displayName) {
      profileUpdate.fullName = result.user.displayName || '';
    }
    if (!options.preserveMissingProfileFields || result.user.photoURL) {
      profileUpdate.photoUrl = result.user.photoURL || null;
    }
    await dbModule.updateUserProfile(result.user.uid, profileUpdate).catch((error: unknown) => {
      logger.warn('Unable to update provider lastLogin; continuing sign-in.', { error });
    });
    window.sessionStorage.removeItem(pendingActivationCodeKey);
    result.wasNewUser = false;
    return result;
  }

  if (!code) {
    window.sessionStorage.removeItem(pendingActivationCodeKey);
    await cleanupFailedNewUser(result.user, 'missing activation code');
    throw new Error('Activation code is required for new Google accounts.');
  }

  const validation = await dbModule.validateAccessCode(code, await getNativeAccessCodeValidationOptions(result));
  if (!validation.valid) {
    window.sessionStorage.removeItem(pendingActivationCodeKey);
    await cleanupFailedNewUser(result.user, 'invalid activation code');
    throw new Error(validation.message || 'Invalid activation code.');
  }

  try {
    if (validation.type === 'parent_invite') {
      await dbModule.redeemParentInvite(result.user.uid, validation.data?.code || code, result.user.email);
    } else if (validation.type === 'household_invite') {
      await dbModule.redeemHouseholdInvite(result.user.uid, validation.data?.code || code);
    } else if (validation.type === 'coparent_invite') {
      await dbModule.redeemCoParentInvite(result.user.uid, validation.data?.code || code, result.user.email);
    } else if (validation.type === 'friend_invite') {
      await redeemFriendInviteForCurrentSession(dbModule, result.user.uid, validation.data?.code || code, result.user.email);
    } else if (validation.type === 'admin_invite') {
      const { redeemAdminInviteAcceptance } = await loadLegacyAdminInvite();
      await redeemAdminInviteAcceptance({
        userId: result.user.uid,
        userEmail: result.user.email,
        codeId: validation.codeId,
        getTeam: dbModule.getTeam,
        getUserProfile: dbModule.getUserProfile
      });
    } else {
      await dbModule.markAccessCodeAsUsed(validation.codeId, result.user.uid);
    }

    await dbModule
      .updateUserProfile(result.user.uid, {
        email: result.user.email || '',
        fullName: result.user.displayName || '',
        photoUrl: result.user.photoURL || null,
        createdAt: new Date(),
        lastLogin: new Date()
      })
      .catch((profileError: unknown) => {
        // Redemption has committed. A best-effort profile sync must not delete
        // its recipient and leave an accepted invitation without an account.
        logger.warn('Unable to save signup profile after invite redemption.', { error: profileError });
      });
  } catch (error: any) {
    window.sessionStorage.removeItem(pendingActivationCodeKey);
    const pendingType = normalizeAppInviteType(validation.type);
    if (error?.details?.reason === 'email-verification-required' && pendingType && result.user.email) {
      rememberPendingInvite(validation.data?.code || code, pendingType, result.user.uid);
      result.pendingFamilyInvite = { code: validation.data?.code || code, type: pendingType };
      await dbModule
        .updateUserProfile(result.user.uid, {
          email: result.user.email,
          createdAt: new Date(),
          emailVerificationRequired: true
        })
        .catch((profileError: unknown) => logger.warn('Unable to save pending invite profile.', { error: profileError }));
      await resendVerificationEmail().catch((verificationError: unknown) => {
        logger.warn('Unable to queue signup verification; recipient can retry from verification screen.', { error: verificationError });
      });
      result.wasNewUser = true;
      return result;
    }
    await cleanupFailedNewUser(result.user, 'Google activation', { activationCode: validation.data?.code || code });
    throw error;
  }

  window.sessionStorage.removeItem(pendingActivationCodeKey);
  result.activationCodeRedeemed = true;
  result.wasNewUser = true;
  return result;
}

let latestGoogleSignInAttempt = 0;

export async function signInWithGoogleAccount(activationCode?: string | null) {
  const attempt = ++latestGoogleSignInAttempt;
  const code = normalizeCode(activationCode);
  if (code) {
    window.sessionStorage.setItem(pendingActivationCodeKey, code);
  } else {
    window.sessionStorage.removeItem(pendingActivationCodeKey);
  }

  if (Capacitor.isNativePlatform()) {
    return processGoogleResult(await signInWithNativeGoogleCredential(), code);
  }

  let credential: UserCredential;
  try {
    credential = await withTimeout(
      signInWithPopup(auth, new GoogleAuthProvider()) as Promise<UserCredential>,
      'Google sign-in timed out.'
    );
  } catch (error: any) {
    if (
      error?.code === 'auth/popup-blocked' ||
      error?.code === 'auth/operation-not-supported-in-this-environment'
    ) {
      await signInWithRedirect(auth, new GoogleAuthProvider());
      return null;
    }

    // Cancellation is not a signal to redirect, and must not clear a newer attempt's code.
    if (
      (error?.code === 'auth/popup-closed-by-user' || error?.code === 'auth/cancelled-popup-request') &&
      attempt === latestGoogleSignInAttempt &&
      code &&
      window.sessionStorage.getItem(pendingActivationCodeKey) === code
    ) {
      window.sessionStorage.removeItem(pendingActivationCodeKey);
    }
    throw error;
  }

  return processGoogleResult(credential, code);
}

export async function signInWithAppleAccount(activationCode?: string | null) {
  const code = normalizeCode(activationCode);
  if (code) {
    window.sessionStorage.setItem(pendingActivationCodeKey, code);
  } else {
    window.sessionStorage.removeItem(pendingActivationCodeKey);
  }

  try {
    return await processGoogleResult(await signInWithNativeAppleCredential(), code, {
      preserveMissingProfileFields: true
    });
  } catch (error) {
    if (!code) {
      window.sessionStorage.removeItem(pendingActivationCodeKey);
    }
    throw error;
  }
}

export async function reauthenticateCurrentUserForDeletion(
  provider: 'apple' | 'google' | 'password' | 'unknown',
  password = ''
): Promise<{ appleAuthorizationRevoked: boolean }> {
  if (provider === 'apple') {
    await revokeCurrentAppleAuthorizationForDeletion();
    return { appleAuthorizationRevoked: true };
  }
  if (provider === 'google') {
    await signInWithGoogleAccount();
    return { appleAuthorizationRevoked: false };
  }
  if (provider === 'password') {
    const currentUser = auth.currentUser || getNativeAuthFallbackUser();
    const email = String(currentUser?.email || '').trim();
    if (!password) {
      const error = new Error('Enter your account password to confirm deletion.') as Error & { code?: string };
      error.code = 'account-deletion/password-required';
      throw error;
    }
    if (!email) {
      throw new Error('The signed-in account email is unavailable.');
    }
    await signInWithEmail(email, password);
    return { appleAuthorizationRevoked: false };
  }
  throw new Error('Sign out, sign in again, and retry account deletion.');
}

export async function completeGoogleRedirect() {
  if (isNativeRuntime()) {
    return null;
  }

  const result = await getRedirectResult(auth);
  return processGoogleResult(result as UserCredential | null);
}

export async function sendResetEmail(email: string) {
  const { queuePasswordResetEmail } = await loadLegacyAuthEmail();
  await queuePasswordResetEmail(requireValidAuthEmail(email));
}

async function queueVerificationForUser(
  uid: string,
  requested: string,
  getInvite: () => UserCredential['pendingFamilyInvite'],
  native: boolean
) {
  const { queueCurrentUserVerificationEmail } = await loadLegacyAuthEmail();
  const idToken = native ? await getNativeAuthIdToken() : '';
  if (native && !idToken) throw new Error('Native Firebase auth did not return an ID token.');
  // Check again after async work. The callable uses web auth before any native token.
  const webUser = getCurrentFirebaseUser();
  if (!uid || getNativeAuthUserId() !== uid || (webUser && webUser.uid !== uid)) {
    throw new Error('The signed-in account changed. Please try again.');
  }

  const route = getVerificationContinuationRoute(requested);
  // A navigation URL alone cannot authorize including an invite in outgoing email.
  const destination = isAcceptInviteRoute(route) ? '' : route;
  const invite = getInvite();
  const next = invite ? buildPendingInviteRoute(invite.code, normalizeAppInviteType(invite.type), destination) : destination;
  if (next) await queueCurrentUserVerificationEmail(idToken || '', next);
  else if (idToken) await queueCurrentUserVerificationEmail(idToken);
  else await queueCurrentUserVerificationEmail();
}

function readVerificationInvite(): { uid: string; code: string; type: string } | undefined {
  try {
    const storage = window.localStorage;
    const invite = JSON.parse(storage.getItem(verificationInviteKey) || 'null');
    // Legacy writers can replace the code and type independently of this binding.
    if (
      invite?.uid &&
      invite.code &&
      invite.type &&
      invite.code === storage.getItem(pendingInviteCodeKey) &&
      invite.type === storage.getItem(pendingInviteTypeKey)
    ) {
      return invite;
    }
  } catch {
    // Without a complete binding, resend only the ordinary continuation.
  }
}

export async function resendVerificationEmail(requestedVerificationNextRoute = '') {
  const user = getCurrentFirebaseUser();
  const uid = user?.uid || getNativeAuthUserId();
  if (!uid) throw new Error('No user is currently signed in.');
  const invite = readVerificationInvite();
  await user?.reload?.();
  await queueVerificationForUser(
    uid,
    requestedVerificationNextRoute,
    () => {
      const current = readVerificationInvite();
      if (invite?.uid === uid && current?.uid === uid && current.code === invite.code && current.type === invite.type) {
        return invite;
      }
    },
    !user
  );
}

async function refreshNativeFallbackVerification() {
  const session = readNativeAuthSession();
  const fallbackUser = getNativeAuthFallbackUser();
  if (!session || !fallbackUser?.getIdToken) {
    return false;
  }

  const idToken = await fallbackUser.getIdToken(true);
  const lookupPayload = (await callFirebaseAuthRest('accounts:lookup', {
    idToken
  })) as { users?: NativeRestLookupUser[] };
  const lookupUser = Array.isArray(lookupPayload.users) ? lookupPayload.users[0] || {} : {};
  const verified = lookupUser.emailVerified === true;
  const refreshedSession = readNativeAuthSession() || session;

  writeNativeAuthSession({
    ...refreshedSession,
    email: lookupUser.email || refreshedSession.email,
    displayName: lookupUser.displayName || refreshedSession.displayName || null,
    photoUrl: lookupUser.photoUrl || refreshedSession.photoUrl || null,
    emailVerified: verified
  });

  return verified;
}

export async function reloadCurrentUser() {
  const user = getCurrentFirebaseUser();
  if (user?.reload) {
    await user.reload();
    const verified = user.emailVerified === true;
    if (verified) {
      if (typeof user.getIdToken !== 'function') {
        throw new Error('Unable to refresh the verified authentication session.');
      }
      // reload() refreshes the account profile with the current cached token;
      // force a new token before the UI exposes verified-only write paths.
      await user.getIdToken(true);
    }
    return verified;
  }

  return refreshNativeFallbackVerification();
}

export async function verifyResetCode(oobCode: string) {
  return verifyPasswordResetCode(auth, oobCode);
}

export async function confirmReset(oobCode: string, newPassword: string) {
  return confirmPasswordReset(auth, oobCode, newPassword);
}

export async function applyEmailActionCode(oobCode: string) {
  if (isNativeRuntime() && (Capacitor as any).isPluginAvailable?.('FirebaseAuthentication')) {
    return FirebaseAuthentication.applyActionCode({ oobCode });
  }
  return applyActionCode(auth, oobCode);
}

export function isEmailLink(url: string) {
  return isSignInWithEmailLink(auth, buildFirebaseSdkActionHref(url));
}

export async function completeEmailLink(email: string, url: string) {
  const normalizedEmail = requireValidAuthEmail(email);
  const emailLink = buildFirebaseSdkActionHref(url);
  const result =
    isNativeRuntime() && (Capacitor as any).isPluginAvailable?.('FirebaseAuthentication')
      ? ({
          user: await persistNativePluginAuthSession(
            () => FirebaseAuthentication.signInWithEmailLink({
              email: normalizedEmail,
              emailLink
            }) as Promise<NativePluginSignInResult>
          ),
          nativeRest: true
        } as UserCredential)
      : ((await signInWithEmailLink(auth, normalizedEmail, emailLink)) as UserCredential);
  const { updateUserProfile } = await loadLegacyAuthDb();
  await updateUserProfile(result.user.uid, {
    email: normalizedEmail,
    lastLogin: new Date(),
    signInMethod: 'emailLink'
  });
  return result;
}

export async function setCurrentUserPassword(newPassword: string) {
  const { updateUserProfile } = await loadLegacyAuthDb();
  const user = auth.currentUser;
  if (user) {
    await updatePassword(user, newPassword);
    await updateUserProfile(user.uid, {
      hasPassword: true,
      passwordSetAt: new Date()
    });
    return;
  }

  const fallbackUser = getNativeAuthFallbackUser();
  if (!fallbackUser) {
    throw new Error('No user is currently signed in.');
  }
  if (!(Capacitor as any).isPluginAvailable?.('FirebaseAuthentication')) {
    throw new Error('Native Firebase auth is unavailable.');
  }
  await FirebaseAuthentication.updatePassword({ newPassword });
  await updateUserProfile(fallbackUser.uid, {
    hasPassword: true,
    passwordSetAt: new Date()
  }).catch((error: unknown) => logger.warn('Unable to mark native password as set.', { error }));
}

export async function redeemInviteForUser(userId: string, code: string, authEmail?: string | null) {
  const normalizedCode = normalizeCode(code);
  if (!normalizedCode || normalizedCode.length !== 8) {
    throw new Error('Please enter a valid 8-character invite code.');
  }

  const [dbModule, { redeemAdminInviteAtomically }, { createInviteProcessor }] = await Promise.all([
    loadLegacyAuthDb(),
    loadLegacyAdminInvite(),
    loadLegacyInviteFlow()
  ]);
  let validatedInviteType = '';
  const processInvite = createInviteProcessor({
    validateAccessCode: async (inviteCode: string) => {
      const nativeAuthToken = isNativeRuntime()
        ? await getNativeAuthIdToken().catch((error: unknown) => {
            logger.warn('Unable to attach native auth token for access code validation.', { error });
            return null;
          })
        : null;
      const validation = await dbModule.validateAccessCode(inviteCode, nativeAuthToken ? { nativeAuthToken } : undefined);
      if (validation.valid) validatedInviteType = normalizeAppInviteType(validation.type);
      return validation;
    },
    redeemParentInvite: dbModule.redeemParentInvite,
    redeemFriendInvite: (inviteUserId: string, inviteCode: string, email?: string | null) =>
      redeemFriendInviteForCurrentSession(dbModule, inviteUserId, inviteCode, email),
    redeemHouseholdInvite: dbModule.redeemHouseholdInvite,
    redeemCoParentInvite: dbModule.redeemCoParentInvite,
    redeemAdminInviteAtomically,
    updateUserProfile: dbModule.updateUserProfile,
    updateTeam: dbModule.updateTeam,
    getTeam: dbModule.getTeam,
    getUserProfile: dbModule.getUserProfile,
    markAccessCodeAsUsed: dbModule.markAccessCodeAsUsed
  });
  try {
    const result = await processInvite(userId, normalizedCode, authEmail || null);
    invalidateCachedAppData(getParentScheduleScopeCacheKey(userId));
    invalidateCachedAppData(getTeamsSummaryBootstrapCacheKey(userId));
    invalidateCachedAppData(getParentScheduleSummaryCacheKey(userId));
    invalidateCachedAppData(getParentHomeSecondaryCacheKey(userId));
    return result;
  } catch (error: any) {
    if (error?.details?.reason === 'email-verification-required' && validatedInviteType) {
      error.details = { ...error.details, inviteType: validatedInviteType };
    }
    throw error;
  }
}

export function rememberPendingInvite(code: string, type = 'parent', uid?: string) {
  const normalizedCode = normalizeCode(code);
  if (!normalizedCode) return;
  try {
    window.localStorage.removeItem(verificationInviteKey);
    window.localStorage.setItem(pendingInviteCodeKey, normalizedCode);
    window.localStorage.setItem(pendingInviteTypeKey, type);
    if (uid) window.localStorage.setItem(verificationInviteKey, JSON.stringify({ uid, code: normalizedCode, type }));
  } catch {
    // Signup still carries its own invite when storage is unavailable.
  }
}

// Compare raw fields, including incomplete and legacy records. A usable invite
// and an unchanged storage record are different checks.
export function snapshotPendingInvite() {
  try {
    return JSON.stringify(
      [pendingInviteCodeKey, pendingInviteTypeKey, verificationInviteKey, 'inviteCode', 'inviteType'].map((key) =>
        window.localStorage.getItem(key)
      )
    );
  } catch {
    return null;
  }
}

export function readPendingInvite(uid?: string) {
  const empty = { code: '', type: 'parent' };
  try {
    const bound = uid && readVerificationInvite();
    if (bound) return bound.uid === uid ? { code: bound.code, type: bound.type } : empty;
    return {
      code: window.localStorage.getItem(pendingInviteCodeKey) || window.localStorage.getItem('inviteCode') || '',
      type: window.localStorage.getItem(pendingInviteTypeKey) || window.localStorage.getItem('inviteType') || 'parent'
    };
  } catch {
    return empty;
  }
}

export function clearPendingInvite() {
  window.localStorage.removeItem(verificationInviteKey);
  window.localStorage.removeItem(pendingInviteCodeKey);
  window.localStorage.removeItem(pendingInviteTypeKey);
  window.localStorage.removeItem('inviteCode');
  window.localStorage.removeItem('inviteType');
}

export function getRouteForUser(user: AuthUser | null) {
  if (!user) {
    return '/auth';
  }

  return '/home';
}

export function mapLegacyRedirectToAppRoute(redirectUrl?: string) {
  const normalized = String(redirectUrl || '').toLowerCase();
  if (normalized === '/app/#/home?section=friends') return '/home?section=friends';
  if (normalized.includes('parent-dashboard') || normalized.includes('calendar')) {
    return '/home';
  }
  if (normalized.includes('dashboard')) {
    return '/teams';
  }
  if (normalized.includes('messages') || normalized.includes('team-chat')) {
    return '/messages';
  }
  return '/home';
}

export async function signOut() {
  packetTransitions++;
  return cleanUpSignOut().finally(endPacketTransition);
}

async function cleanUpSignOut() {
  clearNativeAuthSession();
  clearCachedUserData();
  await runBestEffortAuthCleanup('Firebase auth storage cleanup', clearFirebaseAuthStorageSession);
  await runBestEffortAuthCleanup('Native Firebase sign-out', async () => {
    if ((Capacitor as any).isPluginAvailable?.('FirebaseAuthentication')) {
      await FirebaseAuthentication.signOut();
    }
  });
  await runBestEffortAuthCleanup('Web Firebase sign-out', () => {
    retirePacketSession();
    return firebaseSignOut(auth);
  });
}
