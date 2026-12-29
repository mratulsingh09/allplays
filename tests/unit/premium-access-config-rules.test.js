import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import {
  collection, deleteDoc, deleteField, disableNetwork, doc, documentId, enableNetwork,
  getDoc, getDocFromServer, getDocs, onSnapshot, query, setDoc, Timestamp, updateDoc, where
} from 'firebase/firestore';
import { buildCertificateDefaultsCompatibilityRules } from '../../scripts/build-certificate-defaults-compat-rules.mjs';
import { compactFirestoreRules } from '../../scripts/compact-firestore-rules.mjs';
import { validateFirestoreRulesDeployBudget } from '../../scripts/validate-firebase-rules-ci.mjs';

const rules = readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8');

describe('global premium access Firestore rules', () => {
  it('keeps the flag public, exact, admin-controlled, and free of billing state', () => {
    expect(rules).toContain("data.keys().hasOnly(['openToAll', 'updatedAt'])");
    expect(rules).toContain("data.keys().hasAll(['openToAll'])");
    expect(rules).toContain('data.openToAll is bool');
    expect(rules).toMatch(/match \/platformConfig\/\{configId\}[\s\S]*?allow get: if configId == 'premium';/);
    expect(rules).toMatch(/match \/platformConfig\/\{configId\}[\s\S]*?allow list: if false;/);
    expect(rules).toMatch(/match \/platformConfig\/\{configId\}[\s\S]*?isGlobalAdmin\(\)/);
    expect(rules).toMatch(/match \/platformConfig\/\{configId\}[\s\S]*?allow delete: if false;/);
  });

  describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)('emulator authorization coverage', () => {
    let testEnv;

    beforeAll(async () => {
      testEnv = await initializeTestEnvironment({
        projectId: 'demo-allplays',
        firestore: { rules }
      });
    }, 60000);

    beforeEach(async () => {
      await testEnv.clearFirestore();
      await testEnv.withSecurityRulesDisabled(async (context) => {
        const firestore = context.firestore();
        await setDoc(doc(firestore, 'users/admin-1'), { isAdmin: true });
        await setDoc(doc(firestore, 'platformConfig/premium'), { openToAll: true });
      });
    });

    afterAll(async () => {
      if (!testEnv) return;
      try { await testEnv.clearFirestore(); } finally { await testEnv.cleanup(); }
    }, 60000);

    it('allows anyone to get the exact premium flag but denies collection listing', async () => {
      const publicDb = testEnv.unauthenticatedContext().firestore();
      await assertSucceeds(getDoc(doc(publicDb, 'platformConfig/premium')));
      await assertFails(getDocs(collection(publicDb, 'platformConfig')));
      await assertFails(getDoc(doc(publicDb, 'platformConfig/other')));
    });

    it('allows only a global admin to write the exact boolean schema', async () => {
      const userDb = testEnv.authenticatedContext('user-1').firestore();
      const adminDb = testEnv.authenticatedContext('admin-1').firestore();
      const premiumRef = doc(adminDb, 'platformConfig/premium');

      await assertFails(updateDoc(doc(userDb, 'platformConfig/premium'), { openToAll: false }));
      await assertSucceeds(updateDoc(premiumRef, { openToAll: false, updatedAt: Timestamp.now() }));
      await assertFails(setDoc(premiumRef, { openToAll: 'false' }));
      await assertFails(setDoc(premiumRef, { openToAll: false, stripeCustomerId: 'private' }));
      await assertFails(setDoc(doc(adminDb, 'platformConfig/other'), { openToAll: false }));
      await assertFails(deleteDoc(premiumRef));
    });

    it('allows a global admin to persist the first off value when the default-open document is absent', async () => {
      await testEnv.withSecurityRulesDisabled(async (context) => {
        await deleteDoc(doc(context.firestore(), 'platformConfig/premium'));
      });

      const adminDb = testEnv.authenticatedContext('admin-1').firestore();
      const premiumRef = doc(adminDb, 'platformConfig/premium');
      await assertSucceeds(setDoc(premiumRef, {
        openToAll: false,
        updatedAt: Timestamp.now()
      }));
      const snapshot = await getDoc(premiumRef);
      expect(snapshot.exists()).toBe(true);
      expect(snapshot.data()).toMatchObject({ openToAll: false });
    });
  });
});

const variants = [
  ['raw', rules],
  ['compacted final', compactFirestoreRules(rules)],
  ['compacted compatibility', compactFirestoreRules(buildCertificateDefaultsCompatibilityRules(rules))]
];
const initialize = (source) => initializeTestEnvironment({
  projectId: 'demo-allplays', firestore: { rules: source }
});
const fees = (db) => doc(db, 'platformConfig/fees');
const policy = 'securityPolicies/verifiedEmail';
const off = { enabled: false };
const on = { enabled: true };
const claims = (verified, actor = 'fixture') => ({
  email: [actor, 'example.invalid'].join('@'), email_verified: verified
});
const denied = (operation) => expect(operation).rejects.toMatchObject({ code: 'permission-denied' });

