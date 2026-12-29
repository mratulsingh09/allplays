// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { useAuth } from './useAuth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  currentUser: null,
  app: {
    options: {
      apiKey: 'test-api-key',
      projectId: 'allplays-test'
    },
    name: '[DEFAULT]'
  }
}));

const legacyAuthMocks = vi.hoisted(() => ({
  getUserProfile: vi.fn(),
  readUserProfile: vi.fn(),
  readMyParentMembershipRequests: vi.fn(),
  listMyParentMembershipRequests: vi.fn(),
  updateUserProfile: vi.fn(),
  getUserTeams: vi.fn(),
  validateAccessCode: vi.fn(),
  redeemParentInvite: vi.fn(),
  redeemFriendInvite: vi.fn(),
  redeemHouseholdInvite: vi.fn(),
  redeemCoParentInvite: vi.fn(),
  markAccessCodeAsUsed: vi.fn(),
  rollbackParentInviteRedemption: vi.fn(),
  getTeam: vi.fn()
}));

const legacyAdminInviteMocks = vi.hoisted(() => ({
  redeemAdminInviteAcceptance: vi.fn()
}));

const legacySignupFlowMocks = vi.hoisted(() => ({
  executeEmailPasswordSignup: vi.fn()
}));

const legacyInviteFlowMocks = vi.hoisted(() => ({
  processInvite: vi.fn(),
  createInviteProcessor: vi.fn()
}));

const legacyAuthEmailMocks = vi.hoisted(() => ({
  queueCurrentUserVerificationEmail: vi.fn(),
  queueInviteSignInEmail: vi.fn(),
  queuePasswordResetEmail: vi.fn()
}));

const parentMembershipMocks = vi.hoisted(() => ({
  mergeApprovedParentMembershipRequests: vi.fn()
}));
const profileRestMocks = vi.hoisted(() => ({
  loadAuthProfileViaRest: vi.fn()
}));

const appDataCacheMocks = vi.hoisted(() => ({
  clearAppDataCache: vi.fn(),
  invalidateCachedAppData: vi.fn(),
  getParentHomeSecondaryCacheKey: (userId: string) => `home-secondary:${userId}`,
  getParentScheduleScopeCacheKey: (userId: string) => `parent-schedule-scope:${userId}`,
  getParentScheduleSummaryCacheKey: (userId: string) => `app-schedule-summary:${userId}`,
  getTeamsSummaryBootstrapCacheKey: (userId: string) => `teams-summary-bootstrap:${userId}`
}));

const authObserverMocks = vi.hoisted(() => ({
  onAuthStateChanged: vi.fn()
}));

const webAuthRuntimeMocks = vi.hoisted(() => ({
  exchangeWebViewUser: vi.fn(),
  updateCurrentUser: vi.fn(),
  beforeAuthStateChanged: vi.fn(),
  signOut: vi.fn()
}));

const nativeCallableMocks = vi.hoisted(() => ({
  callNativeFirebaseFunctionWithAuth: vi.fn()
}));

const nativeAuthenticationMocks = vi.hoisted(() => ({
  addListener: vi.fn(),
  applyActionCode: vi.fn(),
  createUserWithEmailAndPassword: vi.fn(),
  getCurrentUser: vi.fn(),
  getIdToken: vi.fn(),
  reload: vi.fn(),
  revokeAccessToken: vi.fn(),
  sendEmailVerification: vi.fn(),
  signInWithApple: vi.fn(),
  signInWithGoogle: vi.fn(),
  signInWithEmailAndPassword: vi.fn(),
  signInWithEmailLink: vi.fn(),
  signOut: vi.fn(),
  updatePassword: vi.fn()
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: vi.fn(() => 'ios'),
    isNativePlatform: vi.fn(() => true),
    isPluginAvailable: vi.fn(() => true)
  }
}));

vi.mock('@capacitor-firebase/authentication', () => ({
  FirebaseAuthentication: nativeAuthenticationMocks
}));

vi.mock('./firebaseAuthRuntime', () => ({
  auth: authState,
  applyActionCode: vi.fn(),
  confirmPasswordReset: vi.fn(),
  createUserWithEmailAndPassword: vi.fn(),
  getRedirectResult: vi.fn(),
  GoogleAuthProvider: class {},
  isSignInWithEmailLink: vi.fn(),
  onAuthStateChanged: authObserverMocks.onAuthStateChanged,
  signInWithEmailAndPassword: vi.fn(),
  withNativeWebViewUser: async (token: string, apply: (user: unknown) => Promise<unknown>) =>
    apply(await webAuthRuntimeMocks.exchangeWebViewUser(token)),
  updateCurrentUser: webAuthRuntimeMocks.updateCurrentUser,
  beforeAuthStateChanged: webAuthRuntimeMocks.beforeAuthStateChanged,
  signInWithEmailLink: vi.fn(),
  signInWithPopup: vi.fn(),
  signInWithRedirect: vi.fn(),
  signOut: webAuthRuntimeMocks.signOut,
  updatePassword: vi.fn(),
  verifyPasswordResetCode: vi.fn()
}));

vi.mock('./adapters/authLinkReads', () => ({
  readUserProfile: legacyAuthMocks.readUserProfile,
  readMyParentMembershipRequests: legacyAuthMocks.readMyParentMembershipRequests
}));

vi.mock('./adapters/legacyAuth', () => ({
  loadLegacyAdminInvite: vi.fn(async () => legacyAdminInviteMocks),
  loadLegacyAuthEmail: vi.fn(async () => legacyAuthEmailMocks),
  loadLegacyAuthDb: vi.fn(async () => legacyAuthMocks),
  loadLegacyInviteFlow: vi.fn(async () => legacyInviteFlowMocks),
  loadLegacyParentMembershipUtils: vi.fn(async () => parentMembershipMocks),
  loadLegacySignupFlow: vi.fn(async () => legacySignupFlowMocks)
}));

vi.mock('./appDataCache', () => ({
  clearAppDataCache: appDataCacheMocks.clearAppDataCache,
  invalidateCachedAppData: appDataCacheMocks.invalidateCachedAppData,
  getParentHomeSecondaryCacheKey: appDataCacheMocks.getParentHomeSecondaryCacheKey,
  getParentScheduleScopeCacheKey: appDataCacheMocks.getParentScheduleScopeCacheKey,
  getParentScheduleSummaryCacheKey: appDataCacheMocks.getParentScheduleSummaryCacheKey,
  getTeamsSummaryBootstrapCacheKey: appDataCacheMocks.getTeamsSummaryBootstrapCacheKey
}));

vi.mock('./adapters/legacyAuthProfileRest', () => profileRestMocks);

vi.mock('./nativeCallable', () => nativeCallableMocks);

const authWarn = vi.hoisted(() => vi.fn());
vi.mock('./logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: authWarn,
    error: vi.fn()
  })
}));

import { loadLegacyAuthEmail } from './adapters/legacyAuth';
import { signInWithPopup, signInWithRedirect } from './firebaseAuthRuntime';
import { Capacitor } from '@capacitor/core';
import {
  clearPendingInvite,
  classifyAuthConnectivity,
  describeAuthError,
  getNativeAuthIdToken,
  getNativeAuthUserId,
  getRouteForUser,
  hydrateFirebaseUser,
  isValidAuthEmail,
  observeFirebaseUser,
  reloadCurrentUser,
  readPendingInvite,
  rememberPendingInvite,
  redeemInviteForUser,
  revokeCurrentAppleAuthorizationForDeletion,
  resendVerificationEmail,
  sendResetEmail,
  signInWithEmail,
  signInWithAppleAccount,
  reauthenticateCurrentUserForDeletion,
  signInWithGoogleAccount,
  mapLegacyRedirectToAppRoute,
  signOut,
  signUpWithEmail
} from './authService';

beforeEach(() => {
  nativeCallableMocks.callNativeFirebaseFunctionWithAuth.mockReset();
  nativeCallableMocks.callNativeFirebaseFunctionWithAuth.mockResolvedValue({
    customToken: 'native-web-custom-token'
  });
  webAuthRuntimeMocks.exchangeWebViewUser.mockReset();
  webAuthRuntimeMocks.exchangeWebViewUser.mockImplementation(async () => {
    const session = JSON.parse(window.localStorage?.getItem('allplays-native-auth-session') || 'null');
    return { uid: session?.uid || 'native-user', email: session?.email || null };
  });
  let beforeChange: ((user: unknown) => void) | undefined;
  webAuthRuntimeMocks.beforeAuthStateChanged.mockReset().mockImplementation((_auth, callback) => {
    beforeChange = callback;
    return () => { beforeChange = undefined; };
  });
  webAuthRuntimeMocks.updateCurrentUser.mockReset().mockImplementation(async (_auth, stagedUser) => {
    const candidate = { ...stagedUser };
    beforeChange?.(candidate);
    authState.currentUser = candidate as never;
  });
  webAuthRuntimeMocks.signOut.mockReset();
  webAuthRuntimeMocks.signOut.mockImplementation(async () => {
    authState.currentUser = null;
  });
});

describe('getNativeAuthIdToken', () => {
  beforeEach(() => {
    nativeAuthenticationMocks.addListener.mockResolvedValue({ remove: vi.fn() });
    nativeAuthenticationMocks.getIdToken.mockReset();
    nativeAuthenticationMocks.getCurrentUser.mockReset();
    nativeAuthenticationMocks.getCurrentUser.mockImplementation(async () => {
      const session = JSON.parse(window.localStorage.getItem('allplays-native-auth-session') || 'null');
      return {
        user: session?.uid ? { uid: session.uid, email: session.email || null } : null
      };
    });
    nativeAuthenticationMocks.signOut.mockReset();
  });

  afterEach(async () => {
    await signOut();
    authState.currentUser = null;
    window.localStorage.clear();
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
  });

  it('returns the Firebase SDK token for signed-in web users', async () => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(false);
    const getIdToken = vi.fn().mockResolvedValue('web-id-token');
    authState.currentUser = { getIdToken } as any;

    await expect(getNativeAuthIdToken(true)).resolves.toBe('web-id-token');

    expect(getIdToken).toHaveBeenCalledWith(true);
  });

  it('migrates a legacy native token into memory and scrubs persistent WebView storage', async () => {
    const getIdToken = vi.fn().mockResolvedValue('stale-web-token');
    authState.currentUser = { getIdToken } as any;
    window.localStorage.setItem(
      'allplays-native-auth-session',
      JSON.stringify({
        uid: 'native-user',
        email: 'native@example.com',
        idToken: 'native-id-token',
        refreshToken: 'native-refresh-token',
        expirationTime: Date.now() + 10 * 60 * 1000,
        provider: 'rest'
      })
    );

    await expect(getNativeAuthIdToken(false)).resolves.toBe('native-id-token');
    expect(getIdToken).not.toHaveBeenCalled();
    expect(JSON.parse(window.localStorage.getItem('allplays-native-auth-session') || '{}')).toEqual({
      uid: 'native-user',
      email: 'native@example.com',
      displayName: null,
      photoUrl: null,
      emailVerified: false,
      provider: 'rest'
    });
  });

  it('coalesces concurrent native plugin reads and reuses the short-lived in-memory token', async () => {
    window.localStorage.setItem(
      'allplays-native-auth-session',
      JSON.stringify({
        uid: 'native-plugin-user',
        email: 'native@example.com',
        provider: 'native-plugin'
      })
    );
    let resolveToken!: (value: { token: string }) => void;
    nativeAuthenticationMocks.getIdToken.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveToken = resolve;
        })
    );

    const reads = Array.from({ length: 20 }, () => getNativeAuthIdToken(false));
    await vi.waitFor(() => {
      expect(nativeAuthenticationMocks.getIdToken).toHaveBeenCalledTimes(1);
    });
    expect(nativeAuthenticationMocks.getIdToken).toHaveBeenCalledWith({ forceRefresh: false });

    resolveToken({ token: 'shared-native-token' });
    await expect(Promise.all(reads)).resolves.toEqual(Array(20).fill('shared-native-token'));
    await expect(getNativeAuthIdToken(false)).resolves.toBe('shared-native-token');
    expect(nativeAuthenticationMocks.getIdToken).toHaveBeenCalledTimes(1);
    expect(nativeAuthenticationMocks.getCurrentUser).toHaveBeenCalledTimes(3);
  });

  it('does not reuse an in-memory native token for another uid', async () => {
    nativeAuthenticationMocks.getIdToken
      .mockResolvedValueOnce({ token: 'first-user-token' })
      .mockResolvedValueOnce({ token: 'second-user-token' });
    window.localStorage.setItem(
      'allplays-native-auth-session',
      JSON.stringify({
        uid: 'first-user',
        email: 'first@example.com',
        provider: 'native-plugin'
      })
    );

    await expect(getNativeAuthIdToken(false)).resolves.toBe('first-user-token');
    window.localStorage.setItem(
      'allplays-native-auth-session',
      JSON.stringify({
        uid: 'second-user',
        email: 'second@example.com',
        provider: 'native-plugin'
      })
    );

    await expect(getNativeAuthIdToken(false)).resolves.toBe('second-user-token');
    expect(nativeAuthenticationMocks.getIdToken).toHaveBeenCalledTimes(2);
  });

  it('rejects a token when the persisted uid does not match the native Firebase user', async () => {
    window.localStorage.setItem(
      'allplays-native-auth-session',
      JSON.stringify({
        uid: 'persisted-user',
        email: 'persisted@example.com',
        provider: 'native-plugin'
      })
    );
    nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({
      user: { uid: 'different-native-user', email: 'different@example.com' }
    });
    nativeAuthenticationMocks.getIdToken.mockResolvedValue({ token: 'wrong-user-token' });

    await expect(getNativeAuthIdToken(false)).rejects.toThrow('Native Firebase auth session does not match the saved app session.');
    expect(nativeAuthenticationMocks.getIdToken).not.toHaveBeenCalled();
  });

  it('does not return a cached token after the native user diverges without an auth event', async () => {
    window.localStorage.setItem(
      'allplays-native-auth-session',
      JSON.stringify({
        uid: 'persisted-user',
        email: 'persisted@example.com',
        provider: 'native-plugin'
      })
    );
    nativeAuthenticationMocks.getIdToken.mockResolvedValue({ token: 'persisted-user-token' });

    await expect(getNativeAuthIdToken(false)).resolves.toBe('persisted-user-token');
    nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({
      user: { uid: 'different-native-user', email: 'different@example.com' }
    });

    await expect(getNativeAuthIdToken(false)).rejects.toThrow('Native Firebase auth session does not match the saved app session.');
    expect(nativeAuthenticationMocks.getIdToken).toHaveBeenCalledTimes(1);
  });

  it('invalidates a reusable token when the native Firebase auth state changes', async () => {
    nativeAuthenticationMocks.getIdToken
      .mockResolvedValueOnce({ token: 'first-user-token' })
      .mockResolvedValueOnce({ token: 'second-user-token' });
    window.localStorage.setItem(
      'allplays-native-auth-session',
      JSON.stringify({
        uid: 'first-user',
        email: 'first@example.com',
        provider: 'native-plugin'
      })
    );

    await expect(getNativeAuthIdToken(false)).resolves.toBe('first-user-token');
    const authStateListener = nativeAuthenticationMocks.addListener.mock.calls.find(([eventName]) => eventName === 'authStateChange')?.[1];
    expect(authStateListener).toBeTypeOf('function');

    window.localStorage.setItem(
      'allplays-native-auth-session',
      JSON.stringify({
        uid: 'second-user',
        email: 'second@example.com',
        provider: 'native-plugin'
      })
    );
    authStateListener({ user: { uid: 'second-user' } });

    await expect(getNativeAuthIdToken(false)).resolves.toBe('second-user-token');
    expect(nativeAuthenticationMocks.getIdToken).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('rechecks an initial native auth event without accepting a changed principal (changed=%s)', async (changed) => {
    window.localStorage.setItem('allplays-native-auth-session', JSON.stringify({ uid: 'parent', provider: 'native-plugin' }));
    nativeAuthenticationMocks.getIdToken.mockResolvedValue({ token: 'parent-token' });
    await getNativeAuthIdToken(false);
    const listener = nativeAuthenticationMocks.addListener.mock.calls.find(([event]) => event === 'authStateChange')?.[1];
    nativeAuthenticationMocks.getCurrentUser.mockImplementationOnce(async () => {
      listener({ user: { uid: changed ? 'other-parent' : 'parent' } });
      return { user: { uid: 'parent' } };
    });
    nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({ user: { uid: changed ? 'other-parent' : 'parent' } });
    nativeAuthenticationMocks.getIdToken.mockClear();
    if (changed) {
      await expect(getNativeAuthIdToken(false)).rejects.toThrow('does not match');
      expect(nativeAuthenticationMocks.getIdToken).not.toHaveBeenCalled();
    } else {
      await expect(getNativeAuthIdToken(false)).resolves.toBe('parent-token');
      expect(nativeAuthenticationMocks.getIdToken).toHaveBeenCalledOnce();
    }
  });

  it('bounds the initial auth-event recheck and never requests a token during repeated changes', async () => {
    window.localStorage.setItem('allplays-native-auth-session', JSON.stringify({ uid: 'parent', provider: 'native-plugin' }));
    nativeAuthenticationMocks.getIdToken.mockResolvedValue({ token: 'parent-token' });
    await getNativeAuthIdToken(false);
    const listener = nativeAuthenticationMocks.addListener.mock.calls.find(([event]) => event === 'authStateChange')?.[1];
    nativeAuthenticationMocks.getCurrentUser.mockClear().mockImplementation(async () => {
      listener({ user: { uid: 'parent' } });
      return { user: { uid: 'parent' } };
    });
    nativeAuthenticationMocks.getIdToken.mockClear();
    await expect(getNativeAuthIdToken(false)).rejects.toThrow('session changed');
    expect(nativeAuthenticationMocks.getCurrentUser).toHaveBeenCalledTimes(2);
    expect(nativeAuthenticationMocks.getIdToken).not.toHaveBeenCalled();
  });

  it('clears the reusable token at sign-out', async () => {
    nativeAuthenticationMocks.getIdToken
      .mockResolvedValueOnce({ token: 'before-sign-out' })
      .mockResolvedValueOnce({ token: 'after-sign-in' });
    const session = {
      uid: 'returning-user',
      email: 'returning@example.com',
      provider: 'native-plugin'
    };
    window.localStorage.setItem('allplays-native-auth-session', JSON.stringify(session));

    await expect(getNativeAuthIdToken(false)).resolves.toBe('before-sign-out');
    await signOut();
    window.localStorage.setItem('allplays-native-auth-session', JSON.stringify(session));

    await expect(getNativeAuthIdToken(false)).resolves.toBe('after-sign-in');
    expect(nativeAuthenticationMocks.getIdToken).toHaveBeenCalledTimes(2);
  });

  it('keeps a newer forced token when an older read resolves afterward', async () => {
    window.localStorage.setItem(
      'allplays-native-auth-session',
      JSON.stringify({
        uid: 'native-plugin-user',
        email: 'native@example.com',
        provider: 'native-plugin'
      })
    );
    nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({
      user: {
        uid: 'native-plugin-user',
        email: 'native@example.com'
      }
    });
    let resolveOlderToken!: (value: { token: string }) => void;
    nativeAuthenticationMocks.getIdToken
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOlderToken = resolve;
          })
      )
      .mockResolvedValueOnce({ token: 'newer-forced-token' });

    const olderRead = getNativeAuthIdToken(false);
    await expect(getNativeAuthIdToken(true)).resolves.toBe('newer-forced-token');
    resolveOlderToken({ token: 'older-read-token' });
    await expect(olderRead).resolves.toBe('older-read-token');

    await expect(getNativeAuthIdToken(false)).resolves.toBe('newer-forced-token');
    expect(nativeAuthenticationMocks.getIdToken).toHaveBeenCalledTimes(2);
  });
});

