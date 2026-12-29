// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { deleteApp, getApps, initializeApp } from '@legacy/vendor/firebase-app.js';
import { beforeAuthStateChanged, initializeAuth, inMemoryPersistence, signOut, updateCurrentUser } from '@legacy/vendor/firebase-auth.js';

const attestation = vi.hoisted(() => vi.fn());
vi.mock('./adapters/legacyFirebaseAppCheck', () => ({
  getPrimaryAppCheckToken: attestation
}));
vi.mock('./adapters/legacyFirebaseAuthSdk', async (load) => ({
  ...(await load<typeof import('./adapters/legacyFirebaseAuthSdk')>()),
  initializePrimaryAppCheck: vi.fn(async () => undefined)
}));
vi.mock('./nativeRuntime', () => ({ isNativeRuntime: () => true }));

function testToken(claims: Record<string, unknown>) {
  return `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify(claims)).replace(/=+$/, '')}.synthetic`;
}

it('exchanges in memory off the default app and publishes only an approved SDK user', async () => {
  const app = initializeApp({ apiKey: 'demo-key', projectId: 'demo-allplays', appId: 'demo-app' });
  const now = Math.floor(Date.now() / 1000);
  const appCheckToken = testToken({ iat: now, exp: now + 3600 });
  const idToken = testToken({ iat: now, exp: now + 3600, sub: 'demo-user' });
  attestation.mockResolvedValue(appCheckToken);
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    expect(url.hostname).toBe('identitytoolkit.googleapis.com');
    expect(url.searchParams.get('key')).toBe('demo-key');
    if (url.pathname.endsWith('accounts:signInWithCustomToken')) {
      expect(new Headers(init?.headers).get('X-Firebase-AppCheck')).toBe(appCheckToken);
      return new Response(JSON.stringify({ idToken, refreshToken: 'demo-refresh', expiresIn: '3600', localId: 'demo-user' }));
    }
    expect(url.pathname).toMatch(/accounts:lookup$/);
    return new Response(JSON.stringify({ users: [{ localId: 'demo-user' }] }));
  });
  vi.stubGlobal('fetch', fetchMock);
  try {
    const { auth, withNativeWebViewUser } = await import('./firebaseAuthRuntime');
    const seen: unknown[] = [];
    const stop = beforeAuthStateChanged(auth, (user: unknown) => { seen.push(user); });
    try {
      const names: string[] = [];
      await withNativeWebViewUser('demo-custom-token', async (staged) => {
        names.push(staged.auth.app.name);
        expect(staged.uid).toBe('demo-user');
        expect(auth.currentUser).toBeNull();
        expect(seen).toEqual([]);
        await updateCurrentUser(auth, staged);
        expect(auth.currentUser).toBe(seen[0]);
        expect(auth.currentUser).not.toBe(staged);
      });
      expect(auth.currentUser.uid).toBe('demo-user');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const confirmed = auth.currentUser;
      const denied = new Error('Publication denied');
      await expect(withNativeWebViewUser('demo-custom-token', async (staged) => {
        names.push(staged.auth.app.name);
        throw denied;
      })).rejects.toBe(denied);
      expect(auth.currentUser).toBe(confirmed);
      await signOut(auth);
      expect(auth.currentUser).toBeNull();

      // Reopen each named app to check the SDK's process-local persistence.
      expect(new Set(names).size).toBe(2);
      for (const name of names) {
        expect(getApps().some((candidate: { name: string }) => candidate.name === name)).toBe(false);
        const reopened = initializeApp(app.options, name);
        try {
          const restored = initializeAuth(reopened, { persistence: inMemoryPersistence });
          await restored.authStateReady();
          expect.soft(restored.currentUser === null, name).toBe(true);
        } finally {
          await deleteApp(reopened);
        }
      }
    } finally {
      stop();
    }
  } finally {
    vi.unstubAllGlobals();
    await deleteApp(app);
  }
});
