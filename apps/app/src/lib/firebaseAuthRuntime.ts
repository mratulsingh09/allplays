import {
  AppCheckCustomProvider,
  initializeAppCheck,
  normalizeNativeAppCheckToken,
  beforeAuthStateChanged,
  deleteApp,
  updateCurrentUser,
  applyActionCode,
  confirmPasswordReset,
  createUserWithEmailAndPassword,
  getApps,
  getAuth,
  getRedirectResult,
  GoogleAuthProvider,
  inMemoryPersistence,
  initializeApp,
  initializePrimaryAppCheck,
  initializeAuth,
  isSignInWithEmailLink,
  onAuthStateChanged,
  resolvePrimaryFirebaseConfig,
  signInWithEmailAndPassword,
  signInWithCustomToken,
  signInWithEmailLink,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  setPersistence,
  updatePassword,
  verifyPasswordResetCode
} from './adapters/legacyFirebaseAuthSdk';
import { getPrimaryAppCheckToken } from './adapters/legacyFirebaseAppCheck';
import { createLogger } from './logger';
import { isNativeRuntime } from './nativeRuntime';
import { nativeFirebaseConfig } from '../config/firebaseRuntimeConfig';

const logger = createLogger('firebase');

// Capacitor serves bundled assets from https://localhost on Android. That
// origin has no Firebase Hosting endpoints, so native builds must use the
// same checked-in production config that is packaged with the application.
const firebaseConfig = isNativeRuntime()
  ? nativeFirebaseConfig
  : await resolvePrimaryFirebaseConfig();
// Only reuse the primary '[DEFAULT]' app. Other named apps (e.g. the
// game-flow-img image-upload project) can register while the config fetch
// above is awaiting, and getApp() throws app/no-app when only they exist.
const existingDefaultApp = getApps().find((candidate) => candidate?.name === '[DEFAULT]');
const app = existingDefaultApp || initializeApp(firebaseConfig);
// Native attestation can outlive a cold start while Play Integrity and the
// Capacitor bridge initialize. App Check is deliberately fail-open during its
// rollout, so it must not keep the React entry module suspended indefinitely.
// Start it before auth, then let its own status/telemetry report completion.
void initializePrimaryAppCheck(app).catch((error) => {
  logger.warn('App Check initialization did not complete cleanly.', { error });
});

async function initializeFirebaseAuth(appInstance: typeof app) {
  if (!isNativeRuntime()) {
    return getAuth(appInstance);
  }

  try {
    return initializeAuth(appInstance, {
      // The native plugin owns durable credentials in Keychain/Keystore. The
      // WebView SDK receives only a process-local bridge session for Firestore.
      persistence: inMemoryPersistence
    });
  } catch (error) {
    logger.warn('Native auth initialization reused an existing auth instance.', { error });
    const existingAuth = getAuth(appInstance);
    await signOut(existingAuth);
    await setPersistence(existingAuth, inMemoryPersistence);
    return existingAuth;
  }
}

export const auth = await initializeFirebaseAuth(app);

let nativeExchangeSequence = 0;

// The SDK exchange can complete after native auth changes. Keep its side
// effects off the default app until the current bridge explicitly publishes.
export async function withNativeWebViewUser<T>(token: string, apply: (user: any) => Promise<T>): Promise<T> {
  const stagingApp = initializeApp(app.options, {
    name: `allplays-native-auth-exchange-${++nativeExchangeSequence}`,
    automaticDataCollectionEnabled: false
  });
  let stagingAuth: ReturnType<typeof initializeAuth>;
  try {
    const appCheckToken = await getPrimaryAppCheckToken();
    if (appCheckToken) {
      initializeAppCheck(stagingApp, {
        provider: new AppCheckCustomProvider({
          getToken: async () => normalizeNativeAppCheckToken({ token: appCheckToken })
        }),
        isTokenAutoRefreshEnabled: false
      });
    }
    stagingAuth = initializeAuth(stagingApp, { persistence: inMemoryPersistence });
    stagingAuth.tenantId = auth.tenantId;
    stagingAuth.languageCode = auth.languageCode;
    const credential = await signInWithCustomToken(stagingAuth, token);
    return await apply(credential.user);
  } finally {
    // Clear only the temporary session before disposing of its app.
    try {
      if (stagingAuth) await signOut(stagingAuth);
    } catch (error) {
      logger.warn('Unable to sign out staged WebView authentication.', { error });
    }
    await deleteApp(stagingApp).catch((error) => {
      logger.warn('Unable to dispose of staged WebView authentication.', { error });
    });
  }
}

export {
  beforeAuthStateChanged,
  updateCurrentUser,
  applyActionCode,
  confirmPasswordReset,
  createUserWithEmailAndPassword,
  getRedirectResult,
  GoogleAuthProvider,
  isSignInWithEmailLink,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signInWithEmailLink,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  updatePassword,
  verifyPasswordResetCode
};