describe('native WebView Firebase auth bridge', () => {
  let bridge: typeof import('./authService');

  beforeEach(async () => {
    vi.resetModules();
    bridge = await import('./authService');
    authState.currentUser = null;
    window.localStorage.clear();
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
    nativeAuthenticationMocks.addListener.mockResolvedValue({ remove: vi.fn() });
    nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({
      user: { uid: 'native-user', email: 'native@example.com' }
    });
    nativeAuthenticationMocks.getIdToken.mockResolvedValue({ token: 'verified-native-id-token' });
    window.localStorage.setItem(
      'allplays-native-auth-session',
      JSON.stringify({
        uid: 'native-user',
        email: 'native@example.com',
        provider: 'native-plugin'
      })
    );
  });

  afterEach(async () => {
    await bridge.signOut();
    window.localStorage.clear();
  });

  it('coalesces startup and signs the WebView SDK into the exact native account', async () => {
    let resolveCallable!: (value: { customToken: string }) => void;
    nativeCallableMocks.callNativeFirebaseFunctionWithAuth.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCallable = resolve;
        })
    );

    const first = bridge.ensureNativeWebViewAuthSession('native-user');
    const second = bridge.ensureNativeWebViewAuthSession('native-user');
    await vi.waitFor(() => {
      expect(nativeCallableMocks.callNativeFirebaseFunctionWithAuth).toHaveBeenCalledTimes(1);
    });
    resolveCallable({ customToken: 'caller-bound-custom-token' });

    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ uid: 'native-user' }),
      expect.objectContaining({ uid: 'native-user' })
    ]);
    expect(nativeCallableMocks.callNativeFirebaseFunctionWithAuth).toHaveBeenCalledWith(
      'createNativeWebAuthToken',
      {},
      {
        projectId: 'allplays-test',
        idToken: 'verified-native-id-token'
      },
      {
        timeoutMs: 15000,
        errorLabel: 'Native WebView authentication'
      }
    );
    expect(webAuthRuntimeMocks.exchangeWebViewUser).toHaveBeenCalledWith('caller-bound-custom-token');
  });

  it('never trims or conflates opaque native Firebase uids', async () => {
    const opaqueUid = ' tenant/user ';
    window.localStorage.setItem(
      'allplays-native-auth-session',
      JSON.stringify({
        uid: opaqueUid,
        email: 'native@example.com',
        provider: 'native-plugin'
      })
    );
    nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({
      user: { uid: opaqueUid, email: 'native@example.com' }
    });
    authState.currentUser = { uid: opaqueUid.trim() } as never;

    await expect(bridge.ensureNativeWebViewAuthSession(opaqueUid)).resolves.toEqual(expect.objectContaining({ uid: opaqueUid }));

    expect(webAuthRuntimeMocks.signOut).toHaveBeenCalledWith(authState);
    expect(nativeCallableMocks.callNativeFirebaseFunctionWithAuth).toHaveBeenCalledTimes(1);
    expect(webAuthRuntimeMocks.exchangeWebViewUser).toHaveBeenCalledTimes(1);
    expect(bridge.getNativeAuthUserId()).toBe(opaqueUid);
  });

  it('allows a delayed custom-token response and retries one timed-out attempt', async () => {
    nativeCallableMocks.callNativeFirebaseFunctionWithAuth
      .mockRejectedValueOnce(new Error('Native WebView authentication timed out.'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            window.setTimeout(() => resolve({ customToken: 'delayed-custom-token' }), 4000);
          })
      );
    vi.useFakeTimers();

    try {
      const pending = bridge.ensureNativeWebViewAuthSession('native-user');
      await vi.advanceTimersByTimeAsync(4000);

      await expect(pending).resolves.toEqual(expect.objectContaining({ uid: 'native-user' }));
      expect(nativeCallableMocks.callNativeFirebaseFunctionWithAuth).toHaveBeenCalledTimes(2);
      expect(nativeCallableMocks.callNativeFirebaseFunctionWithAuth).toHaveBeenLastCalledWith(
        'createNativeWebAuthToken',
        {},
        expect.any(Object),
        expect.objectContaining({ timeoutMs: 15000 })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not publish an unconfirmed WebView account', async () => {
    webAuthRuntimeMocks.exchangeWebViewUser.mockResolvedValueOnce({ uid: 'different-user' });

    await expect(bridge.ensureNativeWebViewAuthSession('native-user')).rejects.toThrow('did not match the current account');
    expect(webAuthRuntimeMocks.updateCurrentUser).not.toHaveBeenCalled();
    expect(authState.currentUser).toBeNull();
  });

  it('treats the native plugin identity as authoritative over a stale WebView user', () => {
    authState.currentUser = { uid: 'stale-web-user' } as never;
    expect(bridge.getNativeAuthUserId()).toBe('native-user');
  });
});

describe('reloadCurrentUser', () => {
  beforeEach(() => {
    authState.currentUser = null;
  });

  afterEach(() => {
    authState.currentUser = null;
  });

  it('forces a fresh ID token before returning a newly verified web user', async () => {
    const getIdToken = vi.fn().mockResolvedValue('fresh-verified-token');
    const user = {
      emailVerified: false,
      getIdToken,
      reload: vi.fn(async () => {
        user.emailVerified = true;
      })
    };
    authState.currentUser = user as any;

    await expect(reloadCurrentUser()).resolves.toBe(true);

    expect(user.reload).toHaveBeenCalledTimes(1);
    expect(getIdToken).toHaveBeenCalledWith(true);
    expect(user.reload.mock.invocationCallOrder[0]).toBeLessThan(getIdToken.mock.invocationCallOrder[0]);
  });

  it('does not report verification when the required token refresh fails', async () => {
    const tokenError = new Error('token refresh failed');
    authState.currentUser = {
      emailVerified: true,
      reload: vi.fn().mockResolvedValue(undefined),
      getIdToken: vi.fn().mockRejectedValue(tokenError)
    } as any;

    await expect(reloadCurrentUser()).rejects.toBe(tokenError);
  });
});

describe('auth email validation', () => {
  it('rejects Firebase-invalid emails before they reach the auth SDK', () => {
    expect(isValidAuthEmail('p@paulsnider')).toBe(false);
    expect(isValidAuthEmail('player@example.com')).toBe(true);
  });

  it('maps Firebase invalid-email errors to app copy', () => {
    expect(
      describeAuthError({
        code: 'auth/invalid-email',
        message: 'Firebase: Error (auth/invalid-email).'
      })
    ).toBe('Enter a valid email address.');
  });

  it('does not disclose whether a sign-in email belongs to an account', () => {
    expect(describeAuthError({ code: 'auth/user-not-found' })).toBe('Email or password is incorrect.');
  });

  it('maps REST too-many-attempts responses to the throttle message', () => {
    expect(describeAuthError({ restCode: 'TOO_MANY_ATTEMPTS_TRY_LATER' })).toBe('Too many attempts. Wait a few minutes and try again.');
    expect(describeAuthError({ code: 'auth/too-many-requests' })).toBe('Too many attempts. Wait a few minutes and try again.');
  });

  it('distinguishes offline, timeout, and reachable-network authentication failures', () => {
    expect(classifyAuthConnectivity({ code: 'auth/network-request-failed' }, false)).toBe('offline');
    expect(
      classifyAuthConnectivity(
        {
          code: 'auth/network-request-failed',
          message: 'Sign-in timed out.'
        },
        true
      )
    ).toBe('timeout');
    expect(classifyAuthConnectivity({ code: 'auth/network-request-failed' }, true)).toBe('service-unreachable');
  });

  it('gives network failures retryable guidance without exposing implementation details', () => {
    expect(
      describeAuthError({
        code: 'auth/network-request-failed',
        message: 'Sign-in timed out.'
      })
    ).toBe('Sign-in services took too long to respond. Try again.');
    expect(describeAuthError({ code: 'auth/network-request-failed' })).toBe(
      'ALL PLAYS could not reach sign-in services. Check your connection and try again.'
    );
  });
});

describe('resendVerificationEmail', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.clearAllMocks();
    authState.currentUser = null;
  });

  afterEach(() => {
    authState.currentUser = null;
  });

  it('queues the verification email through the Resend-backed callable', async () => {
    const reload = vi.fn().mockResolvedValue(undefined);
    authState.currentUser = { uid: 'coach', reload, email: 'coach@allplays.ai' } as any;
    legacyAuthEmailMocks.queueCurrentUserVerificationEmail.mockResolvedValue({ queued: true });

    await resendVerificationEmail();

    expect(reload).toHaveBeenCalled();
    expect(legacyAuthEmailMocks.queueCurrentUserVerificationEmail).toHaveBeenCalledWith();
  });

  it('carries only the signed-in account’s pending invite and preserves safe destinations (#5200)', async () => {
    authState.currentUser = { uid: 'parent', reload: vi.fn() } as any;
    rememberPendingInvite('ABCDEFGH', 'parent_invite', 'parent');
    const queue = legacyAuthEmailMocks.queueCurrentUserVerificationEmail;

    await resendVerificationEmail();
    expect(queue).toHaveBeenLastCalledWith('', '/accept-invite?code=ABCDEFGH&type=parent');
    await resendVerificationEmail('/schedule?teamId=team-1');
    expect(queue).toHaveBeenLastCalledWith('', '/accept-invite?code=ABCDEFGH&type=parent&next=%2Fschedule%3FteamId%3Dteam-1');

    authState.currentUser = { uid: 'other', reload: vi.fn() } as any;
    expect(readPendingInvite('other').code).toBe('');
    await resendVerificationEmail('/teams');
    expect(queue).toHaveBeenLastCalledWith('', '/teams');
    await resendVerificationEmail('/accept-invite?code=ABCDEFGH&type=parent');
    expect(queue).toHaveBeenLastCalledWith();
    clearPendingInvite();
  });

  it('does not infer ownership from legacy, unbound or replaced browser data', async () => {
    authState.currentUser = { uid: 'parent', reload: vi.fn() } as any;
    const queue = legacyAuthEmailMocks.queueCurrentUserVerificationEmail;
    window.localStorage.setItem('inviteCode', 'OLD12345');
    await resendVerificationEmail();
    expect(queue).toHaveBeenLastCalledWith();
    rememberPendingInvite('ABCDEFGH', 'parent');
    await resendVerificationEmail();
    expect(queue).toHaveBeenLastCalledWith();
    rememberPendingInvite('ABCDEFGH', 'parent', 'parent');
    window.localStorage.setItem('allplays-app-pending-invite-code', 'OTHER123');
    await resendVerificationEmail();
    expect(queue).toHaveBeenLastCalledWith();
    clearPendingInvite();
  });

  it.each(['reload', 'adapter'] as const)('rechecks the invite after async %s work', async (stage) => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    if (stage === 'adapter') {
      vi.mocked(loadLegacyAuthEmail).mockImplementationOnce(async () => {
        await blocked;
        return legacyAuthEmailMocks;
      });
    }
    authState.currentUser = { uid: 'parent', reload: stage === 'reload' ? () => blocked : vi.fn() } as any;
    rememberPendingInvite('ABCDEFGH', 'parent', 'parent');
    const pending = resendVerificationEmail('/teams');
    await Promise.resolve();
    rememberPendingInvite('NEWCODE1', 'household', 'parent');
    release();
    await pending;
    const queue = legacyAuthEmailMocks.queueCurrentUserVerificationEmail;
    expect(queue).toHaveBeenLastCalledWith('', '/teams');

    await resendVerificationEmail();
    expect(queue).toHaveBeenLastCalledWith('', '/accept-invite?code=NEWCODE1&type=household');
  });

  it.each(['clear', 'account switch'] as const)('handles %s while loading the mail adapter', async (change) => {
    let release!: () => void;
    const loading = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(loadLegacyAuthEmail).mockImplementationOnce(async () => {
      await loading;
      return legacyAuthEmailMocks;
    });
    authState.currentUser = { uid: 'parent' } as any;
    rememberPendingInvite('ABCDEFGH', 'parent', 'parent');
    const pending = resendVerificationEmail('/teams');
    await Promise.resolve();
    if (change === 'clear') {
      clearPendingInvite();
      release();
      await pending;
      expect(legacyAuthEmailMocks.queueCurrentUserVerificationEmail).toHaveBeenCalledWith('', '/teams');
    } else {
      authState.currentUser = { uid: 'other' } as any;
      release();
      await expect(pending).rejects.toThrow('The signed-in account changed.');
      expect(legacyAuthEmailMocks.queueCurrentUserVerificationEmail).not.toHaveBeenCalled();
    }
  });

  it('does not send the original account’s invite after a switch during reload', async () => {
    rememberPendingInvite('ABCDEFGH', 'parent', 'parent');
    authState.currentUser = {
      uid: 'parent',
      reload: async () => {
        authState.currentUser = { uid: 'other' } as any;
      }
    } as any;
    await expect(resendVerificationEmail()).rejects.toThrow();
    expect(legacyAuthEmailMocks.queueCurrentUserVerificationEmail).not.toHaveBeenCalled();
    clearPendingInvite();
  });

  it.each([
    ['static Diamond viewer', '/live-game-diamond-v2.html?teamId=team%2Fone&gameId=game+one&replay=true'],
    ['family fee', '/parent-tools/fees?teamId=team-1&batchId=batch-1&recipientId=recipient-1'],
    ['schedule', '/schedule?teamId=team-1&eventId=event-1']
  ])('preserves a validated %s next when resending verification', async (_label, nextRoute) => {
    const reload = vi.fn().mockResolvedValue(undefined);
    authState.currentUser = { uid: 'coach', reload, email: 'coach@allplays.ai' } as any;
    legacyAuthEmailMocks.queueCurrentUserVerificationEmail.mockResolvedValue({ queued: true });

    await resendVerificationEmail(nextRoute);

    expect(legacyAuthEmailMocks.queueCurrentUserVerificationEmail).toHaveBeenCalledWith('', nextRoute);
  });

  it.each(['https://evil.example/viewer', '//evil.example/viewer', '/\\evil.example/viewer', `/${'a'.repeat(600)}`])(
    'drops an unsafe verification next route before queueing: %s',
    async (unsafeRoute) => {
      const reload = vi.fn().mockResolvedValue(undefined);
      authState.currentUser = { uid: 'coach', reload, email: 'coach@allplays.ai' } as any;
      legacyAuthEmailMocks.queueCurrentUserVerificationEmail.mockResolvedValue({ queued: true });

      await resendVerificationEmail(unsafeRoute);

      expect(legacyAuthEmailMocks.queueCurrentUserVerificationEmail).toHaveBeenCalledWith();
    }
  );
});