async function readExact(ref, expected) {
  const snapshot = await getDocFromServer(ref);
  expect(snapshot.exists()).toBe(expected !== undefined);
  expect(snapshot.data()).toStrictEqual(expected);
}

it.each(variants.slice(1))('keeps the %s rules within the deploy budget', (_label, source) => {
  expect(() => validateFirestoreRulesDeployBudget(source)).not.toThrow();
});

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)('public fees flag authorization', () => {
  // The variants share the same demo database. Restore raw rules for later suites.
  afterAll(async () => {
    const restored = await initialize(rules);
    await restored.cleanup();
  }, 60000);

  describe.each(variants)('%s rules', (_label, source) => {
    let env, visitor, admin;
    let listeners;
    const client = (uid, token = claims(true)) => env.authenticatedContext(uid, token).firestore();
    const seed = (entries) => env.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      for (const [path, value] of Object.entries(entries)) {
        if (value === undefined) await deleteDoc(doc(db, path));
        else await setDoc(doc(db, path), value);
      }
    });
    const observe = (db) => {
      const confirmed = [];
      const pending = [];
      let error;
      listeners.push(onSnapshot(fees(db), { includeMetadataChanges: true }, (snapshot) => {
        if (snapshot.metadata.hasPendingWrites) pending.push(snapshot.data());
        else if (!snapshot.metadata.fromCache) confirmed.push(snapshot.data());
      }, (cause) => { error = cause; }));
      const waitFor = (check) => expect.poll(() => {
        if (error) throw error;
        return check();
      }, { timeout: 15000 });
      return { confirmed, pending, waitFor };
    };

    beforeAll(async () => { env = await initialize(source); }, 60000);
    beforeEach(async () => {
      listeners = [];
      visitor = env.unauthenticatedContext().firestore();
      admin = client('global');
      await seed({ 'users/global': { isAdmin: true } });
    }, 60000);
    afterEach(async () => {
      listeners.forEach((unsubscribe) => unsubscribe());
      await env?.clearFirestore();
    }, 60000);
    afterAll(async () => {
      if (!env) return;
      try { await env.clearFirestore(); } finally { await env.cleanup(); }
    }, 60000);

    it('confirms missing, false, true and false on the same four listeners and server reads', async () => {
      await seed({
        'teams/team': { ownerId: 'staff' },
        'teams/team/players/player': {},
        'users/parent': { parentPlayerKeys: ['team::player'] }
      });
      const readers = [visitor, client('staff'), client('parent', claims(false)), admin];
      const observers = readers.map(observe);
      const states = [];
      const writes = [
        [undefined, async () => {}],
        [off, () => setDoc(fees(admin), off)],
        [on, () => updateDoc(fees(admin), on)],
        [off, () => updateDoc(fees(admin), off)]
      ];
      for (const [value, write] of writes) {
        await write();
        states.push(value);
        await Promise.all(readers.map((db, index) => {
          const observer = observers[index];
          return Promise.all([
            readExact(fees(db), value),
            observer.waitFor(() => observer.confirmed).toStrictEqual(states)
          ]);
        }));
      }
    }, 120000);

    async function checkWrite(db, allowed) {
      for (const prior of [undefined, off]) {
        await seed({ 'platformConfig/fees': prior });
        await readExact(fees(db), prior);
        const operation = prior ? updateDoc(fees(db), on) : setDoc(fees(db), on);
        if (allowed) await operation;
        else await denied(operation);
        await readExact(fees(visitor), allowed ? on : prior);
      }
    }

    it('refuses non-admin creates and updates regardless of team role or email policy', async () => {
      const selected = (uid) => ({ mode: 'selected', memberIds: [uid] });
      await seed({
        'teams/team': {
          ownerId: 'owner', adminEmails: [claims(true, 'team-admin').email], isPublic: true,
          teamPermissions: { scorekeeping: selected('keeper'), streaming: selected('volunteer') }
        },
        'teams/team/games/game': { type: 'game' },
        'teams/team/players/player': {},
        'teams/other': { ownerId: 'other-owner' },
        'users/parent': { parentPlayerKeys: ['team::player'] },
        'users/second-parent': { parentPlayerKeys: ['team::player'] },
        'users/player': { playerKeys: ['team::player'] },
        'users/coach': { roles: ['coach'], coachOf: ['team'] },
        'users/assistant': { roles: ['coach'], coachOf: ['team'] },
        'users/other-coach': { roles: ['coach'], coachOf: ['other'] },
        'users/entitled/entitlements/team': { status: 'active', teamId: 'team' }
      });
      const actors = [
        ['newcomer', {}], ['unrelated', { ...claims(false), email_verification_exempt: true }],
        ['parent', claims(true)], ['second-parent', claims(false)], ['player', {}],
        ['owner', claims(false)], ['team-admin', claims(true, 'team-admin')],
        ['coach', claims(true)], ['assistant', claims(false)], ['other-coach', claims(true)],
        ['keeper', {}], ['volunteer', {}], ['entitled', claims(false)]
      ];
      for (const mode of [undefined, 'observe', 'disabled', 'enforce']) {
        await seed({ [policy]: mode && { mode, exemptUserIds: ['entitled'] } });
        await checkWrite(visitor, false);
        for (const [uid, token] of actors) await checkWrite(client(uid, token), false);
      }
    }, 120000);

    it('applies all sensitive-write policy modes and exemptions to global admins', async () => {
      await seed({ 'users/exempt-global': { isAdmin: true } });
      for (const mode of [undefined, 'observe', 'disabled', 'enforce']) {
        await seed({ [policy]: mode && { mode, exemptUserIds: ['exempt-global'] } });
        for (const [uid, token, allowed] of [
          ['global', claims(true), true],
          ['global', claims(false), mode !== 'enforce'],
          ['global', {}, true],
          ['global', { ...claims(false), email_verification_exempt: true }, true],
          ['exempt-global', claims(false), true]
        ]) await checkWrite(client(uid, token), allowed);
      }
    }, 120000);

    it('rejects pending offline updates after enforcement changes and allows an exempt retry', async () => {
      const writer = client('global', claims(false));
      await seed({ [policy]: { mode: 'observe' } });
      await setDoc(fees(writer), off);
      const local = observe(writer);
      const remote = observe(visitor);
      await local.waitFor(() => local.confirmed).toStrictEqual([off]);
      await remote.waitFor(() => remote.confirmed).toStrictEqual([off]);

      await disableNetwork(writer);
      const refusal = denied(updateDoc(fees(writer), on));
      await local.waitFor(() => local.pending).toContainEqual(on);
      await seed({ [policy]: { mode: 'enforce' } });
      await enableNetwork(writer);
      await refusal;
      await local.waitFor(() => local.confirmed).toStrictEqual([off, off]);
      await readExact(fees(visitor), off);
      expect(remote.confirmed).toStrictEqual([off]);

      await seed({ [policy]: { mode: 'enforce', exemptUserIds: ['global'] } });
      await updateDoc(fees(writer), on);
      await remote.waitFor(() => remote.confirmed).toStrictEqual([off, on]);
      await readExact(fees(visitor), on);
    }, 120000);

    it('validates the full result on creates, replacements, updates and merges', async () => {
      const ref = fees(admin);
      const invalid = [
        {}, { openToAll: true }, { enabled: null }, { enabled: 'true' },
        { enabled: 1 }, { enabled: { value: true } }, { enabled: true, extra: true },
        { enabled: true, updatedAt: Timestamp.now() }
      ];
      for (const payload of invalid) {
        for (const prior of [undefined, off]) {
          await seed({ 'platformConfig/fees': prior });
          await denied(setDoc(ref, payload));
          await readExact(fees(visitor), prior);
        }
      }
      for (const write of [
        () => updateDoc(ref, { enabled: deleteField() }),
        () => setDoc(ref, { extra: true }, { merge: true })
      ]) {
        await denied(write());
        await readExact(fees(visitor), off);
      }
      const stray = { ...off, extra: true };
      await seed({ 'platformConfig/fees': stray });
      await denied(setDoc(ref, on, { merge: true }));
      await readExact(fees(visitor), stray);
      await setDoc(ref, on);
      await readExact(fees(visitor), on);
      await setDoc(ref, off, { merge: true });
      await readExact(fees(visitor), off);
    }, 120000);

    it('keeps queries, deletes and neighboring paths closed without changing premium', async () => {
      const paths = ['platformConfig/other', 'platformConfig/fees/children/one'];
      const premium = (db) => doc(db, 'platformConfig/premium');
      await setDoc(fees(admin), on);
      await seed(Object.fromEntries(paths.map((path) => [path, off])));
      for (const db of [visitor, admin]) {
        const configs = collection(db, 'platformConfig');
        await denied(getDocs(configs));
        await denied(getDocs(query(configs, where(documentId(), '==', 'fees'))));
        await denied(getDocs(query(configs, where(documentId(), '==', 'premium'))));
        for (const path of paths) {
          await denied(getDocFromServer(doc(db, path)));
          await denied(setDoc(doc(db, path), on));
        }
        await denied(deleteDoc(fees(db)));
        await readExact(fees(db), on);
      }
      await env.withSecurityRulesDisabled(async (ctx) => {
        for (const path of paths) await readExact(doc(ctx.firestore(), path), off);
      });
      await readExact(premium(visitor), undefined);
      await setDoc(premium(admin), { openToAll: false });
      const updated = { openToAll: true, updatedAt: Timestamp.fromMillis(1000) };
      await updateDoc(premium(admin), updated);
      await denied(updateDoc(premium(client('owner')), { openToAll: false }));
      await seed({ [policy]: { mode: 'enforce' } });
      await denied(updateDoc(premium(client('global', claims(false))), { openToAll: false }));
      await denied(deleteDoc(premium(admin)));
      await denied(setDoc(premium(admin), off));
      await denied(setDoc(fees(admin), updated));
      await readExact(premium(visitor), updated);
      await updateDoc(fees(admin), off);
      await readExact(premium(visitor), updated);
    }, 120000);
  });
});