describe('sendResetEmail', () => {
  beforeEach(() => {
    legacyAuthEmailMocks.queuePasswordResetEmail.mockReset();
  });

  it('normalizes the email and queues it through the Resend-backed callable', async () => {
    legacyAuthEmailMocks.queuePasswordResetEmail.mockResolvedValue({ queued: true });

    await sendResetEmail(' Player@Example.COM ');

    expect(legacyAuthEmailMocks.queuePasswordResetEmail).toHaveBeenCalledWith('player@example.com');
  });

  it('accepts the server-neutral response for a missing account', async () => {
    legacyAuthEmailMocks.queuePasswordResetEmail.mockResolvedValue({ queued: true });

    await expect(sendResetEmail('missing@example.com')).resolves.toBeUndefined();
  });

  it('preserves actionable reset failures', async () => {
    const error = { code: 'functions/resource-exhausted' };
    legacyAuthEmailMocks.queuePasswordResetEmail.mockRejectedValue(error);

    await expect(sendResetEmail('player@example.com')).rejects.toBe(error);
  });
});

describe('hydrateFirebaseUser', () => {
  beforeEach(() => {
    authState.currentUser = null;
    legacyAuthMocks.getUserProfile.mockReset();
    legacyAuthMocks.listMyParentMembershipRequests.mockReset();
    legacyAuthMocks.updateUserProfile.mockReset();
    legacyAuthMocks.getUserTeams.mockReset();
    profileRestMocks.loadAuthProfileViaRest.mockReset();
    parentMembershipMocks.mergeApprovedParentMembershipRequests.mockReset();
    legacyAuthMocks.getUserProfile.mockResolvedValue({
      email: 'coach@example.com',
      coachOf: ['team-1']
    });
    legacyAuthMocks.listMyParentMembershipRequests.mockResolvedValue([]);
    legacyAuthMocks.readUserProfile.mockReset().mockImplementation(async (uid) => ({
      value: await legacyAuthMocks.getUserProfile(uid),
      serverConfirmed: true
    }));
    legacyAuthMocks.readMyParentMembershipRequests.mockReset().mockImplementation(async (uid) => ({
      value: await legacyAuthMocks.listMyParentMembershipRequests(uid),
      serverConfirmed: true
    }));
    legacyAuthMocks.getUserTeams.mockResolvedValue([]);
    profileRestMocks.loadAuthProfileViaRest.mockResolvedValue(null);
    parentMembershipMocks.mergeApprovedParentMembershipRequests.mockReturnValue({
      changed: false
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('loads stored profile roles for native REST fallback users before routing decisions', async () => {
    const hydrated = await hydrateFirebaseUser({
      uid: 'coach-1',
      email: 'coach@example.com',
      displayName: 'Coach Example',
      emailVerified: true,
      isNativeRestSession: true
    });

    expect(legacyAuthMocks.getUserProfile).toHaveBeenCalledWith('coach-1');
    expect(hydrated.user.roles).toContain('coach');
    expect(hydrated.user.roles).not.toEqual(['parent']);
    expect(hydrated.profileHydration).toBe('success');
  });

  it('does not restore an absent Auth email from a stale profile document', async () => {
    legacyAuthMocks.getUserProfile.mockResolvedValue({
      email: 'former-admin@example.com',
      coachOf: ['team-1']
    });

    const hydrated = await hydrateFirebaseUser({
      uid: 'former-admin',
      email: '',
      emailVerified: false
    });

    expect(hydrated.profile.email).toBe('former-admin@example.com');
    expect(hydrated.user.email).toBe('');
  });

  it('marks auth identity data as fallback when the profile document cannot be loaded', async () => {
    legacyAuthMocks.getUserProfile.mockRejectedValue(new Error('profile unavailable'));
    profileRestMocks.loadAuthProfileViaRest.mockRejectedValue(new Error('REST profile unavailable'));

    const hydrated = await hydrateFirebaseUser({
      uid: 'coach-1',
      email: 'coach@example.com'
    });

    expect(hydrated.profile).toEqual(expect.objectContaining({ email: 'coach@example.com' }));
    expect(hydrated.profileHydration).toBe('fallback');
  });

  it('queries owned teams and merges them when the stored coachOf list is already non-empty', async () => {
    legacyAuthMocks.getUserTeams.mockResolvedValue([
      { id: 'team-1', name: 'Current Team' },
      { id: 'team-2', name: 'Vipers' }
    ]);

    const hydrated = await hydrateFirebaseUser({
      uid: 'coach-1',
      email: 'coach@example.com'
    });

    expect(legacyAuthMocks.getUserTeams).toHaveBeenCalledWith('coach-1');
    expect(hydrated.profile.coachOf).toEqual(['team-1', 'team-2']);
    expect(hydrated.user.coachOf).toEqual(['team-1', 'team-2']);
  });

  it('includes a delayed approved-membership repair in the current hydration result', async () => {
    let resolveMembershipRequests: ((value: unknown[]) => void) | undefined;
    legacyAuthMocks.listMyParentMembershipRequests.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveMembershipRequests = resolve;
        })
    );
    parentMembershipMocks.mergeApprovedParentMembershipRequests.mockReturnValue({
      changed: true,
      userUpdate: {
        roles: ['member', 'parent'],
        parentOf: [{ teamId: 'team-2', playerId: 'player-2' }]
      }
    });

    const hydration = hydrateFirebaseUser({ uid: 'parent-1', email: 'parent@example.com' });
    await vi.waitFor(() => expect(resolveMembershipRequests).toBeTypeOf('function'));
    resolveMembershipRequests?.([{ status: 'approved', teamId: 'team-2' }]);

    await expect(hydration).resolves.toEqual(
      expect.objectContaining({
        user: expect.objectContaining({
          parentOf: [{ teamId: 'team-2', playerId: 'player-2' }]
        })
      })
    );
  });

  it('includes delayed ownerId team discovery in the current hydration result', async () => {
    let resolveOwnedTeams: ((value: Array<{ id: string; name: string }>) => void) | undefined;
    legacyAuthMocks.getUserProfile.mockResolvedValue({ email: 'coach@example.com' });
    legacyAuthMocks.getUserTeams.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveOwnedTeams = resolve;
        })
    );

    const hydration = hydrateFirebaseUser({ uid: 'coach-1', email: 'coach@example.com' });
    await vi.waitFor(() => expect(resolveOwnedTeams).toBeTypeOf('function'));
    resolveOwnedTeams?.([{ id: 'team-owned', name: 'Vipers' }]);

    await expect(hydration).resolves.toEqual(
      expect.objectContaining({
        user: expect.objectContaining({ coachOf: ['team-owned'] })
      })
    );
  });

  it('publishes an approved-membership repair without waiting for stalled persistence', async () => {
    vi.useFakeTimers();
    let resolveMembershipRequests: ((value: unknown[]) => void) | undefined;
    const onAccessEnriched = vi.fn();
    legacyAuthMocks.getUserProfile.mockResolvedValue({ email: 'parent@example.com', roles: ['member'] });
    legacyAuthMocks.listMyParentMembershipRequests.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveMembershipRequests = resolve;
        })
    );
    parentMembershipMocks.mergeApprovedParentMembershipRequests.mockReturnValue({
      changed: true,
      userUpdate: { roles: ['member', 'parent'], parentOf: [{ teamId: 'team-late', playerId: 'player-late' }] }
    });
    legacyAuthMocks.updateUserProfile.mockImplementation(() => new Promise(() => {}));

    const hydrationPromise = hydrateFirebaseUser({ uid: 'parent-1', email: 'parent@example.com' }, { onAccessEnriched });
    await vi.advanceTimersByTimeAsync(1500);
    const hydrated = await hydrationPromise;
    expect(hydrated.user.parentOf).toEqual([]);
    resolveMembershipRequests?.([{ status: 'approved', teamId: 'team-late' }]);

    await vi.waitFor(() =>
      expect(onAccessEnriched).toHaveBeenCalledWith(
        expect.objectContaining({
          user: expect.objectContaining({
            roles: expect.arrayContaining(['parent']),
            parentOf: [{ teamId: 'team-late', playerId: 'player-late' }]
          }),
          profile: expect.objectContaining({
            parentOf: [{ teamId: 'team-late', playerId: 'player-late' }]
          })
        })
      )
    );
    expect(hydrated.user.parentOf).toEqual([]);
    expect(legacyAuthMocks.updateUserProfile).toHaveBeenCalledWith(
      'parent-1',
      expect.objectContaining({
        parentOf: [{ teamId: 'team-late', playerId: 'player-late' }]
      })
    );
  });

  it('publishes owned-team discovery that settles after the access timeout', async () => {
    vi.useFakeTimers();
    let resolveOwnedTeams: ((value: Array<{ id: string }>) => void) | undefined;
    const onAccessEnriched = vi.fn();
    legacyAuthMocks.getUserProfile.mockResolvedValue({ email: 'coach@example.com' });
    legacyAuthMocks.getUserTeams.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveOwnedTeams = resolve;
        })
    );

    const hydrationPromise = hydrateFirebaseUser({ uid: 'coach-1', email: 'coach@example.com' }, { onAccessEnriched });
    await vi.advanceTimersByTimeAsync(1500);
    const hydrated = await hydrationPromise;
    expect(hydrated.user.coachOf).toEqual([]);
    resolveOwnedTeams?.([{ id: 'team-late' }]);

    await vi.waitFor(() =>
      expect(onAccessEnriched).toHaveBeenCalledWith(
        expect.objectContaining({
          user: expect.objectContaining({ coachOf: ['team-late'] }),
          profile: expect.objectContaining({ coachOf: ['team-late'] })
        })
      )
    );
    expect(hydrated.user.coachOf).toEqual([]);
  });

  it('starts independent account bootstrap reads before any one read resolves', async () => {
    let resolveProfile: ((value: Record<string, unknown>) => void) | undefined;
    let resolveMembershipRequests: ((value: unknown[]) => void) | undefined;
    let resolveOwnedTeams: ((value: Array<{ id: string; name: string }>) => void) | undefined;
    legacyAuthMocks.getUserProfile.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveProfile = resolve;
        })
    );
    legacyAuthMocks.listMyParentMembershipRequests.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveMembershipRequests = resolve;
        })
    );
    legacyAuthMocks.getUserTeams.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveOwnedTeams = resolve;
        })
    );

    const hydration = hydrateFirebaseUser({
      uid: 'coach-1',
      email: 'coach@example.com'
    });

    await vi.waitFor(() => expect(legacyAuthMocks.getUserProfile).toHaveBeenCalledTimes(1));
    try {
      expect(legacyAuthMocks.listMyParentMembershipRequests).toHaveBeenCalledWith('coach-1');
      expect(legacyAuthMocks.getUserTeams).toHaveBeenCalledWith('coach-1');
    } finally {
      resolveProfile?.({ email: 'coach@example.com', coachOf: ['team-1'] });
      await vi.waitFor(() => expect(resolveMembershipRequests).toBeTypeOf('function'));
      resolveMembershipRequests?.([]);
      await vi.waitFor(() => expect(resolveOwnedTeams).toBeTypeOf('function'));
      resolveOwnedTeams?.([{ id: 'team-2', name: 'Vipers' }]);
      await hydration;
    }
  });

  it('returns after the profile is authoritative even when supplementary repair reads remain stalled', async () => {
    vi.useFakeTimers();
    legacyAuthMocks.listMyParentMembershipRequests.mockImplementation(() => new Promise(() => {}));
    legacyAuthMocks.getUserTeams.mockImplementation(() => new Promise(() => {}));

    const hydration = hydrateFirebaseUser({
      uid: 'coach-1',
      email: 'coach@example.com'
    });
    await vi.advanceTimersByTimeAsync(1499);
    let settled = false;
    void hydration.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(hydration).resolves.toEqual(
      expect.objectContaining({
        user: expect.objectContaining({ uid: 'coach-1', coachOf: ['team-1'] }),
        profileHydration: 'success'
      })
    );
  });

  it('starts the access deadline beside a slow profile read instead of adding another wait', async () => {
    vi.useFakeTimers();
    legacyAuthMocks.getUserProfile.mockImplementation(() => new Promise(() => {}));
    legacyAuthMocks.listMyParentMembershipRequests.mockImplementation(() => new Promise(() => {}));
    legacyAuthMocks.getUserTeams.mockImplementation(() => new Promise(() => {}));
    profileRestMocks.loadAuthProfileViaRest.mockResolvedValue({
      email: 'coach@example.com',
      coachOf: ['team-rest']
    });

    const hydration = hydrateFirebaseUser({
      uid: 'coach-1',
      email: 'coach@example.com',
      getIdToken: vi.fn().mockResolvedValue('token')
    });
    let settled = false;
    void hydration.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(1499);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await expect(hydration).resolves.toEqual(
      expect.objectContaining({
        user: expect.objectContaining({ coachOf: ['team-rest'] }),
        profileHydration: 'success'
      })
    );
  });

  it.each(['approved', 'empty', 'pending-only', 'rejected', 'merge failed'] as const)(
    'hands off a late %s membership result through the real auth hook',
    async (outcome) => {
      vi.useFakeTimers();
      vi.mocked(Capacitor.isNativePlatform).mockReturnValueOnce(false);
      authObserverMocks.onAuthStateChanged.mockImplementationOnce((_auth, observe) => {
        observe({ uid: 'user-1' });
        return vi.fn();
      });
      let resolveMembership!: (value: unknown[]) => void;
      let rejectMembership!: (reason: Error) => void;
      let resolveTeams!: (value: unknown[]) => void;
      legacyAuthMocks.listMyParentMembershipRequests.mockImplementation(() => new Promise((resolve, reject) => {
        resolveMembership = resolve;
        rejectMembership = reject;
      }));
      legacyAuthMocks.getUserTeams.mockImplementation(() => new Promise((resolve) => { resolveTeams = resolve; }));
      const parentOf = [{ teamId: 'team-2', playerId: 'player-1' }];
      if (outcome === 'approved') {
        parentMembershipMocks.mergeApprovedParentMembershipRequests.mockReturnValue({
          changed: true, userUpdate: { parentOf }
        });
      } else if (outcome === 'merge failed') {
        parentMembershipMocks.mergeApprovedParentMembershipRequests.mockImplementation(() => {
          throw new Error('merge unavailable');
        });
      }
      const { result } = renderHook(() => useAuth());
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(result.current).toMatchObject({ loading: false, parentLinkStatus: 'pending' });

      await act(async () => { resolveTeams([{ id: 'team-owned' }]); });
      expect(result.current.user?.coachOf).toEqual(['team-1', 'team-owned']);
      expect(result.current.parentLinkStatus).toBe('pending');

      await act(async () => {
        if (outcome === 'rejected') rejectMembership(new Error('offline'));
        else resolveMembership(outcome === 'empty' || outcome === 'merge failed' ? [] : [
          { status: outcome === 'approved' ? 'approved' : 'pending', ...parentOf[0] }
        ]);
      });
      expect(result.current).toMatchObject({
        parentLinkStatus: outcome === 'rejected' || outcome === 'merge failed' ? 'failed' : 'ready',
        user: { parentOf: outcome === 'approved' ? parentOf : [], coachOf: ['team-1', 'team-owned'] }
      });
      expect(result.current.profile).not.toHaveProperty('parentLinkStatus');
      if (outcome === 'approved') {
        expect(legacyAuthMocks.updateUserProfile).toHaveBeenCalledExactlyOnceWith('user-1', { parentOf });
      } else {
        expect(legacyAuthMocks.updateUserProfile).not.toHaveBeenCalled();
      }
    }
  );

  it.each([true, false])('only a successful profile fallback confirms empty (REST success: %s)', async (restSuccess) => {
    legacyAuthMocks.getUserProfile.mockRejectedValue(new Error('SDK unavailable'));
    if (restSuccess) profileRestMocks.loadAuthProfileViaRest.mockResolvedValue(null);
    else profileRestMocks.loadAuthProfileViaRest.mockRejectedValue(new Error('REST unavailable'));
    const hydrated = await hydrateFirebaseUser({ uid: 'user-1' });
    expect(hydrated.parentLinkStatus).toBe(restSuccess ? 'ready' : 'failed');
    expect(hydrated.user.parentOf).toEqual([]);
  });

  it.each(['membership', 'profile'] as const)(
    'offers recovery on an online cache-only %s read and publishes links on retry',
    async (cachedRead) => {
      vi.mocked(Capacitor.isNativePlatform).mockReturnValueOnce(false).mockReturnValueOnce(false);
      const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
      try {
        const currentUser = { uid: 'user-1' };
        const observeCurrentUser = (_auth: unknown, observe: (user: typeof currentUser) => void) => {
          observe(currentUser);
          return vi.fn();
        };
        authObserverMocks.onAuthStateChanged
          .mockImplementationOnce(observeCurrentUser)
          .mockImplementationOnce(observeCurrentUser);
        if (cachedRead === 'membership') {
          legacyAuthMocks.readMyParentMembershipRequests.mockResolvedValueOnce({ value: [], serverConfirmed: false });
        } else {
          legacyAuthMocks.readUserProfile.mockResolvedValueOnce({ value: null, serverConfirmed: false });
        }
        const { result } = renderHook(() => useAuth());
        await act(async () => {});
        expect(result.current.loading).toBe(false);
        expect(result.current).toMatchObject({ parentLinkStatus: 'failed', user: { parentOf: [] } });

        const parentOf = [{ teamId: 'team-2', playerId: 'player-1' }];
        const requests = [{ status: 'approved', ...parentOf[0] }];
        legacyAuthMocks.listMyParentMembershipRequests.mockResolvedValueOnce(requests);
        parentMembershipMocks.mergeApprovedParentMembershipRequests.mockReturnValueOnce({
          changed: true, userUpdate: { parentOf }
        });
        await act(async () => { await result.current.refresh(); });

        expect(parentMembershipMocks.mergeApprovedParentMembershipRequests).toHaveBeenLastCalledWith(
          expect.any(Object), requests
        );
        expect(result.current).toMatchObject({ parentLinkStatus: 'ready', user: { parentOf } });
      } finally {
        online.mockRestore();
      }
    }
  );

  it('keeps approved links from a cached membership result', async () => {
    const parentOf = [{ teamId: 'team-2', playerId: 'player-1' }];
    legacyAuthMocks.readMyParentMembershipRequests.mockResolvedValueOnce({
      value: [{ status: 'approved', ...parentOf[0] }],
      serverConfirmed: false
    });
    parentMembershipMocks.mergeApprovedParentMembershipRequests.mockReturnValueOnce({
      changed: true, userUpdate: { parentOf }
    });
    await expect(hydrateFirebaseUser({ uid: 'user-1' })).resolves.toMatchObject({
      parentLinkStatus: 'ready', user: { parentOf }
    });
  });

  it('publishes an approved membership that succeeds after the access deadline', async () => {
    vi.useFakeTimers();
    let resolveMembershipRequests: ((value: unknown[]) => void) | undefined;
    const onAccessEnrichment = vi.fn();
    legacyAuthMocks.listMyParentMembershipRequests.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveMembershipRequests = resolve;
        })
    );
    parentMembershipMocks.mergeApprovedParentMembershipRequests.mockReturnValue({
      changed: true,
      userUpdate: {
        roles: ['member', 'parent'],
        parentOf: [{ teamId: 'team-late', playerId: 'player-late' }]
      }
    });

    const hydration = hydrateFirebaseUser({ uid: 'parent-1', email: 'parent@example.com' }, { onAccessEnrichment });
    await vi.advanceTimersByTimeAsync(1500);
    await expect(hydration).resolves.toEqual(
      expect.objectContaining({
        user: expect.not.objectContaining({
          parentOf: [{ teamId: 'team-late', playerId: 'player-late' }]
        })
      })
    );

    resolveMembershipRequests?.([{ status: 'approved', teamId: 'team-late' }]);
    await vi.advanceTimersByTimeAsync(0);

    expect(onAccessEnrichment).toHaveBeenCalledWith(
      expect.objectContaining({
        user: expect.objectContaining({
          roles: expect.arrayContaining(['parent']),
          parentOf: [{ teamId: 'team-late', playerId: 'player-late' }]
        })
      })
    );
    expect(legacyAuthMocks.updateUserProfile).toHaveBeenCalledWith(
      'parent-1',
      expect.objectContaining({
        parentOf: [{ teamId: 'team-late', playerId: 'player-late' }]
      })
    );
  });

  it('publishes owned teams that succeed after the access deadline', async () => {
    vi.useFakeTimers();
    let resolveOwnedTeams: ((value: Array<{ id: string; name: string }>) => void) | undefined;
    const onAccessEnrichment = vi.fn();
    legacyAuthMocks.getUserProfile.mockResolvedValue({ email: 'coach@example.com' });
    legacyAuthMocks.getUserTeams.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveOwnedTeams = resolve;
        })
    );

    const hydration = hydrateFirebaseUser({ uid: 'coach-1', email: 'coach@example.com' }, { onAccessEnrichment });
    await vi.advanceTimersByTimeAsync(1500);
    await expect(hydration).resolves.toEqual(
      expect.objectContaining({
        user: expect.not.objectContaining({ coachOf: ['team-late'] })
      })
    );

    resolveOwnedTeams?.([{ id: 'team-late', name: 'Vipers' }]);
    await vi.advanceTimersByTimeAsync(0);

    expect(onAccessEnrichment).toHaveBeenCalledWith(
      expect.objectContaining({
        user: expect.objectContaining({ coachOf: ['team-late'] }),
        profile: expect.objectContaining({ coachOf: ['team-late'] })
      })
    );
  });

  it('uses authenticated REST after the SDK profile read exceeds the hedge delay', async () => {
    vi.useFakeTimers();
    legacyAuthMocks.getUserProfile.mockImplementation(() => new Promise(() => {}));
    profileRestMocks.loadAuthProfileViaRest.mockResolvedValue({
      email: 'coach@example.com',
      coachOf: ['team-rest']
    });

    const hydration = hydrateFirebaseUser({
      uid: 'coach-1',
      email: 'coach@example.com',
      getIdToken: vi.fn().mockResolvedValue('token')
    });
    await vi.advanceTimersByTimeAsync(749);
    expect(profileRestMocks.loadAuthProfileViaRest).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    await expect(hydration).resolves.toEqual(
      expect.objectContaining({
        user: expect.objectContaining({ coachOf: ['team-rest'] }),
        profileHydration: 'success'
      })
    );
  });
});

describe('signOut', () => {
  beforeEach(() => {
    appDataCacheMocks.clearAppDataCache.mockReset();
  });

  it('clears persisted app-data cache so the next user cannot read cached data', async () => {
    await signOut();
    expect(appDataCacheMocks.clearAppDataCache).toHaveBeenCalledTimes(1);
  });
});

describe('signUpWithEmail', () => {
  beforeEach(() => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
    legacySignupFlowMocks.executeEmailPasswordSignup.mockReset();
    legacySignupFlowMocks.executeEmailPasswordSignup.mockResolvedValue({
      user: { uid: 'new-user', email: 'player@example.com' }
    });
    nativeAuthenticationMocks.sendEmailVerification.mockResolvedValue(undefined);
    nativeAuthenticationMocks.reload.mockResolvedValue(undefined);
    legacyAuthEmailMocks.queueCurrentUserVerificationEmail.mockClear();
    window.localStorage.clear();
  });

  afterEach(() => {
    authState.currentUser = null;
    window.localStorage.clear();
  });

  it('normalizes signup input and delegates to the shared access-code redemption flow', async () => {
    await signUpWithEmail(' Player@Example.COM ', 'secret1', ' 85nsbz7k ');

    expect(legacySignupFlowMocks.executeEmailPasswordSignup).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'player@example.com',
        password: 'secret1',
        activationCode: '85NSBZ7K',
        dependencies: expect.objectContaining({
          markAccessCodeAsUsed: legacyAuthMocks.markAccessCodeAsUsed,
          validateAccessCode: expect.any(Function)
        })
      })
    );
  });

  it('replaces stale app invitation state with the authoritative deferred signup invitation', async () => {
    window.localStorage.setItem('allplays-app-pending-invite-code', 'OLD12345');
    window.localStorage.setItem('allplays-app-pending-invite-type', 'admin');
    legacySignupFlowMocks.executeEmailPasswordSignup.mockResolvedValue({
      user: { uid: 'new-user', email: 'player@example.com' },
      pendingFamilyInvite: { code: 'NEW12345', type: 'friend' }
    });

    await signUpWithEmail('player@example.com', 'secret1', 'NEW12345');

    expect(readPendingInvite()).toEqual({ code: 'NEW12345', type: 'friend' });
  });

  it('sends native signup verification through the Resend-backed callable', async () => {
    nativeAuthenticationMocks.getIdToken.mockResolvedValue({ token: 'native-signup-id-token' });
    nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({
      user: { uid: 'new-user', email: 'player@example.com' }
    });
    legacySignupFlowMocks.executeEmailPasswordSignup.mockImplementation(async (options: any) => {
      window.localStorage.setItem(
        'allplays-native-auth-session',
        JSON.stringify({
          uid: 'new-user',
          email: 'player@example.com',
          emailVerified: false,
          provider: 'native-plugin'
        })
      );
      await options.auth.currentUser.reload();
      await options.dependencies.sendVerificationEmail();
      return { user: options.auth.currentUser };
    });

    await signUpWithEmail('player@example.com', 'secret1', '85NSBZ7K');

    expect(nativeAuthenticationMocks.reload).toHaveBeenCalledTimes(1);
    expect(legacyAuthEmailMocks.queueCurrentUserVerificationEmail).toHaveBeenCalledWith('native-signup-id-token');
    expect(nativeAuthenticationMocks.sendEmailVerification).not.toHaveBeenCalled();
  });

  it('passes a validated schedule route through the native verification-email handoff', async () => {
    const scheduleRoute = '/schedule?teamId=team-1&eventId=event-1';
    nativeAuthenticationMocks.getIdToken.mockResolvedValue({ token: 'native-signup-id-token' });
    nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({
      user: { uid: 'new-user', email: 'player@example.com' }
    });
    legacySignupFlowMocks.executeEmailPasswordSignup.mockImplementation(async (options: any) => {
      window.localStorage.setItem(
        'allplays-native-auth-session',
        JSON.stringify({
          uid: 'new-user',
          email: 'player@example.com',
          emailVerified: false,
          provider: 'native-plugin'
        })
      );
      await options.dependencies.sendVerificationEmail();
      return { user: options.auth.currentUser };
    });

    await signUpWithEmail('player@example.com', 'secret1', '85NSBZ7K', scheduleRoute);

    expect(legacyAuthEmailMocks.queueCurrentUserVerificationEmail).toHaveBeenCalledWith('native-signup-id-token', scheduleRoute);
  });

  it('passes a validated family-fee route through the web verification-email handoff', async () => {
    const familyFeeRoute = '/parent-tools/fees?teamId=team-1&batchId=batch-1&recipientId=recipient-1';
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(false);
    authState.currentUser = { uid: 'new-user' } as any;
    legacySignupFlowMocks.executeEmailPasswordSignup.mockImplementation(async (options: any) => {
      await options.dependencies.sendVerificationEmail();
      return { user: { uid: 'new-user', email: 'player@example.com' } };
    });

    await signUpWithEmail('player@example.com', 'secret1', '85NSBZ7K', familyFeeRoute);

    expect(legacyAuthEmailMocks.queueCurrentUserVerificationEmail).toHaveBeenCalledWith('', familyFeeRoute);
  });

  it('does not attach a previous invite to an ordinary signup, even when the code matches', async () => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(false);
    authState.currentUser = { uid: 'new-user' } as any;
    rememberPendingInvite('ABCDEFGH', 'parent', 'previous');
    legacySignupFlowMocks.executeEmailPasswordSignup.mockImplementation(async (options: any) => {
      await options.dependencies.sendVerificationEmail();
      return { user: { uid: 'new-user' } };
    });

    await signUpWithEmail('parent@example.com', 'secret1', 'ABCDEFGH', '/teams');
    expect(legacyAuthEmailMocks.queueCurrentUserVerificationEmail).toHaveBeenCalledWith('', '/teams');
  });

  it.each([false, true])('carries the actual deferred signup invite through send and resend (native: %s)', async (native) => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(native);
    const user = { uid: 'new-user', email: 'parent@example.com' };
    const pendingFamilyInvite = { code: 'ABCDEFGH', type: 'parent' };
    if (native) {
      window.localStorage.setItem('allplays-native-auth-session', JSON.stringify({ ...user, provider: 'native-plugin' }));
      nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({ user });
      nativeAuthenticationMocks.getIdToken.mockResolvedValue({ token: 'native-signup-id-token' });
    } else {
      authState.currentUser = user as any;
    }
    legacySignupFlowMocks.executeEmailPasswordSignup.mockImplementation(async (options: any) => {
      window.localStorage.setItem('allplays-app-pending-invite-code', 'OTHER123');
      await options.dependencies.sendVerificationEmail();
      return { user, pendingFamilyInvite };
    });

    await signUpWithEmail(user.email, 'secret1', 'ABCDEFGH', '/accept-invite?code=OTHER123');
    await resendVerificationEmail();
    const queue = legacyAuthEmailMocks.queueCurrentUserVerificationEmail;
    expect(queue).toHaveBeenCalledTimes(2);
    for (const args of queue.mock.calls) {
      expect(args).toEqual([native ? 'native-signup-id-token' : '', '/accept-invite?code=ABCDEFGH&type=parent']);
    }
  });

  it('does not queue a signup invite for a different current user', async () => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(false);
    authState.currentUser = { uid: 'other' } as any;
    legacySignupFlowMocks.executeEmailPasswordSignup.mockImplementation(async (options: any) => {
      await options.dependencies.sendVerificationEmail();
      return { user: { uid: 'new-user' }, pendingFamilyInvite: { code: 'ABCDEFGH', type: 'parent' } };
    });
    await signUpWithEmail('parent@example.com', 'secret1', 'ABCDEFGH');
    expect(legacyAuthEmailMocks.queueCurrentUserVerificationEmail).not.toHaveBeenCalled();
  });

  it('keeps a completed signup retryable when delivery fails', async () => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(false);
    const user = { uid: 'new-user' };
    authState.currentUser = user as any;
    legacySignupFlowMocks.executeEmailPasswordSignup.mockImplementation(async (options: any) => {
      await options.dependencies.sendVerificationEmail();
      return { user, pendingFamilyInvite: { code: 'ABCDEFGH', type: 'parent' } };
    });
    const queue = legacyAuthEmailMocks.queueCurrentUserVerificationEmail;
    queue.mockRejectedValueOnce(new Error('Unavailable'));
    await expect(signUpWithEmail('parent@example.com', 'secret1', 'ABCDEFGH')).resolves.toMatchObject({ user });
    await resendVerificationEmail();
    expect(queue).toHaveBeenCalledTimes(2);
    expect(queue).toHaveBeenLastCalledWith('', '/accept-invite?code=ABCDEFGH&type=parent');
  });

  it('drops an unsafe next route from native signup verification email delivery', async () => {
    nativeAuthenticationMocks.getIdToken.mockResolvedValue({ token: 'native-signup-id-token' });
    nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({
      user: { uid: 'new-user', email: 'player@example.com' }
    });
    legacySignupFlowMocks.executeEmailPasswordSignup.mockImplementation(async (options: any) => {
      window.localStorage.setItem(
        'allplays-native-auth-session',
        JSON.stringify({
          uid: 'new-user',
          email: 'player@example.com',
          emailVerified: false,
          provider: 'native-plugin'
        })
      );
      await options.dependencies.sendVerificationEmail();
      return { user: options.auth.currentUser };
    });

    await signUpWithEmail('player@example.com', 'secret1', '85NSBZ7K', 'https://evil.example/steal');

    expect(legacyAuthEmailMocks.queueCurrentUserVerificationEmail).toHaveBeenCalledWith('native-signup-id-token');
  });

  it('stops invalid signup emails before loading Firebase signup work', async () => {
    await expect(signUpWithEmail('p@paulsnider', 'secret1', '85nsbz7k')).rejects.toThrow('Enter a valid email address.');
    expect(legacySignupFlowMocks.executeEmailPasswordSignup).not.toHaveBeenCalled();
  });
});

describe('signInWithGoogleAccount invite redemption', () => {
  const signInWithPopupMock = vi.mocked(signInWithPopup);
  const signInWithRedirectMock = vi.mocked(signInWithRedirect);
  const isNativePlatformMock = vi.mocked(Capacitor.isNativePlatform);

  beforeEach(() => {
    isNativePlatformMock.mockReturnValue(false);
    authState.currentUser = null;
    window.localStorage.clear();
    signInWithPopupMock.mockReset();
    signInWithRedirectMock.mockReset();
    legacyAuthMocks.validateAccessCode.mockReset();
    legacyAuthMocks.redeemParentInvite.mockReset();
    legacyAuthMocks.redeemHouseholdInvite.mockReset();
    legacyAuthMocks.redeemCoParentInvite.mockReset();
    legacyAuthMocks.redeemFriendInvite.mockReset();
    legacyAuthMocks.rollbackParentInviteRedemption.mockReset();
    legacyAuthMocks.rollbackParentInviteRedemption.mockResolvedValue(undefined);
    legacyAuthMocks.markAccessCodeAsUsed.mockReset();
    legacyAuthMocks.updateUserProfile.mockReset();
    legacyAuthMocks.updateUserProfile.mockResolvedValue(undefined);
    legacyAdminInviteMocks.redeemAdminInviteAcceptance.mockReset();
    nativeAuthenticationMocks.reload.mockReset();
    nativeAuthenticationMocks.reload.mockResolvedValue(undefined);
    legacyInviteFlowMocks.processInvite.mockReset();
    legacyInviteFlowMocks.processInvite.mockResolvedValue({ success: true, redirectUrl: 'dashboard.html' });
    legacyInviteFlowMocks.createInviteProcessor.mockReset();
    legacyInviteFlowMocks.createInviteProcessor.mockReturnValue(legacyInviteFlowMocks.processInvite);
    legacyAuthEmailMocks.queueCurrentUserVerificationEmail.mockReset();
    legacyAuthEmailMocks.queueCurrentUserVerificationEmail.mockResolvedValue({ queued: true });
  });

  afterEach(() => {
    authState.currentUser = null;
    window.localStorage.clear();
    isNativePlatformMock.mockReturnValue(true);
    window.sessionStorage.clear();
  });

  function mockNewGoogleUser(email: string) {
    signInWithPopupMock.mockResolvedValue({
      user: {
        uid: 'google-user',
        email,
        emailVerified: true,
        displayName: 'Google User',
        photoURL: 'https://example.com/photo.png',
        metadata: {
          creationTime: '2026-03-01T11:00:00.000Z',
          lastSignInTime: '2026-03-01T11:00:00.000Z'
        },
        delete: vi.fn()
      }
    } as any);
  }

  function mockExistingGoogleUser(email: string) {
    signInWithPopupMock.mockResolvedValue({
      user: {
        uid: 'existing-google-user',
        email,
        displayName: 'Existing Google User',
        photoURL: 'https://example.com/photo.png',
        metadata: {
          creationTime: '2026-02-01T11:00:00.000Z',
          lastSignInTime: '2026-03-01T11:00:00.000Z'
        }
      }
    } as any);
  }

  it('does not adopt an abandoned redirect code on a fresh provider sign-in', async () => {
    window.sessionStorage.setItem('pendingActivationCode', 'OLD12345');
    mockExistingGoogleUser('member@example.com');
    authState.currentUser = { uid: 'existing-google-user' } as any;
    legacyInviteFlowMocks.processInvite.mockRejectedValue({ details: { reason: 'email-verification-required', inviteType: 'parent' } });
    await signInWithGoogleAccount();
    expect(legacyInviteFlowMocks.processInvite).not.toHaveBeenCalled();
    expect(legacyAuthEmailMocks.queueCurrentUserVerificationEmail).not.toHaveBeenCalled();
  });

  it('applies a join code when Google returns an existing authenticated account', async () => {
    mockExistingGoogleUser('member@example.com');

    const result = await signInWithGoogleAccount('site1234');

    expect(legacyInviteFlowMocks.processInvite).toHaveBeenCalledWith('existing-google-user', 'SITE1234', 'member@example.com');
    expect(result).toMatchObject({ activationCodeRedeemed: true, wasNewUser: false });
  });

  it.each([
    ['parent', legacyAuthMocks.redeemParentInvite],
    ['household', legacyAuthMocks.redeemHouseholdInvite],
    ['coparent', legacyAuthMocks.redeemCoParentInvite],
    ['admin', legacyAdminInviteMocks.redeemAdminInviteAcceptance],
    ['friend', legacyAuthMocks.redeemFriendInvite]
  ] as const)('preserves a new provider account and pending %s invite when email verification is required', async (type, redeem) => {
    const user = {
      uid: 'google-user',
      email: 'recipient@example.com',
      emailVerified: false,
      metadata: {
        creationTime: '2026-03-01T11:00:00.000Z',
        lastSignInTime: '2026-03-01T11:00:00.000Z'
      },
      reload: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined)
    };
    authState.currentUser = user as never;
    signInWithPopupMock.mockResolvedValue({ user } as never);
    legacyAuthMocks.validateAccessCode.mockResolvedValue({
      valid: true,
      type: `${type}_invite`,
      codeId: 'authoritative-invite',
      data: { code: 'CANON123' }
    });
    redeem.mockRejectedValue(
      Object.assign(new Error('Verify your email first.'), {
        details: { reason: 'email-verification-required' }
      })
    );
    window.localStorage.setItem('allplays-app-pending-invite-code', 'STALE123');
    window.localStorage.setItem('allplays-app-pending-invite-type', 'admin');

    const result = await signInWithGoogleAccount('alias123');

    expect(result).toMatchObject({ user, wasNewUser: true });
    expect(result?.activationCodeRedeemed).not.toBe(true);
    expect(readPendingInvite()).toEqual({ code: 'CANON123', type });
    expect(window.sessionStorage.getItem('pendingActivationCode')).toBeNull();
    expect(legacyAuthMocks.updateUserProfile).toHaveBeenCalledWith(
      'google-user',
      expect.objectContaining({
        email: 'recipient@example.com',
        emailVerificationRequired: true
      })
    );
    expect(legacyAuthEmailMocks.queueCurrentUserVerificationEmail).toHaveBeenCalledTimes(1);
    expect(legacyAuthEmailMocks.queueCurrentUserVerificationEmail).toHaveBeenCalledWith('', `/accept-invite?code=CANON123&type=${type}`);
    expect(user.delete).not.toHaveBeenCalled();
    expect(webAuthRuntimeMocks.signOut).not.toHaveBeenCalled();
    expect(legacyAuthMocks.rollbackParentInviteRedemption).not.toHaveBeenCalled();
    expect(legacyAuthMocks.markAccessCodeAsUsed).not.toHaveBeenCalled();
    if (type === 'friend') expect(redeem).not.toHaveBeenCalled();
  });

  it.each([false, true])('uses the current friend recipient verification state (%s) before calling the backend', async (emailVerified) => {
    appDataCacheMocks.invalidateCachedAppData.mockClear();
    authState.currentUser = {
      uid: 'existing-user',
      email: 'recipient@example.com',
      emailVerified
    } as never;
    legacyAuthMocks.redeemFriendInvite.mockResolvedValue({ success: true });
    legacyInviteFlowMocks.createInviteProcessor.mockImplementation(
      (dependencies: { redeemFriendInvite: (userId: string, code: string, email: string) => Promise<unknown> }) =>
        (userId: string, code: string, email: string) =>
          dependencies.redeemFriendInvite(userId, code, email)
    );

    const redemption = redeemInviteForUser('existing-user', 'friend12', 'recipient@example.com');

    if (emailVerified) {
      await expect(redemption).resolves.toEqual({ success: true });
      expect(legacyAuthMocks.redeemFriendInvite).toHaveBeenCalledWith('existing-user', 'FRIEND12', 'recipient@example.com');
      expect(appDataCacheMocks.invalidateCachedAppData).toHaveBeenCalledWith('parent-schedule-scope:existing-user');
      expect(appDataCacheMocks.invalidateCachedAppData).toHaveBeenCalledWith('teams-summary-bootstrap:existing-user');
      expect(appDataCacheMocks.invalidateCachedAppData).toHaveBeenCalledWith('app-schedule-summary:existing-user');
      expect(appDataCacheMocks.invalidateCachedAppData).toHaveBeenCalledWith('home-secondary:existing-user');
    } else {
      await expect(redemption).rejects.toMatchObject({ details: { reason: 'email-verification-required' } });
      expect(legacyAuthMocks.redeemFriendInvite).not.toHaveBeenCalled();
      expect(appDataCacheMocks.invalidateCachedAppData).not.toHaveBeenCalled();
    }
  });

  it.each([false, true])('checks native friend identity without blocking verified phone recipients (phone=%s)', async (phoneVerified) => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
    nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({
      user: {
        uid: 'native-recipient',
        email: 'recipient@example.com',
        emailVerified: false,
        phoneNumber: phoneVerified ? '+13125551212' : null
      }
    });
    window.localStorage.setItem(
      'allplays-native-auth-session',
      JSON.stringify({ uid: 'native-recipient', email: 'recipient@example.com', provider: 'native-plugin' })
    );
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue({ ok: true, json: async () => ({ result: { success: true } }) } as Response);
    legacyInviteFlowMocks.createInviteProcessor.mockImplementation(
      (dependencies: any) => (uid: string, code: string, email: string) => dependencies.redeemFriendInvite(uid, code, email)
    );
    const redemption = redeemInviteForUser('native-recipient', 'FRIEND12', 'recipient@example.com');
    if (phoneVerified) {
      await expect(redemption).resolves.toEqual({ success: true });
    } else {
      await expect(redemption).rejects.toMatchObject({ details: { reason: 'email-verification-required' } });
      expect(fetchSpy).not.toHaveBeenCalled();
    }
    fetchSpy.mockRestore();
  });

  it('reloads the native account before checking friend recipient verification', async () => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
    let reloaded = false;
    nativeAuthenticationMocks.reload.mockImplementation(async () => {
      reloaded = true;
    });
    nativeAuthenticationMocks.getCurrentUser.mockImplementation(async () => ({
      user: {
        uid: 'native-recipient',
        email: 'recipient@example.com',
        emailVerified: reloaded
      }
    }));
    nativeAuthenticationMocks.getIdToken.mockResolvedValue({ token: 'native-recipient-token' });
    window.localStorage.setItem(
      'allplays-native-auth-session',
      JSON.stringify({ uid: 'native-recipient', email: 'recipient@example.com', provider: 'native-plugin' })
    );
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue({ ok: true, json: async () => ({ result: { success: true } }) } as Response);
    legacyInviteFlowMocks.createInviteProcessor.mockImplementation(
      (dependencies: any) => (uid: string, code: string, email: string) => dependencies.redeemFriendInvite(uid, code, email)
    );

    await expect(redeemInviteForUser('native-recipient', 'FRIEND12', 'recipient@example.com')).resolves.toEqual({ success: true });

    expect(nativeAuthenticationMocks.reload).toHaveBeenCalledTimes(1);
    expect(nativeAuthenticationMocks.getCurrentUser).toHaveBeenCalled();
    const currentUserCalls = nativeAuthenticationMocks.getCurrentUser.mock.invocationCallOrder;
    const lastCurrentUserCall = currentUserCalls[currentUserCalls.length - 1];
    expect(nativeAuthenticationMocks.reload.mock.invocationCallOrder[0]).toBeLessThan(lastCurrentUserCall);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    fetchSpy.mockRestore();
  });

  it('resumes verification for an existing provider account without deleting it', async () => {
    const user = {
      uid: 'existing-user',
      email: 'friend@example.com',
      emailVerified: false,
      metadata: { creationTime: 'old', lastSignInTime: 'new' },
      delete: vi.fn()
    };
    signInWithPopupMock.mockResolvedValue({ user } as any);
    legacyInviteFlowMocks.processInvite.mockRejectedValue(
      Object.assign(new Error('Verify email'), { details: { reason: 'email-verification-required', inviteType: 'friend' } })
    );
    const result = await signInWithGoogleAccount('FRIEND12');
    expect(result).toMatchObject({ wasNewUser: false, pendingFamilyInvite: { code: 'FRIEND12', type: 'friend' } });
    expect(result?.activationCodeRedeemed).toBeUndefined();
    expect(user.delete).not.toHaveBeenCalled();
  });

  it('redeems household invites instead of claiming them as standard activation codes', async () => {
    mockNewGoogleUser('household@example.com');
    legacyAuthMocks.validateAccessCode.mockResolvedValue({
      valid: true,
      type: 'household_invite',
      codeId: 'household-code-id',
      data: { code: 'HOME1234' }
    });
    legacyAuthMocks.redeemHouseholdInvite.mockResolvedValue({ success: true });

    await signInWithGoogleAccount('home1234');

    expect(legacyAuthMocks.redeemHouseholdInvite).toHaveBeenCalledWith('google-user', 'HOME1234');
    expect(legacyAuthMocks.markAccessCodeAsUsed).not.toHaveBeenCalled();
  });

  it('redeems co-parent invites with the Google account email', async () => {
    mockNewGoogleUser('coparent@example.com');
    legacyAuthMocks.validateAccessCode.mockResolvedValue({
      valid: true,
      type: 'coparent_invite',
      codeId: 'coparent-code-id',
      data: { code: 'COPO1234' }
    });
    legacyAuthMocks.redeemCoParentInvite.mockResolvedValue({ success: true });

    await signInWithGoogleAccount('copo1234');

    expect(legacyAuthMocks.redeemCoParentInvite).toHaveBeenCalledWith('google-user', 'COPO1234', 'coparent@example.com');
    expect(legacyAuthMocks.markAccessCodeAsUsed).not.toHaveBeenCalled();
  });

  it('redeems friend invites with the Google account email for new users', async () => {
    mockNewGoogleUser('friend@example.com');
    legacyAuthMocks.validateAccessCode.mockResolvedValue({
      valid: true,
      type: 'friend_invite',
      codeId: 'friend-code-id',
      data: { code: 'FRIEND12' }
    });
    legacyAuthMocks.redeemFriendInvite.mockResolvedValue({ success: true });

    await signInWithGoogleAccount('friend12');

    expect(mapLegacyRedirectToAppRoute('/app/#/home?section=friends')).toBe('/home?section=friends');
    expect(legacyAuthMocks.redeemFriendInvite).toHaveBeenCalledWith('google-user', 'FRIEND12', 'friend@example.com');
    expect(legacyAuthMocks.markAccessCodeAsUsed).not.toHaveBeenCalled();
  });

  it('redeems admin invites for a verified Google account across app runtimes', async () => {
    mockNewGoogleUser('admin@example.com');
    legacyAuthMocks.validateAccessCode.mockResolvedValue({
      valid: true,
      type: 'admin_invite',
      codeId: 'admin-code-id',
      data: { code: 'ADMIN001' }
    });
    legacyAdminInviteMocks.redeemAdminInviteAcceptance.mockResolvedValue({ id: 'team-1' });

    await signInWithGoogleAccount('admin001');

    expect(legacyAdminInviteMocks.redeemAdminInviteAcceptance).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'google-user',
        userEmail: 'admin@example.com',
        codeId: 'admin-code-id'
      })
    );
    expect(legacyAuthMocks.markAccessCodeAsUsed).not.toHaveBeenCalled();
  });

  it.each(['parent', 'friend'])('keeps accepted %s signup when its later profile sync fails', async (type) => {
    const deleteUser = vi.fn().mockResolvedValue(undefined);
    signInWithPopupMock.mockResolvedValue({
      user: {
        uid: 'google-user',
        email: 'parent@example.com',
        displayName: 'Google User',
        photoURL: 'https://example.com/photo.png',
        metadata: {
          creationTime: '2026-03-01T11:00:00.000Z',
          lastSignInTime: '2026-03-01T11:00:00.000Z'
        },
        delete: deleteUser
      }
    } as any);
    legacyAuthMocks.validateAccessCode.mockResolvedValue({
      valid: true,
      type: `${type}_invite`,
      codeId: 'parent-code-id',
      data: { code: 'PARENT12' }
    });
    legacyAuthMocks.redeemParentInvite.mockResolvedValue({ success: true });
    legacyAuthMocks.updateUserProfile.mockRejectedValue(new Error('profile write failed'));

    await expect(signInWithGoogleAccount('parent12')).resolves.toMatchObject({ activationCodeRedeemed: true, wasNewUser: true });

    expect(legacyAuthMocks.rollbackParentInviteRedemption).not.toHaveBeenCalled();
    expect(deleteUser).not.toHaveBeenCalled();
  });

  it.each([
    ['auth/popup-closed-by-user', 'ACT12345'],
    ['auth/popup-closed-by-user', null],
    ['auth/cancelled-popup-request', 'ACT12345'],
    ['auth/cancelled-popup-request', null]
  ])('rejects %s without redirect or invite redemption (code: %s)', async (code, activationCode) => {
    const popupError = Object.assign(new Error('Popup ended'), { code });
    signInWithPopupMock.mockRejectedValue(popupError);

    await expect(signInWithGoogleAccount(activationCode)).rejects.toBe(popupError);

    expect(describeAuthError(popupError)).toBe('Google sign-in was cancelled.');
    expect(signInWithRedirectMock).not.toHaveBeenCalled();
    expect(legacyAuthMocks.validateAccessCode).not.toHaveBeenCalled();
    expect(legacyAuthMocks.redeemParentInvite).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem('pendingActivationCode')).toBeNull();
  });

  it.each(['ACT12345', null])('preserves existing invite handling for unrelated popup failures (code: %s)', async (activationCode) => {
    const popupError = Object.assign(new Error('Network failure'), { code: 'auth/network-request-failed' });
    signInWithPopupMock.mockRejectedValue(popupError);

    await expect(signInWithGoogleAccount(activationCode)).rejects.toBe(popupError);

    expect(signInWithRedirectMock).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem('pendingActivationCode')).toBe(activationCode);
  });

  it('leaves the newer attempt’s activation code in place when an older popup is cancelled', async () => {
    const popupError = Object.assign(new Error('Popup superseded'), { code: 'auth/cancelled-popup-request' });
    let rejectFirst!: (error: Error) => void;
    signInWithPopupMock
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }))
      .mockRejectedValueOnce(Object.assign(new Error('Popup blocked'), { code: 'auth/popup-blocked' }));
    signInWithRedirectMock.mockResolvedValue(undefined);

    const first = signInWithGoogleAccount('ACT12345');
    await expect(signInWithGoogleAccount('ACT12345')).resolves.toBeNull();
    rejectFirst(popupError);
    await expect(first).rejects.toBe(popupError);

    expect(window.sessionStorage.getItem('pendingActivationCode')).toBe('ACT12345');
  });

  it.each(['auth/popup-closed-by-user', 'auth/cancelled-popup-request'])(
    'rejects Google account deletion reauthentication on %s',
    async (code) => {
      const popupError = Object.assign(new Error('Popup ended'), { code });
      signInWithPopupMock.mockRejectedValue(popupError);

      await expect(reauthenticateCurrentUserForDeletion('google')).rejects.toBe(popupError);

      expect(signInWithRedirectMock).not.toHaveBeenCalled();
    }
  );

  it.each(['auth/popup-blocked', 'auth/operation-not-supported-in-this-environment'])(
    'falls back to signInWithRedirect when Google popup fails with %s',
    async (code) => {
      const popupError = Object.assign(new Error(`Popup unavailable (${code})`), { code });
      signInWithPopupMock.mockRejectedValue(popupError);
      signInWithRedirectMock.mockResolvedValue(undefined);

      await expect(signInWithGoogleAccount('ACT12345')).resolves.toBeNull();

      expect(signInWithRedirectMock).toHaveBeenCalledOnce();
      expect(window.sessionStorage.getItem('pendingActivationCode')).toBe('ACT12345');
    }
  );
});

function installTestLocalStorage() {
  const values = new Map<string, string>();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: vi.fn((key: string) => values.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        values.set(key, String(value));
      }),
      removeItem: vi.fn((key: string) => {
        values.delete(key);
      }),
      clear: vi.fn(() => {
        values.clear();
      })
    }
  });
}

describe('native REST sign-in', () => {
  beforeEach(() => {
    authState.currentUser = null;
    appDataCacheMocks.clearAppDataCache.mockReset();
    legacyAuthMocks.validateAccessCode.mockReset();
    legacyAuthMocks.markAccessCodeAsUsed.mockReset();
    legacyAuthMocks.updateUserProfile.mockReset();
    legacyAuthMocks.updateUserProfile.mockResolvedValue(undefined);
    installTestLocalStorage();
    window.localStorage.clear();
    installIndexedDbMock();
    nativeAuthenticationMocks.getCurrentUser.mockReset();
    nativeAuthenticationMocks.getIdToken.mockReset();
    nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({
      user: {
        uid: 'apple-user',
        email: 'apple@example.com',
        displayName: 'Apple User',
        emailVerified: true
      }
    });
    nativeAuthenticationMocks.getIdToken.mockResolvedValue({ token: 'native-plugin-id-token' });
    nativeAuthenticationMocks.signInWithEmailAndPassword.mockResolvedValue({
      user: {
        uid: 'new-user',
        email: 'new@example.com',
        displayName: 'New User',
        emailVerified: true
      }
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('accounts:signInWithPassword')) {
          return createJsonResponse({
            localId: 'new-user',
            email: 'new@example.com',
            idToken: 'new-id-token',
            refreshToken: 'new-refresh-token',
            expiresIn: '3600'
          });
        }
        if (url.includes('accounts:signInWithIdp')) {
          return createJsonResponse({
            localId: 'apple-user',
            email: 'apple@example.com',
            idToken: 'apple-firebase-id-token',
            refreshToken: 'apple-refresh-token',
            expiresIn: '3600',
            isNewUser: true
          });
        }
        return createJsonResponse({
          users: [
            {
              email: url.includes('accounts:lookup') ? 'apple@example.com' : 'new@example.com',
              emailVerified: true,
              displayName: 'Apple User',
              createdAt: '1700000000000',
              lastLoginAt: '1700000000001'
            }
          ]
        });
      })
    );
  });

  it('clears cached user data before replacing a persisted native REST session with a different uid', async () => {
    nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({
      user: {
        uid: 'new-user',
        email: 'new@example.com',
        displayName: 'New User',
        emailVerified: true
      }
    });
    window.localStorage.setItem(
      'allplays-native-auth-session',
      JSON.stringify({
        uid: 'previous-user',
        email: 'previous@example.com',
        idToken: 'previous-id-token',
        refreshToken: 'previous-refresh-token',
        expirationTime: Date.now() + 3600_000,
        apiKey: 'test-api-key',
        provider: 'rest'
      })
    );

    const result = await signInWithEmail('new@example.com', 'password123');

    expect(result.nativeRest).toBe(true);
    expect(result.user.uid).toBe('new-user');
    expect(appDataCacheMocks.clearAppDataCache).toHaveBeenCalledTimes(1);
    expect(nativeCallableMocks.callNativeFirebaseFunctionWithAuth).toHaveBeenCalledWith(
      'createNativeWebAuthToken',
      {},
      expect.objectContaining({ idToken: 'native-plugin-id-token' }),
      expect.any(Object)
    );
    expect(nativeCallableMocks.callNativeFirebaseFunctionWithAuth.mock.invocationCallOrder[0]).toBeLessThan(
      legacyAuthMocks.updateUserProfile.mock.invocationCallOrder[0]
    );
  });

  it('invalidates an in-flight plugin token when native sign-in switches accounts', async () => {
    nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({
      user: { uid: 'previous-user', email: 'previous@example.com' }
    });
    window.localStorage.setItem(
      'allplays-native-auth-session',
      JSON.stringify({
        uid: 'previous-user',
        email: 'previous@example.com',
        provider: 'native-plugin'
      })
    );
    let resolvePreviousToken!: (value: { token: string }) => void;
    nativeAuthenticationMocks.getIdToken
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePreviousToken = resolve;
          })
      )
      .mockResolvedValueOnce({ token: 'new-user-lookup-token' })
      .mockResolvedValueOnce({ token: 'new-user-bridge-token' });

    const previousToken = getNativeAuthIdToken(false);
    await vi.waitFor(() => {
      expect(nativeAuthenticationMocks.getIdToken).toHaveBeenCalledTimes(1);
    });
    nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({
      user: { uid: 'new-user', email: 'new@example.com' }
    });
    const result = await signInWithEmail('new@example.com', 'password123');
    resolvePreviousToken({ token: 'stale-previous-token' });

    expect(result.user.uid).toBe('new-user');
    await expect(previousToken).rejects.toThrow('session changed');
    await expect(getNativeAuthIdToken(false)).resolves.toBe('new-user-bridge-token');
  });

  it('exposes the persisted native uid when the Firebase JS auth user is unavailable', () => {
    window.localStorage.setItem(
      'allplays-native-auth-session',
      JSON.stringify({
        uid: 'persisted-user',
        email: 'persisted@example.com',
        idToken: 'persisted-id-token',
        refreshToken: 'persisted-refresh-token',
        expirationTime: Date.now() + 3600_000,
        apiKey: 'test-api-key',
        provider: 'rest'
      })
    );

    expect(getNativeAuthUserId()).toBe('persisted-user');
  });

  it('authenticates phone-only friend invite validation for an already signed-in native user', async () => {
    nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({
      user: { uid: 'phone-user', email: null }
    });
    window.localStorage.setItem(
      'allplays-native-auth-session',
      JSON.stringify({
        uid: 'phone-user',
        email: '',
        provider: 'native-plugin'
      })
    );
    nativeAuthenticationMocks.getIdToken.mockResolvedValue({ token: 'phone-user-id-token' });
    legacyAuthMocks.validateAccessCode.mockResolvedValue({
      valid: true,
      type: 'friend_invite',
      codeId: 'phone-friend-code-id',
      data: { code: 'FRIEND12' }
    });
    legacyInviteFlowMocks.createInviteProcessor.mockImplementation(({ validateAccessCode }) => async () => {
      await validateAccessCode('FRIEND12');
      return { success: true };
    });

    await redeemInviteForUser('phone-user', 'friend12', null);

    expect(legacyAuthMocks.validateAccessCode).toHaveBeenCalledWith('FRIEND12', {
      nativeAuthToken: 'phone-user-id-token'
    });
  });

  it('uses native Apple Firebase auth, persists metadata only, and redeems the join code', async () => {
    nativeAuthenticationMocks.signInWithApple.mockResolvedValue({
      user: {
        uid: 'apple-user',
        email: 'apple@example.com',
        displayName: 'Apple User',
        emailVerified: true
      },
      credential: {
        idToken: 'apple-provider-id-token',
        nonce: 'apple-raw-nonce'
      },
      additionalUserInfo: { isNewUser: true }
    });
    legacyAuthMocks.validateAccessCode.mockResolvedValue({
      valid: true,
      type: 'team_invite',
      codeId: 'apple-code-id',
      data: { code: 'APPLE123' }
    });
    legacyAuthMocks.markAccessCodeAsUsed.mockResolvedValue(undefined);

    const result = await signInWithAppleAccount('apple123');

    expect(nativeAuthenticationMocks.signInWithApple).toHaveBeenCalledWith({ skipNativeAuth: false });
    const fetchMock = vi.mocked(fetch);
    const idpCall = fetchMock.mock.calls.find(([url]) => String(url).includes('accounts:signInWithIdp'));
    expect(idpCall).toBeFalsy();
    expect(legacyAuthMocks.validateAccessCode).toHaveBeenCalledWith('APPLE123', undefined);
    expect(legacyAuthMocks.markAccessCodeAsUsed).toHaveBeenCalledWith('apple-code-id', 'apple-user');
    expect(result).toMatchObject({
      nativeRest: true,
      activationCodeRedeemed: true,
      wasNewUser: true,
      user: { uid: 'apple-user' }
    });
    expect(JSON.parse(window.localStorage.getItem('allplays-native-auth-session') || '{}')).toMatchObject({
      uid: 'apple-user',
      provider: 'native-plugin'
    });
    expect(window.localStorage.getItem('allplays-native-auth-session')).not.toContain('idToken');
    expect(window.localStorage.getItem('allplays-native-auth-session')).not.toContain('refreshToken');
  });

  it('preserves existing profile fields when Apple omits them on a later sign-in', async () => {
    nativeAuthenticationMocks.signInWithApple.mockResolvedValue({
      user: {
        uid: 'apple-user',
        email: 'apple@example.com',
        emailVerified: true
      },
      credential: {
        idToken: 'apple-provider-id-token',
        nonce: 'apple-raw-nonce'
      }
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('accounts:signInWithIdp')) {
          return createJsonResponse({
            localId: 'apple-user',
            email: 'apple@example.com',
            idToken: 'apple-firebase-id-token',
            refreshToken: 'apple-refresh-token',
            expiresIn: '3600',
            isNewUser: false
          });
        }
        return createJsonResponse({
          users: [
            {
              email: 'apple@example.com',
              emailVerified: true,
              providerUserInfo: [{ providerId: 'apple.com' }]
            }
          ]
        });
      })
    );

    await signInWithAppleAccount();

    const profileCalls = legacyAuthMocks.updateUserProfile.mock.calls;
    const profileUpdate = profileCalls[profileCalls.length - 1]?.[1];
    expect(profileUpdate).toMatchObject({ email: 'apple@example.com' });
    expect(profileUpdate).not.toHaveProperty('fullName');
    expect(profileUpdate).not.toHaveProperty('photoUrl');
  });

  it('reauthenticates with Apple and revokes the fresh authorization code before deletion', async () => {
    nativeAuthenticationMocks.signInWithApple.mockResolvedValue({
      credential: {
        authorizationCode: 'fresh-apple-authorization-code',
        idToken: 'fresh-apple-id-token',
        nonce: 'fresh-apple-nonce'
      }
    });
    nativeAuthenticationMocks.revokeAccessToken.mockResolvedValue(undefined);

    await revokeCurrentAppleAuthorizationForDeletion();

    expect(nativeAuthenticationMocks.signInWithApple).toHaveBeenCalledWith({ skipNativeAuth: false });
    expect(nativeAuthenticationMocks.revokeAccessToken).toHaveBeenCalledWith({
      token: 'fresh-apple-authorization-code'
    });
    expect(JSON.parse(window.localStorage.getItem('allplays-native-auth-session') || '{}')).toMatchObject({
      uid: 'apple-user',
      provider: 'native-plugin'
    });
    expect(window.localStorage.getItem('allplays-native-auth-session')).not.toContain('idToken');
  });
});

describe('observeFirebaseUser', () => {
  beforeEach(() => {
    appDataCacheMocks.clearAppDataCache.mockReset();
    authObserverMocks.onAuthStateChanged.mockReset();
    authState.currentUser = null;
    window.localStorage.clear();
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(false);
  });

  afterEach(() => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  });

  function wireObserver() {
    let handler: ((user: unknown) => void) | null = null;
    authObserverMocks.onAuthStateChanged.mockImplementation((_auth: unknown, cb: (user: unknown) => void) => {
      handler = cb;
      return () => {};
    });
    observeFirebaseUser(() => {});
    return (user: unknown) => handler?.(user);
  }

  it('does not clear the cache on the initial restored session', () => {
    const emit = wireObserver();
    emit({ uid: 'user-a' });
    expect(appDataCacheMocks.clearAppDataCache).not.toHaveBeenCalled();
  });

  it('clears cached data when the account switches to a different uid', () => {
    const emit = wireObserver();
    emit({ uid: 'user-a' });
    emit({ uid: 'user-b' });
    expect(appDataCacheMocks.clearAppDataCache).toHaveBeenCalledTimes(1);
  });

  it('clears cached data when the session transitions to signed-out', () => {
    const emit = wireObserver();
    emit({ uid: 'user-a' });
    emit(null);
    expect(appDataCacheMocks.clearAppDataCache).toHaveBeenCalledTimes(1);
  });

  it('does not clear the cache on repeated snapshots of the same uid', () => {
    const emit = wireObserver();
    emit({ uid: 'user-a' });
    emit({ uid: 'user-a' });
    expect(appDataCacheMocks.clearAppDataCache).not.toHaveBeenCalled();
  });

  it('authenticates the WebView SDK before exposing a restored native user', async () => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
    window.localStorage.setItem(
      'allplays-native-auth-session',
      JSON.stringify({
        uid: 'native-user',
        email: 'native@example.com',
        provider: 'native-plugin'
      })
    );
    nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({
      user: { uid: 'native-user', email: 'native@example.com' }
    });
    nativeAuthenticationMocks.getIdToken.mockResolvedValue({ token: 'native-id-token' });
    const observer: { current?: (user: unknown) => void } = {};
    authObserverMocks.onAuthStateChanged.mockImplementation((_auth: unknown, cb: (user: unknown) => void) => {
      observer.current = cb;
      return () => {};
    });
    const callback = vi.fn();
    const unsubscribe = observeFirebaseUser(callback);

    observer.current?.(null);

    await vi.waitFor(() => {
      expect(callback).toHaveBeenCalledWith(expect.objectContaining({ uid: 'native-user' }));
    });
    expect(nativeCallableMocks.callNativeFirebaseFunctionWithAuth).toHaveBeenCalledTimes(1);
    expect(webAuthRuntimeMocks.exchangeWebViewUser).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0][0]).not.toHaveProperty('isNativeRestSession', true);

    observer.current?.(authState.currentUser);

    expect(callback).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('does not expose the restored native identity while the online bridge is pending', async () => {
    vi.useFakeTimers();
    let unsubscribe = () => {};
    try {
      vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
      window.localStorage.setItem(
        'allplays-native-auth-session',
        JSON.stringify({
          uid: 'native-user',
          email: 'native@example.com',
          provider: 'native-plugin'
        })
      );
      nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({
        user: { uid: 'native-user', email: 'native@example.com' }
      });
      nativeAuthenticationMocks.getIdToken.mockResolvedValue({ token: 'native-id-token' });
      nativeCallableMocks.callNativeFirebaseFunctionWithAuth.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            window.setTimeout(() => resolve({ customToken: 'delayed-custom-token' }), 4500);
          })
      );
      const observer: { current?: (user: unknown) => void } = {};
      authObserverMocks.onAuthStateChanged.mockImplementation((_auth: unknown, cb: (user: unknown) => void) => {
        observer.current = cb;
        return () => {};
      });
      const callback = vi.fn();
      unsubscribe = observeFirebaseUser(callback);

      observer.current?.(null);
      await vi.advanceTimersByTimeAsync(4000);
      expect(callback).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(500);
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenLastCalledWith(
        expect.objectContaining({
          uid: 'native-user'
        })
      );
      expect(callback.mock.calls[0][0]).not.toHaveProperty('isNativeRestSession', true);

      observer.current?.(authState.currentUser);

      expect(webAuthRuntimeMocks.exchangeWebViewUser).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
      vi.useRealTimers();
    }
  });

  it('transitions an offline native fallback to the authenticated Web SDK user when connectivity returns', async () => {
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
    const originalOnline = navigator.onLine;
    let unsubscribe = () => {};
    try {
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
      window.localStorage.setItem(
        'allplays-native-auth-session',
        JSON.stringify({
          uid: 'offline-user',
          email: 'offline@example.com',
          provider: 'native-plugin'
        })
      );
      nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({
        user: { uid: 'offline-user', email: 'offline@example.com' }
      });
      nativeAuthenticationMocks.getIdToken.mockResolvedValue({ token: 'offline-user-id-token' });
      const observer: { current?: (user: unknown) => void } = {};
      authObserverMocks.onAuthStateChanged.mockImplementation((_auth: unknown, cb: (user: unknown) => void) => {
        observer.current = cb;
        return () => {};
      });
      const callback = vi.fn();
      unsubscribe = observeFirebaseUser(callback);

      observer.current?.(null);

      expect(callback).toHaveBeenCalledWith(
        expect.objectContaining({
          uid: 'offline-user',
          isNativeRestSession: true
        })
      );
      expect(nativeCallableMocks.callNativeFirebaseFunctionWithAuth).not.toHaveBeenCalled();

      Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
      window.dispatchEvent(new Event('online'));

      await vi.waitFor(() => {
        expect(callback).toHaveBeenCalledTimes(2);
      });
      expect(callback.mock.calls[1][0]).toEqual(expect.objectContaining({ uid: 'offline-user' }));
      expect(callback.mock.calls[1][0]).not.toHaveProperty('isNativeRestSession', true);

      observer.current?.(authState.currentUser);

      expect(nativeCallableMocks.callNativeFirebaseFunctionWithAuth).toHaveBeenCalledTimes(1);
      expect(webAuthRuntimeMocks.exchangeWebViewUser).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: originalOnline });
    }
  });

  it('retries a transient startup failure and transitions the fallback to the Web SDK user once', async () => {
    vi.useFakeTimers();
    let unsubscribe = () => {};
    try {
      vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
      window.localStorage.setItem(
        'allplays-native-auth-session',
        JSON.stringify({
          uid: 'native-user',
          email: 'native@example.com',
          provider: 'native-plugin'
        })
      );
      nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({
        user: { uid: 'native-user', email: 'native@example.com' }
      });
      nativeAuthenticationMocks.getIdToken.mockResolvedValue({ token: 'native-id-token' });
      nativeCallableMocks.callNativeFirebaseFunctionWithAuth
        .mockRejectedValueOnce(new Error('Native WebView authentication is temporarily unavailable.'))
        .mockResolvedValueOnce({ customToken: 'recovered-custom-token' });
      const observer: { current?: (user: unknown) => void } = {};
      authObserverMocks.onAuthStateChanged.mockImplementation((_auth: unknown, cb: (user: unknown) => void) => {
        observer.current = cb;
        return () => {};
      });
      const callback = vi.fn();
      unsubscribe = observeFirebaseUser(callback);

      observer.current?.(null);

      await vi.waitFor(() => {
        expect(callback).toHaveBeenCalledTimes(1);
      });
      expect(callback.mock.calls[0][0]).toEqual(
        expect.objectContaining({
          uid: 'native-user',
          isNativeRestSession: true
        })
      );

      await vi.runOnlyPendingTimersAsync();
      await vi.waitFor(() => {
        expect(callback).toHaveBeenCalledTimes(2);
      });
      expect(callback.mock.calls[1][0]).toEqual(expect.objectContaining({ uid: 'native-user' }));
      expect(callback.mock.calls[1][0]).not.toHaveProperty('isNativeRestSession', true);

      observer.current?.(authState.currentUser);

      expect(nativeCallableMocks.callNativeFirebaseFunctionWithAuth).toHaveBeenCalledTimes(2);
      expect(webAuthRuntimeMocks.exchangeWebViewUser).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
      vi.useRealTimers();
    }
  });
});

describe('getRouteForUser', () => {
  it('routes signed-out users to auth', () => {
    expect(getRouteForUser(null)).toBe('/auth');
  });

  it('routes every signed-in user to home, including coaches and admins', () => {
    const baseUser = { uid: 'user-1', email: 'user@example.com', displayName: 'User', emailVerified: true };
    expect(getRouteForUser({ ...baseUser, isAdmin: false, roles: [] } as never)).toBe('/home');
    expect(getRouteForUser({ ...baseUser, isAdmin: false, roles: ['coach'] } as never)).toBe('/home');
    expect(getRouteForUser({ ...baseUser, isAdmin: true, roles: ['admin', 'platformAdmin'] } as never)).toBe('/home');
  });
});

function createJsonResponse(payload: unknown) {
  return {
    ok: true,
    json: vi.fn(async () => payload)
  } as unknown as Response;
}

function installIndexedDbMock() {
  const objectStore = {
    delete: vi.fn(),
    put: vi.fn()
  };
  const database = {
    close: vi.fn(),
    createObjectStore: vi.fn(),
    objectStoreNames: {
      contains: vi.fn(() => true)
    },
    transaction: vi.fn(() => {
      const transaction: {
        error: Error | null;
        objectStore: ReturnType<typeof vi.fn>;
        onabort: (() => void) | null;
        oncomplete: (() => void) | null;
        onerror: (() => void) | null;
      } = {
        error: null,
        objectStore: vi.fn(() => objectStore),
        onabort: null,
        oncomplete: null,
        onerror: null
      };
      window.setTimeout(() => transaction.oncomplete?.(), 0);
      return transaction;
    })
  };
  const indexedDB = {
    open: vi.fn(() => {
      const request: {
        error: Error | null;
        result: typeof database;
        onerror: (() => void) | null;
        onsuccess: (() => void) | null;
        onupgradeneeded: (() => void) | null;
      } = {
        error: null,
        result: database,
        onerror: null,
        onsuccess: null,
        onupgradeneeded: null
      };
      window.setTimeout(() => request.onsuccess?.(), 0);
      return request;
    })
  };

  Object.defineProperty(window, 'indexedDB', {
    configurable: true,
    value: indexedDB
  });
}

describe('packet session lifecycle', () => {
  const key = 'allplays-native-auth-session';
  const user = { uid: 'u', getIdToken: vi.fn().mockResolvedValue('sdk') };
  const store = (data = {}) => localStorage.setItem(key, JSON.stringify({ ...user, provider: 'native-plugin', ...data }));
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    authState.currentUser = null;
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
    authObserverMocks.onAuthStateChanged.mockReset().mockReturnValue(vi.fn());
    nativeAuthenticationMocks.getCurrentUser.mockReset().mockResolvedValue({ user });
    nativeAuthenticationMocks.getIdToken.mockReset().mockResolvedValue({ token: 'plugin' });
    nativeAuthenticationMocks.addListener.mockReset().mockResolvedValue({});
  });
  afterEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it.each([
    ['email', 'signInWithEmailAndPassword'],
    ['signup', 'createUserWithEmailAndPassword'],
    ['Google', 'signInWithGoogle'],
    ['Apple', 'signInWithApple'],
    ['Apple reauthorization', 'signInWithApple'],
    ['email link', 'signInWithEmailLink']
  ] as const)('completes first native %s after retained auth events', async (path, method) => {
    const a = await import('./authService');
    const email = 'native@example.test';
    const principal = { uid: 'u', email };
    let current: typeof principal | null = null;
    let replay: (() => void) | undefined;
    nativeAuthenticationMocks.addListener.mockImplementationOnce((_event, notify) => {
      replay = () => {
        notify({ user: null });
        notify({ user: { uid: 'previous' } });
        notify({ user: current });
      };
      return Promise.resolve({ remove: vi.fn() });
    });
    nativeAuthenticationMocks.getCurrentUser.mockImplementation(async () => {
      replay?.();
      replay = undefined;
      return { user: current };
    });
    const provider = nativeAuthenticationMocks[method].mockReset().mockImplementation(async () => {
      current = principal;
      return { user: principal, credential: { authorizationCode: 'test-code' } };
    });
    legacySignupFlowMocks.executeEmailPasswordSignup.mockImplementationOnce(({ dependencies }) =>
      dependencies.createUserWithEmailAndPassword(null, email, 'test-password')
    );
    legacyAuthMocks.updateUserProfile.mockResolvedValue(undefined);
    nativeAuthenticationMocks.revokeAccessToken.mockResolvedValue(undefined);
    vi.stubGlobal('fetch', vi.fn(async () => createJsonResponse({ users: [] })));

    switch (path) {
      case 'email': await a.signInWithEmail(email, 'test-password'); break;
      case 'signup': await a.signUpWithEmail(email, 'test-password', 'test-code'); break;
      case 'Google': await a.signInWithGoogleAccount(); break;
      case 'Apple': await a.signInWithAppleAccount(); break;
      case 'Apple reauthorization': await a.revokeCurrentAppleAuthorizationForDeletion(); break;
      case 'email link': await a.completeEmailLink(email, 'https://example.test/?mode=signIn&oobCode=test'); break;
    }
    expect(provider).toHaveBeenCalledOnce();
    expect(authState.currentUser).toMatchObject({ uid: principal.uid });
    expect(a.capturePacketSession(principal.uid).uid).toBe(principal.uid);
  });

  it.each(['explicit sign-out', 'native sign-out', 'native replacement'])(
    'does not dispatch a provider after %s during native sign-in preparation', async (transition) => {
      const a = await import('./authService');
      if (transition !== 'explicit sign-out') store();
      let done!: () => void;
      nativeAuthenticationMocks.getCurrentUser.mockImplementationOnce(() => new Promise(resolve => {
        done = () => resolve({ user });
      }));
      const provider = nativeAuthenticationMocks.signInWithEmailAndPassword.mockReset().mockResolvedValue({ user });
      const signIn = a.signInWithEmail('native@example.test', 'test-password');
      void signIn.catch(() => undefined);
      await vi.waitFor(() => expect(done).toBeDefined());
      if (transition === 'explicit sign-out') {
        await a.signOut();
      } else {
        const notify = nativeAuthenticationMocks.addListener.mock.calls[0]?.[1];
        notify({ user: transition === 'native sign-out' ? null : { uid: 'other' } });
      }
      done();
      await expect(signIn).rejects.toThrow('Native sign-in changed');
      expect(provider).not.toHaveBeenCalled();
      expect(authState.currentUser).toBeNull();
    }
  );

  it('retires a cold sign-in on a native sign-out after provider dispatch', async () => {
    const a = await import('./authService');
    let finish!: () => void;
    const provider = nativeAuthenticationMocks.signInWithEmailAndPassword.mockReset().mockImplementation(
      () => new Promise(resolve => {
        finish = () => resolve({ user });
      })
    );
    const signIn = a.signInWithEmail('native@example.test', 'test-password');
    void signIn.catch(() => undefined);
    await vi.waitFor(() => expect(provider).toHaveBeenCalledOnce());

    const notify = nativeAuthenticationMocks.addListener.mock.calls[0][1];
    notify({ user: null });
    finish();

    await expect(signIn).rejects.toThrow('Native sign-in changed');
    expect(nativeAuthenticationMocks.getIdToken).not.toHaveBeenCalled();
    expect(authState.currentUser).toBeNull();
  });

  it('tracks SDK identity once, independent of overlapping observers and failed cleanup', async () => {
    const a = await import('./authService');
    expect(() => a.capturePacketSession('u')).toThrow();
    authState.currentUser = user as never;
    store({ uid: 'other' });
    expect(() => a.capturePacketSession('u')).toThrow();
    localStorage.clear();
    const session = a.capturePacketSession('u');
    const observer = authObserverMocks.onAuthStateChanged.mock.calls[0][1];
    observer(user);
    const stop = [a.observeFirebaseUser(vi.fn()), a.observeFirebaseUser(vi.fn())];
    expect(await a.packetToken(session, false, vi.fn())).toBe('sdk');
    stop.forEach((unsubscribe) => unsubscribe());
    observer(null);
    observer(user);
    expect(() => a.assertPacketSession(session)).toThrow();
    webAuthRuntimeMocks.signOut.mockRejectedValueOnce(Error());
    const cleanup = a.signOut();
    expect(() => a.capturePacketSession('u')).toThrow();
    await cleanup;
    expect(() => a.capturePacketSession('u')).toThrow();
    observer(user);
    expect(() => a.capturePacketSession('u')).toThrow();
    observer((authState.currentUser = { ...user } as never));
    expect(a.capturePacketSession('u').uid).toBe('u');
  });

  it.each([
    ['signed out', false, null],
    ['signed out', true, null],
    ['account changed', false, { uid: 'other' }],
    ['account changed', true, { uid: 'other' }]
  ] as const)('requires a fresh session after native %s (cleanup rejects: %s)', async (_event, rejects, nativeUser) => {
    const a = await import('./authService');
    authState.currentUser = user as never;
    store();
    const old = a.capturePacketSession('u');
    let finish!: () => void;
    const cleanup = new Promise<void>((resolve, reject) => {
      finish = rejects ? () => reject(Error('cleanup failed')) : resolve;
    });
    webAuthRuntimeMocks.signOut.mockReturnValueOnce(cleanup);
    const listener = nativeAuthenticationMocks.addListener.mock.calls.find(([event]) => event === 'authStateChange')![1];
    listener({ user: nativeUser });
    expect(() => a.assertPacketSession(old, true)).toThrow('Packet session changed');
    expect(() => a.capturePacketSession('u')).toThrow('Packet session changed');
    finish();
    await cleanup.catch(() => undefined);
    expect(() => a.capturePacketSession('u')).toThrow('Packet session changed');
    const observer = authObserverMocks.onAuthStateChanged.mock.calls[0][1];
    observer((authState.currentUser = { ...user } as never));
    const fresh = await vi.waitFor(() => a.capturePacketSession('u'));
    a.assertPacketSession(fresh, true);
    await expect(a.packetToken(fresh, false, vi.fn())).resolves.toBe('sdk');
    expect(() => a.assertPacketSession(old, true)).toThrow('Packet session changed');
  });

  it.each([
    ['explicit sign-out', 'profile'],
    ['explicit sign-out', 'bridge'],
    ['native sign-out', 'profile'],
    ['native sign-out', 'bridge'],
    ['native account change', 'profile'],
    ['native account change', 'bridge']
  ] as const)('requires a current sign-in after %s during %s preparation', async (transition, stage) => {
    const a = await import('./authService');
    store();
    nativeAuthenticationMocks.signInWithEmailAndPassword.mockResolvedValue({ user });
    let finish!: () => void;
    let start!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const profile = () => createJsonResponse({ users: [] });
    const fetchMock = vi.fn(async () => profile());
    if (stage === 'profile') {
      fetchMock.mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve(profile());
        start();
      }));
    } else {
      nativeCallableMocks.callNativeFirebaseFunctionWithAuth.mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ customToken: 'test-token' });
        start();
      }));
    }
    vi.stubGlobal('fetch', fetchMock);
    const old = a.signInWithEmail('parent@example.test', 'example-password');
    void old.catch(() => undefined);
    await started;
    if (transition === 'explicit sign-out') {
      await a.signOut();
    } else {
      const listener = nativeAuthenticationMocks.addListener.mock.calls.find(([event]) => event === 'authStateChange')![1];
      listener({ user: transition === 'native sign-out' ? null : { uid: 'another' } });
    }
    finish();
    await expect(old).rejects.toThrow();
    expect(localStorage.getItem(key)).toBeNull();

    authState.currentUser = user as never;
    vi.stubGlobal('fetch', vi.fn(async () => createJsonResponse({ users: [] })));
    await expect(a.signInWithEmail('parent@example.test', 'example-password')).resolves.toMatchObject({ user: { uid: 'u' } });
    a.assertPacketSession(a.capturePacketSession('u'), true);
  });

  it.each([false, true])('keeps the latest completed native sign-in when an older lookup settles (rejects: %s)', async (rejects) => {
    const a = await import('./authService');
    authState.currentUser = user as never;
    nativeAuthenticationMocks.signInWithEmailAndPassword
      .mockResolvedValueOnce({ user: { ...user, displayName: 'First' } })
      .mockResolvedValueOnce({ user: { ...user, displayName: 'Latest' } });
    let finish!: () => void;
    const delayed = new Promise<ReturnType<typeof createJsonResponse>>((resolve, reject) => {
      finish = () => rejects ? reject(Error('Lookup failed')) : resolve(createJsonResponse({ users: [] }));
    });
    let start!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    vi.stubGlobal('fetch', vi.fn(async () => createJsonResponse({ users: [] })).mockImplementationOnce(() => {
      start();
      return delayed;
    }));
    const old = a.signInWithEmail('parent@example.test', 'example-password');
    void old.catch(() => undefined);
    await started;
    await expect(a.signInWithEmail('parent@example.test', 'example-password')).resolves.toMatchObject({
      user: { displayName: 'Latest' }
    });
    const current = a.capturePacketSession('u');
    finish();
    await expect(old).rejects.toThrow();
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ displayName: 'Latest' });
    a.assertPacketSession(current, true);
  });

  function holdWebViewConfirmation() {
    let signalStarted!: () => void;
    let resolve!: (stagedUser: typeof user) => void;
    let reject!: (error: Error) => void;
    const started = new Promise<void>(done => { signalStarted = done; });
    const exchange = new Promise<typeof user>((done, fail) => { resolve = done; reject = fail; });
    webAuthRuntimeMocks.exchangeWebViewUser.mockImplementationOnce(() => {
      signalStarted();
      return exchange;
    });
    return { started, resolve, reject };
  }

  it.each([
    ['sign-out', false, false, false],
    ['sign-out', true, false, false],
    ['sign-out', false, true, false],
    ['sign-out', false, false, true],
    ['native sign-out', false, false, false],
    ['native account change', false, false, false]
  ] as const)('requires current WebView confirmation after %s (cleanup error: %s, startup: %s, UI: %s)',
    async (transition, cleanupError, startup, observe) => {
      const a = await import('./authService');
      store();
      legacyAuthMocks.updateUserProfile.mockResolvedValue(undefined);
      nativeAuthenticationMocks.signInWithEmailAndPassword.mockResolvedValue({ user });
      vi.stubGlobal('fetch', vi.fn(async () => createJsonResponse({ users: [] })));
      const stop = observe ? a.observeFirebaseUser(vi.fn()) : undefined;
      try {
        const exchange = holdWebViewConfirmation();
        const pending = startup ? a.ensureNativeWebViewAuthSession('u') :
          a.signInWithEmail('parent@example.test', 'example-password');
        const rejected = expect(pending).rejects.toThrow();
        await exchange.started;
        const nativeUser = transition === 'native account change' ? { uid: 'other' } : null;
        nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({ user: nativeUser });
        if (transition === 'sign-out') {
          if (cleanupError) webAuthRuntimeMocks.signOut.mockRejectedValueOnce(Error('cleanup unavailable'));
          await a.signOut();
        } else {
          const listener = nativeAuthenticationMocks.addListener.mock.calls.find(([event]) => event === 'authStateChange')![1];
          listener({ user: nativeUser });
        }
        exchange.resolve(user);
        await rejected;
        expect(authState.currentUser).toBeNull();
        expect(a.getNativeAuthUserId()).toBeNull();
        expect(() => a.capturePacketSession('u')).toThrow();

        nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({ user });
        await a.signInWithEmail('parent@example.test', 'example-password');
        a.assertPacketSession(a.capturePacketSession('u'), true);
      } finally {
        stop?.();
      }
    }
  );

  it.each([
    ['u', false, false],
    ['u', false, true],
    ['other', false, false],
    ['other', true, false]
  ] as const)('preserves confirmed WebView identity %s (earlier error: %s, UI: %s)',
    async (confirmedUid, earlierError, observe) => {
      const a = await import('./authService');
      const latestUser = { ...user, uid: confirmedUid, displayName: 'Confirmed' };
      legacyAuthMocks.updateUserProfile.mockResolvedValue(undefined);
      nativeAuthenticationMocks.signInWithEmailAndPassword
        .mockResolvedValueOnce({ user })
        .mockResolvedValueOnce({ user: latestUser });
      vi.stubGlobal('fetch', vi.fn(async () => createJsonResponse({ users: [] })));
      const stop = observe ? a.observeFirebaseUser(vi.fn()) : undefined;
      try {
        const exchange = holdWebViewConfirmation();
        const pending = a.signInWithEmail('parent@example.test', 'example-password');
        const rejected = expect(pending).rejects.toThrow();
        await exchange.started;
        nativeAuthenticationMocks.getCurrentUser.mockResolvedValue({ user: latestUser });
        await a.signInWithEmail('parent@example.test', 'example-password');
        const confirmed = a.capturePacketSession(confirmedUid);
        if (earlierError) exchange.reject(Error('confirmation unavailable'));
        else exchange.resolve(user);
        await rejected;
        expect(authState.currentUser).toBe(confirmed.sdk);
        expect(a.getNativeAuthUserId()).toBe(confirmedUid);
        a.assertPacketSession(confirmed, true);
      } finally {
        stop?.();
      }
    }
  );

  it('confirms a new WebView session only after an earlier local SDK commit settles', async () => {
    const a = await import('./authService');
    legacyAuthMocks.updateUserProfile.mockResolvedValue(undefined);
    nativeAuthenticationMocks.signInWithEmailAndPassword.mockResolvedValue({ user });
    vi.stubGlobal('fetch', vi.fn(async () => createJsonResponse({ users: [] })));
    let release!: () => void;
    let signalStarted!: () => void;
    const started = new Promise<void>(resolve => { signalStarted = resolve; });
    const heldCommit = new Promise<void>(resolve => { release = resolve; });
    const earlier = { ...user };
    webAuthRuntimeMocks.updateCurrentUser.mockImplementationOnce(async () => {
      webAuthRuntimeMocks.beforeAuthStateChanged.mock.lastCall![1](earlier);
      authState.currentUser = earlier as never;
      signalStarted();
      await heldCommit;
    });
    const pending = a.signInWithEmail('parent@example.test', 'example-password');
    const rejected = expect(pending).rejects.toThrow();
    await started;
    const latest = a.signInWithEmail('parent@example.test', 'example-password');
    try {
      await vi.waitFor(() => expect(webAuthRuntimeMocks.exchangeWebViewUser).toHaveBeenCalledTimes(2));
    } finally {
      release();
      await Promise.allSettled([pending, latest]);
    }
    await rejected;
    await latest;
    const confirmed = a.capturePacketSession('u');
    expect(confirmed.sdk).not.toBe(earlier);
    a.assertPacketSession(confirmed, true);
  });

  it('pins plugin credentials, not mutable metadata, and checks retirement after listener registration', async () => {
    const a = await import('./authService');
    store();
    let finish!: () => void;
    nativeAuthenticationMocks.addListener.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    const session = a.capturePacketSession('u');
    expect(() => a.assertPacketSession(session, true)).toThrow();
    store({ emailVerified: true });
    a.assertPacketSession(session);
    const pending = a.packetToken(session, true, vi.fn());
    await a.signOut();
    finish();
    await expect(pending).rejects.toThrow();
    expect(nativeAuthenticationMocks.getIdToken).not.toHaveBeenCalled();
  });

  it.each([false, true])('uses the plugin and retires on same-account login (dual: %s)', async (dual) => {
    const a = await import('./authService');
    if (dual) authState.currentUser = user as never;
    store();
    const s = a.capturePacketSession('u');
    expect(await a.packetToken(s, true, vi.fn())).toBe('plugin');
    nativeAuthenticationMocks.signInWithApple.mockResolvedValueOnce({ user });
    let retired = false;
    nativeAuthenticationMocks.getCurrentUser.mockImplementationOnce(async () => {
      try { a.assertPacketSession(s); } catch { retired = true; }
      return { user };
    });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(Error()));
    await a.signInWithAppleAccount().catch(() => undefined);
    expect(retired).toBe(true);
    expect(() => a.assertPacketSession(s)).toThrow();
  });

  it.each(['signout', 'expired', 'mismatch', 'stable'])('guards volatile refresh: %s', async (mode) => {
    const a = await import('./authService');
    store({ provider: 'rest', idToken: 'old', refreshToken: 'test', expirationTime: Date.now() + 120000 });
    const s = a.capturePacketSession('u');
    let expired = false;
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (mode === 'signout') await a.signOut();
      expired = mode === 'expired';
      return { ok: true, json: async () => ({ user_id: mode === 'mismatch' ? 'v' : 'u', id_token: 'new' }) };
    }));
    const result = a.packetToken(s, true, () => { if (expired) throw Error(); });
    if (mode === 'stable') await expect(result).resolves.toBe('new');
    else await expect(result).rejects.toThrow();
    if (mode === 'signout') expect(localStorage.getItem(key)).toBeNull();
    else expect(await a.getNativeAuthIdToken()).toBe(mode === 'stable' ? 'new' : 'old');
  });

  describe('guarded packet credentials', () => {
    const plugin = nativeAuthenticationMocks, unavailable = 'Practice packet unavailable.';
    const rest = { uid: 'u', provider: 'rest', idToken: 'old', refreshToken: 'initial', expirationTime: Date.now() + 300000 };
    const valid = { user_id: 'u', id_token: 'fresh' };
    const response = (body = valid) => ({ ok: true, json: async () => body });
    async function fixture() {
      installTestLocalStorage();
      vi.doMock('./adapters/legacyScheduleDb', () => ({}));
      const a = await import('./authService');
      const { runPacketOperation: run } = await import('./parentPacketTransport');
      vi.useFakeTimers();
      const current = () => a.capturePacketSession('u');
      const ctl = new AbortController();
      const caller = { signal: ctl.signal, deadline: Date.now() + 1000, check: vi.fn() };
      const token = (s = current(), force = true, owner = ctl) =>
        run(s, { ...caller, signal: owner.signal, deadline: Date.now() + 1000 }, op => a.packetToken(s, force, op.check, op));
      return { a, run, current, ctl, caller, token };
    }
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.doUnmock('./adapters/legacyScheduleDb'); });

    const stages = ['sdk', 'listener', 'before', 'token', 'after', 'init', 'headers', 'fetch', 'body'];
    const cases = stages.flatMap((stage, i) => ['abort', 'out', 'same', 'other', 'deadline'].flatMap(mode =>
      [false, true].flatMap(reject => [false, true].map(late => ({ stage, i, mode, reject, late })))));
    it.each(cases)('retires $stage: $mode reject=$reject late=$late', async ({ i, mode, reject, late }) => {
      const { ctl, token } = await fixture();
      let settle!: () => void;
      const starts: number[] = [];
      function hold(index: number, value: unknown) {
        starts.push(index);
        return index !== i ? Promise.resolve(value) : new Promise((done, fail) => {
          settle = () => reject ? fail(Error('offline')) : done(value);
        });
      }
      const sdk = { uid: 'u', getIdToken: () => hold(0, 'old') };
      authState.currentUser = sdk as never;
      if (!i) vi.mocked(Capacitor.isNativePlatform).mockReturnValue(false);
      else store(i < 5 ? {} : rest);
      plugin.addListener.mockImplementationOnce(() => hold(1, {}));
      plugin.getCurrentUser.mockImplementationOnce(() => hold(2, { user })).mockImplementationOnce(() => hold(4, { user }));
      plugin.getIdToken.mockImplementationOnce(() => hold(3, { token: 'old' }));
      vi.stubGlobal('__allplaysPrimaryFirebaseOptions', authState.app.options);
      vi.stubGlobal('__allplaysPrimaryAppCheckInitialization', { then: (ok: () => void, no: () => void) => hold(5, {}).then(ok, no) });
      vi.stubGlobal('__allplaysPrimaryAppCheckTokenGetter', () => hold(6, { token: 'test' }));
      vi.stubGlobal('fetch', () => hold(7, { ok: true, json: () => hold(8, valid) }));
      const warn = vi.spyOn(console, 'warn'), deliver = vi.fn();
      const pending = expect(token().then(deliver)).rejects.toThrow(unavailable);
      const write = vi.mocked(localStorage.setItem).mockClear();
      await vi.advanceTimersByTimeAsync(751);
      const expected = stages.map((_, n) => n).slice(i >= 5 ? 5 : i ? 1 : 0, i + 1);
      expect(starts).toEqual(expected);
      if (mode === 'abort') ctl.abort();
      else if (mode !== 'deadline') authState.currentUser = mode === 'out' ? null : { ...sdk, uid: mode === 'same' ? 'u' : 'v' } as never;
      await vi.advanceTimersByTimeAsync(mode === 'deadline' ? 249 : mode === 'abort' ? 0 : 100);
      await pending;
      if (!late) { settle(); await vi.advanceTimersByTimeAsync(0); }
      vi.mocked(Capacitor.isNativePlatform).mockReturnValue(false);
      authState.currentUser = user as never;
      await expect(token(undefined, false, new AbortController())).resolves.toBe('sdk');
      if (late) settle();
      await vi.advanceTimersByTimeAsync(0);
      expect(starts).toEqual(expected);
      for (const fn of [write, warn, deliver]) expect(fn).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(['', '{', '{"uid":"u"}', 'blocked', JSON.stringify(rest)])('observes native metadata quietly: %#', async raw => {
      const { token, current, run, caller } = await fixture();
      store(rest);
      const s = current(), open = vi.fn();
      vi.stubGlobal('indexedDB', { open });
      const writes = vi.mocked(localStorage.setItem).mockClear();
      authWarn.mockClear();
      const pending = expect(run(s, caller, () => new Promise(() => {}))).rejects.toThrow(unavailable);
      const get = localStorage.getItem;
      localStorage.getItem = () => { if (raw === 'blocked') throw Error(); return raw; };
      await expect(token(s, false)).rejects.toThrow(unavailable);
      await vi.advanceTimersByTimeAsync(100);
      await pending;
      localStorage.getItem = get;
      for (const fn of [writes, open, authWarn]) expect(fn).not.toHaveBeenCalled();
      vi.restoreAllMocks();
      expect(await token(s, false)).toBe('old');
    });

    it('requires SDK identity, listener readiness and matching plugin users around a nonblank token', async () => {
      const { run, current, token, caller } = await fixture();
      store();
      plugin.addListener.mockRejectedValueOnce(Error());
      await expect(token()).rejects.toThrow(unavailable);
      expect(plugin.getCurrentUser).not.toHaveBeenCalled();
      await expect(run(current(), caller, op => op.step(user.getIdToken, true))).rejects.toThrow(unavailable);
      plugin.getCurrentUser.mockResolvedValueOnce({ user: null });
      await expect(token()).rejects.toThrow(unavailable);
      expect(plugin.getIdToken).not.toHaveBeenCalled();
      plugin.getCurrentUser.mockResolvedValueOnce({ user }).mockResolvedValueOnce({ user: { uid: 'v' } });
      await expect(token()).rejects.toThrow(unavailable);
      plugin.getIdToken.mockResolvedValueOnce({ token: ' ' });
      await expect(token()).rejects.toThrow(unavailable);
    });

    it('isolates plugin checks from ordinary verification, reuse and force', async () => {
      const { token, a, current } = await fixture();
      store();
      authState.currentUser = user as never;
      const s = current(), ctl = new AbortController();
      let release!: () => void;
      plugin.getCurrentUser.mockReturnValueOnce(new Promise(resolve => { release = () => resolve({ user }); }));
      const retired = token(s, false, ctl);
      await vi.advanceTimersByTimeAsync(0);
      let done!: () => void;
      plugin.getCurrentUser.mockReturnValueOnce(new Promise(resolve => { done = () => resolve({ user }); }));
      const ordinary = a.getNativeAuthIdToken();
      await vi.advanceTimersByTimeAsync(0);
      const live = token(s);
      ctl.abort();
      await expect(retired).rejects.toThrow(unavailable);
      expect(await live).toBe('plugin');
      release();
      done();
      expect(await ordinary).toBe('plugin');
      expect(await a.getNativeAuthIdToken()).toBe('plugin');
      expect(plugin.getIdToken.mock.calls).toEqual([[{ forceRefresh: true }], [{ forceRefresh: false }]]);
    });

    it.each([true, false])('keeps the newer ordinary refresh (reject: %s)', async reject => {
      const { token, a, current } = await fixture();
      store(rest);
      const s = current();
      let finish!: () => void;
      const fetch = vi.fn().mockImplementationOnce(() => new Promise((ok, no) => {
        finish = () => reject ? no(Error()) : ok(response());
      })).mockResolvedValueOnce(response({ ...valid, id_token: 'winner' })).mockResolvedValue(response());
      vi.stubGlobal('fetch', fetch);
      const old = expect(token(s)).rejects.toThrow(unavailable);
      await vi.advanceTimersByTimeAsync(0);
      expect(await a.getNativeAuthIdToken(true)).toBe('winner');
      finish();
      await old;
      expect(await token(s, false)).toBe('winner');
      expect(await token(s)).toBe('fresh');
      expect(await a.getNativeAuthIdToken()).toBe('fresh');
      expect(localStorage.getItem(key)).not.toMatch(/Token|fresh/);
    });

    it('validates refresh before writing and never extends a short lifetime', async () => {
      const { a, token, current } = await fixture();
      store(rest);
      const s = current(), fetch = vi.fn(), writes = vi.mocked(localStorage.setItem).mockClear();
      vi.stubGlobal('fetch', fetch);
      for (const fields of [{ user_id: 'v' }, { id_token: ' ' }, { refresh_token: null }, { refresh_token: '' },
        ...[0, null, '1.2', '3s', 1e14].map(expires_in => ({ expires_in }))]) {
        fetch.mockResolvedValueOnce(response({ ...valid, ...fields }));
        await expect(token(s)).rejects.toThrow(unavailable);
      }
      fetch.mockRejectedValueOnce(Error()).mockResolvedValueOnce(new Response('{')).mockResolvedValueOnce({ ...response(), ok: false });
      for (let i = 0; i < 3; i++) await expect(token(s)).rejects.toThrow(unavailable);
      expect(writes).not.toHaveBeenCalled();
      expect(await token(s, false)).toBe('old');
      fetch.mockResolvedValueOnce({ ...response(), json: async () => ({ ...valid, expires_in: '1', refresh_token: 'next' }) });
      expect(await token(s)).toBe('fresh');
      fetch.mockResolvedValueOnce(response({ ...valid, id_token: 'second' }));
      expect(await a.getNativeAuthIdToken()).toBe('second');
      expect(fetch.mock.lastCall?.[1].body.get('refresh_token')).toBe('next');
    });
  });
});
