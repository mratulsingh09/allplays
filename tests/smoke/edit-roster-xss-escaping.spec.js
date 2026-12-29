import { test, expect } from '@playwright/test';

// Workflow/E2E security test: drive the edit-roster bulk-AI import flow with a
// malicious player name and confirm the rendered proposed-changes input escapes
// it (no injected node, no fired handler). Uses the REAL escapeHtml so this
// genuinely exercises the fix at edit-roster.html:2410.

const MALICIOUS_NAME = '"><img src=x onerror="window.__xssFired=true">';
const MALICIOUS_NUMBER = '"><img src=y onerror="window.__xssFired=true">';

// Real escapeHtml from js/utils.js — inlined so the stub does NOT neuter the fix.
const UTILS_STUB = `
export function renderHeader() {}
export function renderFooter() {}
export function getUrlParams() {
    return { teamId: 'team-1' };
}
export function escapeHtml(unsafe) {
    if (unsafe === null || unsafe === undefined) return '';
    return String(unsafe)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}
`;

const DB_STUB = `
export async function getTeam(teamId) {
    return { id: teamId, name: 'Test Team', ownerId: 'user-1', adminEmails: [] };
}
export async function getPlayers() { return []; }
export async function getPlayersWithPrivateRosterContacts() { return window.inviteFixture?.readPlayers() || []; }
export async function getPlayerPrivateProfile() { return {}; }
export async function addPlayer() {}
export async function applyRosterCsvImportOperations(_teamId, operations) {
    return operations.map((operation, index) => ({ ...operation, playerId: operation.playerId || 'player-' + (index + 1) }));
}
export async function deactivatePlayer() {}
export async function reactivatePlayer() {}
export async function getGames() { return []; }
export async function uploadPlayerPhoto() { return { url: 'https://example.test/photo.png', path: 'profile-photos/teams/team-1/players/player-1/photo.png' }; }
export async function deleteLegacyImageUpload() {}
export async function updatePlayer() {}
export async function setPlayerPrivateRosterProfileFields() {}
export async function inviteParent(...args) { return window.inviteFixture.create(...args); }
export async function removeParentFromPlayer(...args) { return window.inviteFixture.removeParent(...args); }
export async function getUsersByParentPlayerKey() { return []; }
export async function getUsersByParentTeamId() { return []; }
export async function getAllUsers() { return []; }
export async function getUnreadChatCount() { return 0; }
export async function getRosterFieldDefinitions() { return []; }
export async function saveRosterFieldDefinition() {}
export async function disableRosterFieldDefinition() {}
export async function reorderRosterFieldDefinitions() {}
export async function listTeamParentMembershipRequests() { return []; }
export async function approveParentMembershipRequest() {}
export async function denyParentMembershipRequest() {}
export async function listTeamRegistrationForms() { return []; }
export async function listTeamRegistrationReviews() { return []; }
export async function approveTeamRegistration() {}
export async function rejectTeamRegistration() {}
export async function extendTeamRegistrationOffer() {}
export async function acceptTeamRegistrationOffer() {}
export async function releaseTeamRegistrationWaitlist() {}
export async function listTeamTrackingItems() { return []; }
export async function createTeamTrackingItem() { return 'tracking-item-1'; }
export async function listTeamTrackingStatuses() { return []; }
export async function setTeamTrackingStatus() {}
`;

const AUTH_STUB = `
export function checkAuth(callback) {
    callback({ uid: 'user-1', email: 'coach@example.com', isAdmin: false });
}
`;

const INVITE_EMAIL_STUB = `export async function queueInviteEmail(...args) { return window.inviteFixture?.deliver(...args) || { queued: true }; }`;

const TEAM_ACCESS_STUB = `
export function hasFullTeamAccess() { return true; }
export function normalizeTeamPermissions() {
    return { scorekeeping: { mode: 'all', memberIds: [] }, streaming: { mode: 'all', memberIds: [] } };
}
`;

const TEAM_ADMIN_BANNER_STUB = `export function renderTeamAdminBanner() {}`;

const FIREBASE_APP_STUB = `
export function getApp() { return {}; }
export function _getProvider() { return { isInitialized: () => false, getImmediate: () => ({}), get: () => Promise.resolve({}), initialize: () => ({}) }; }
export function _registerComponent() {}
export function _removeServiceInstance() {}
export function registerVersion() {}
export function _isFirebaseServerApp() { return false; }
export const SDK_VERSION = 'test';
`;

const FIREBASE_STUB = `
export const auth = { get currentUser() { return window.inviteFixture ? window.inviteFixture.user : { uid: 'user-1' }; } };
export const functions = {};
export function httpsCallable(_functions, name) {
    return (payload) => window.inviteFixture.queue(name, payload);
}
export const db = {};
export const storage = {};
export function onAuthStateChanged(_auth, callback) {
    if (window.inviteFixture) window.inviteFixture.notifyAuth = () => callback(auth.currentUser);
    callback(auth.currentUser);
    return () => {};
}
export function collection() { return {}; }
export function doc() { return {}; }
export function getDoc() { return Promise.resolve({ exists: () => false, data: () => ({}) }); }
export function getDocs() { return Promise.resolve({ docs: [], empty: true, forEach() {} }); }
export function setDoc() { return Promise.resolve(); }
export function updateDoc() { return Promise.resolve(); }
export function addDoc() { return Promise.resolve({ id: 'doc-1' }); }
export function deleteDoc() { return Promise.resolve(); }
export function query() { return {}; }
export function where() { return {}; }
export function orderBy() { return {}; }
export function limit() { return {}; }
export function onSnapshot(_ref, next) { if (typeof next === 'function') next({ docs: [], empty: true, forEach() {} }); return () => {}; }
export function serverTimestamp() { return new Date(); }
export function writeBatch() { return { set() {}, update() {}, delete() {}, commit: () => Promise.resolve() }; }
`;

const FIREBASE_AI_STUB = `
export class GoogleAIBackend {}
export const Schema = {
    object(value) { return value; },
    array(value) { return value; },
    string() { return { type: 'string' }; }
};
export function getAI() { return {}; }
export function getGenerativeModel() {
    return {
        async generateContent() {
            return {
                response: {
                    text() {
                        return JSON.stringify({
                            operations: [
                                { action: 'add', player: { name: ${JSON.stringify(MALICIOUS_NAME)}, number: ${JSON.stringify(MALICIOUS_NUMBER)} } }
                            ]
                        });
                    }
                }
            };
        }
    };
}
`;

async function mockEditRosterDependencies(page) {
    await page.route(/\/js\/telemetry\.js(?:\?v=\d+)?$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: '' }));
    await page.route(/\/js\/firebase\.js(?:\?v=\d+)?$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: FIREBASE_STUB }));
    await page.route(/\/js\/db\.js(?:\?v=\d+)?$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: DB_STUB }));
    await page.route(/\/js\/utils\.js(?:\?v=\d+)?$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: UTILS_STUB }));
    await page.route(/\/js\/auth\.js(?:\?v=\d+)?$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: AUTH_STUB }));
    await page.route(/\/js\/invite-email\.js(?:\?v=\d+)?$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: INVITE_EMAIL_STUB }));
    await page.route(/\/js\/team-access\.js(?:\?v=\d+)?$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: TEAM_ACCESS_STUB }));
    await page.route(/\/js\/team-admin-banner\.js(?:\?v=\d+)?$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: TEAM_ADMIN_BANNER_STUB }));
    await page.route(/\/js\/vendor\/firebase-app\.js(?:\?v=\d+)?$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: FIREBASE_APP_STUB }));
    await page.route(/\/js\/firebase-ai\.js(?:\?v=\d+)?$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: FIREBASE_AI_STUB }));
}

test('malicious AI-imported player name is escaped in proposed changes (no XSS)', async ({ page, baseURL }) => {
    page.on('dialog', (dialog) => dialog.accept());

    await mockEditRosterDependencies(page);
    await page.goto(`${baseURL}/edit-roster.html?teamId=team-1`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#team-name-display')).toHaveText('Test Team');

    await page.click('#tab-bulk-ai');
    await expect(page.locator('#content-bulk-ai')).toBeVisible();

    await page.fill('#bulk-text-input', '#12 malicious');
    await page.click('#process-ai-btn');
    await expect(page.locator('#proposed-changes-section')).toBeVisible();

    const nameInput = page.locator('#proposed-changes-list .bulk-ai-field-input[data-field-key="name"]');
    const numberInput = page.locator('#proposed-changes-list .bulk-ai-field-input[data-field-key="number"]');
    // The full payloads are preserved as inert input values (proves both the name
    // and the jersey number were escaped into the attribute, not parsed as markup).
    await expect(nameInput).toHaveValue(MALICIOUS_NAME);
    await expect(numberInput).toHaveValue(MALICIOUS_NUMBER);

    // No injected element and no fired handler from either field.
    expect(await page.locator('#proposed-changes-list img').count()).toBe(0);
    expect(await page.evaluate(() => window.__xssFired)).toBeFalsy();
});

async function openInviteFixture(page, { width = 1280, verified = false, prefilled = false } = {}) {
    const origin = new URL(test.info().project.use.baseURL).origin;
    await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.setViewportSize({ width, height: 800 });
    await mockEditRosterDependencies(page);
    await page.addInitScript(({ verified }) => {
        const f = window.inviteFixture = {
            players: [
                { id: 'p1', name: 'Player One', number: '1', parents: [{ source: 'roster-csv', email: 'recipient@example.test', relation: 'Guardian' }] },
                { id: 'p2', name: 'Player Two' }
            ],
            readPlayers: () => f.players,
            calls: [],
            create: (...args) => { f.calls.push(['create', ...args]); return { code: 'FIXTURE' }; },
            queue: (...args) => { f.calls.push(['queue', ...args]); return { data: { queued: true } }; },
            deliver: (...args) => { f.calls.push(['deliver', ...args]); return { queued: true }; }
        };
        f.user = {
            uid: 'user-1', email: 'manager@example.test', emailVerified: verified,
            reload: async () => { f.calls.push(['reload']); },
            getIdToken: async (force) => { f.calls.push(['token', force]); }
        };
    }, { verified });
    await page.goto('/edit-roster.html?teamId=team-1', { waitUntil: 'domcontentloaded' });
    await page.locator(prefilled ? '.invite-imported-contact-btn[data-player-id=p1]' : '.invite-btn[data-id=p1]').click();
}

for (const width of [390, 1280]) {
    test(`parent invite verifies and retries explicitly at ${width}px`, async ({ page }) => {
        await openInviteFixture(page, { width });
        const send = page.getByRole('button', { name: 'Send Invite', exact: true });
        const status = page.locator('#invite-verification-status');
        await expect(page.getByText('Verify your account email before creating any parent invite.', { exact: false })).toBeVisible();
        await expect(send).toBeDisabled();
        await send.dispatchEvent('click');
        expect(await page.evaluate(() => window.inviteFixture.calls)).toEqual([]);
        const verify = page.getByRole('link', { name: /Go to email verification/ });
        await expect(verify).toHaveAttribute('href', 'verify-pending.html');
        await expect(verify).toHaveAttribute('target', '_blank');
        await page.context().route('**/verify-pending.html', (route) => route.fulfill({ body: '<h1>Verification fixture</h1>', contentType: 'text/html' }));
        const [popup] = await Promise.all([page.waitForEvent('popup'), verify.click()]);
        await expect(popup.getByRole('heading', { name: 'Verification fixture' })).toBeVisible();
        await popup.close();
        await page.locator('#invite-relation').selectOption('Guardian');
        await page.getByRole('button', { name: 'Resend verification email' }).click();
        await expect(status).toHaveText('Verification email queued. Check your inbox.');
        await page.evaluate(() => { window.inviteFixture.user.emailVerified = true; });
        await page.getByRole('button', { name: 'Refresh status' }).click();
        await expect(status).toHaveText('Email verified. Select Send Invite to continue.');
        await expect(page.locator('#invite-relation')).toHaveValue('Guardian');
        expect(await page.evaluate(() => window.inviteFixture.calls)).toEqual([
            ['reload'], ['queue', 'queueEmailVerification', {}], ['reload'], ['token', true]
        ]);
        await page.locator('#invite-email').fill('   ');
        await send.click();
        await expect(page.locator('#generated-code')).toHaveText('FIXTURE');
        await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
        await page.locator('#copy-code-btn').click();
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('FIXTURE');
        await page.locator('#invite-another-manual-btn').click();
        await expect(page.locator('#invite-email')).toHaveValue('');
        await expect(send).toBeEnabled();
        expect(await page.evaluate(() => window.inviteFixture.calls.at(-1))).toEqual([
            'create', 'team-1', 'p1', '1', '', 'Guardian'
        ]);
    });
}

test('prefilled invite recovers from stale claims and stays blocked after a failed token refresh', async ({ page }) => {
    await openInviteFixture(page, { verified: true, prefilled: true });
    const send = page.locator('#generate-invite-btn');
    const status = page.getByRole('status').and(page.locator('#invite-verification-status'));
    const refresh = page.getByRole('button', { name: 'Refresh status' });
    await expect(page.locator('#invite-email')).toHaveValue('recipient@example.test');
    await page.evaluate(() => {
        const f = window.inviteFixture;
        f.create = () => { throw Object.assign(new Error('Verify your email to continue.'), { code: 'functions/failed-precondition' }); };
        f.queue = () => ({ data: { alreadyVerified: true } });
        f.user.getIdToken = async () => { throw new Error('offline'); };
    });
    await send.click();
    await expect(page.locator('#invite-verification-heading')).toBeFocused();
    await page.getByRole('button', { name: 'Resend verification email' }).click();
    await expect(status).toHaveText('Already verified. Select Refresh status to continue.');
    await expect(send).toBeDisabled();
    await refresh.click();
    await expect(status).toHaveText('Could not refresh. Try again.');
    await expect(send).toBeDisabled();
    await expect(page.locator('#invite-email')).toHaveValue('recipient@example.test');
    await page.evaluate(() => {
        const f = window.inviteFixture;
        f.user.getIdToken = async () => {};
        f.create = (...args) => { f.calls.push(['create', ...args]); return { code: 'REUSED', reused: true }; };
        f.deliver = (...args) => { f.calls.push(['deliver', ...args]); return { deduplicated: true }; };
    });
    await refresh.click();
    await expect(send).toBeEnabled();
    await send.click();
    await expect(page.locator('#fallback-code')).toHaveText('REUSED');
    expect((await page.evaluate(() => window.inviteFixture.calls)).slice(-3)).toEqual([
        ['create', 'team-1', 'p1', '1', 'recipient@example.test', 'Guardian'],
        ['deliver', 'REUSED'], ['deliver', 'REUSED', { forceNewDelivery: true }]
    ]);
    await page.locator('#invite-another-btn').click();
    await expect(page.locator('#invite-email')).toHaveValue('');
    await expect(send).toBeEnabled();
});

test('resend serializes and does not dispatch after closing and reopening the same player', async ({ page }) => {
    await openInviteFixture(page);
    const resend = page.getByRole('button', { name: 'Resend verification email' });
    const status = page.locator('#invite-verification-status');
    await page.evaluate(() => {
        const f = window.inviteFixture;
        f.user.reload = () => new Promise((resolve) => { f.release = resolve; f.calls.push(['reload']); });
    });
    await resend.click();
    await resend.dispatchEvent('click');
    await expect(resend).toBeDisabled();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.locator('.invite-btn[data-id=p1]').click();
    await page.evaluate(() => window.inviteFixture.release());
    expect(await page.evaluate(() => window.inviteFixture.calls)).toEqual([['reload']]);
    await expect(status).toBeEmpty();
    await expect(resend).toBeEnabled();
});

test('late verification refusal blocks the next submit without changing the reopened draft', async ({ page }) => {
    await openInviteFixture(page, { verified: true });
    const send = page.locator('#generate-invite-btn');
    await page.evaluate(() => {
        const f = window.inviteFixture;
        f.create = () => new Promise((_, reject) => {
            f.reject = () => reject(Object.assign(new Error('Verify your email.'), { code: 'failed-precondition' }));
            f.calls.push(['create']);
        });
    });
    await send.click();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.locator('.invite-btn[data-id=p2]').click();
    await page.locator('#invite-relation').selectOption('Father');
    await page.evaluate(() => window.inviteFixture.reject());
    await expect(page.locator('#invite-verification-status')).toBeEmpty();
    await expect(page.locator('#invite-player-name')).toHaveText('Player Two');
    await send.click();
    await expect(send).toBeDisabled();
    expect(await page.evaluate(() => window.inviteFixture.calls)).toEqual([['create']]);
    await expect(page.locator('#invite-relation')).toHaveValue('Father');
});

test('changing accounts before deduplication resolves prevents forced delivery', async ({ page }) => {
    await openInviteFixture(page, { verified: true, prefilled: true });
    await page.evaluate(() => {
        const f = window.inviteFixture;
        f.create = () => ({ code: 'OLD', reused: true });
        f.deliver = (...args) => new Promise((resolve) => { f.release = resolve; f.calls.push(['deliver', ...args]); });
    });
    await page.locator('#generate-invite-btn').click();
    await expect.poll(() => page.evaluate(() => window.inviteFixture.calls)).toEqual([['deliver', 'OLD']]);
    await page.evaluate(() => {
        const f = window.inviteFixture;
        f.user = { ...f.user, uid: 'user-2' };
        f.notifyAuth();
        f.release({ deduplicated: true });
    });
    await expect(page.locator('#invite-verification-status')).toHaveText('Account changed. Reload the roster.');
    await expect(page.locator('#invite-email-sent-state')).toBeHidden();
    expect(await page.evaluate(() => window.inviteFixture.calls)).toEqual([['deliver', 'OLD']]);
});

test('resend rejects nonboolean acknowledgements and missing email blocks the draft', async ({ page }) => {
    await openInviteFixture(page);
    const status = page.locator('#invite-verification-status');
    const resend = page.getByRole('button', { name: 'Resend verification email' });
    await page.evaluate(() => {
        window.inviteFixture.queue = () => ({ data: { queued: 'true', alreadyVerified: 1 } });
    });
    await resend.click();
    await expect(status).toHaveText('Could not resend. Try again later.');
    await page.getByRole('button', { name: 'Refresh status' }).click();
    await expect(status).toHaveText('Still waiting for verification.');
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.evaluate(() => { window.inviteFixture.user.email = ''; });
    await page.locator('.invite-btn[data-id=p1]').click();
    await expect(status).toHaveText('Sign in with an account that has an email address.');
    await expect(resend).toBeDisabled();
    await expect(page.locator('#generate-invite-btn')).toBeDisabled();
});

test('late manual result never paints another player’s draft', async ({ page }) => {
    await openInviteFixture(page, { verified: true });
    await page.evaluate(() => {
        const f = window.inviteFixture;
        f.create = (_team, player) => player === 'p1'
            ? new Promise((resolve) => { f.release = resolve; })
            : { code: 'PLAYER-TWO' };
    });
    await page.locator('#generate-invite-btn').click();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.locator('.invite-btn[data-id=p2]').click();
    await page.evaluate(() => window.inviteFixture.release({ code: 'OLD' }));
    await expect(page.locator('#invite-form-state')).toBeVisible();
    await expect(page.locator('#generated-code')).not.toHaveText('OLD');
    await page.locator('#generate-invite-btn').click();
    await expect(page.locator('#generated-code')).toHaveText('PLAYER-TWO');
});

for (const changed of [false, true]) {
    test(`auto-linked result is independent of a pending roster read (account changed: ${changed})`, async ({ page }) => {
        await openInviteFixture(page, { verified: true, prefilled: true });
        await page.evaluate(() => {
            const f = window.inviteFixture;
            f.create = () => ({ code: 'LINKED', existingUser: true, autoLinked: true });
            f.readPlayers = () => new Promise((resolve) => { f.release = resolve; });
        });
        await page.locator('#generate-invite-btn').click();
        await expect(page.locator('#invite-existing-user-state')).toBeVisible();
        await expect(page.locator('#existing-user-code-section')).toBeHidden();
        await page.evaluate((changed) => {
            const f = window.inviteFixture;
            if (changed) {
                f.user = { ...f.user, uid: 'user-2' };
                f.notifyAuth();
            }
            f.release([{ id: 'p1', name: 'Updated Player' }]);
        }, changed);
        if (changed) {
            await expect(page.locator('#invite-existing-user-state')).toBeHidden();
            await expect(page.locator('#roster-list')).not.toContainText('Updated Player');
        } else {
            await expect(page.locator('#roster-list')).toContainText('Updated Player');
            await expect(page.locator('#invite-existing-user-state')).toBeVisible();
        }
    });
}

test('parent removal retains the chip on unconfirmed or failed writes and refreshes only after success', async ({ page, baseURL }) => {
    await mockEditRosterDependencies(page);
    const errors = [];
    page.on('dialog', async (dialog) => {
        if (dialog.type() === 'alert') errors.push(dialog.message());
        await dialog.accept();
    });
    await page.addInitScript(() => {
        let removed = false;
        const fixture = {
            user: { uid: 'user-1', email: 'coach@example.com', emailVerified: true },
            calls: [],
            reads: 0,
            readPlayers() {
                this.reads++;
                return [
                    {
                        id: 'player-1',
                        name: 'Selected player',
                        guardians: [{ userId: 'guardian-1', name: 'Independent guardian' }],
                        privateProfileParents: removed ? [] : [{ userId: 'parent-1', name: 'Linked parent' }]
                    },
                    {
                        id: 'player-2',
                        name: 'Sibling',
                        privateProfileParents: [{ userId: 'parent-1', name: 'Linked parent' }]
                    }
                ];
            },
            async removeParent(...args) {
                this.calls.push(args);
                if (this.calls.length === 1) return {};
                if (this.calls.length === 2) throw new Error('Temporary failure');
                removed = true;
                return { ok: true };
            }
        };
        window.inviteFixture = fixture;
    });
    await page.goto(`${baseURL}/edit-roster.html?teamId=team-1`, { waitUntil: 'domcontentloaded' });
    const selected = page.locator('#roster-list tr').filter({ hasText: 'Selected player' });
    const sibling = page.locator('#roster-list tr').filter({ hasText: 'Sibling' });
    const remove = selected.locator('.remove-parent-btn');
    await expect(remove).toHaveCount(1);
    await expect(selected.getByText('Independent guardian')).toBeVisible();
    for (let i = 1; i <= 2; i++) {
        await remove.click();
        await expect.poll(() => errors.length).toBe(i);
        await expect(remove).toBeEnabled();
        await expect(selected.getByText('Linked parent')).toBeVisible();
        expect(await page.evaluate(() => window.inviteFixture.reads)).toBe(1);
    }
    await remove.click();
    await expect(selected.getByText('Linked parent')).toHaveCount(0);
    await expect(remove).toHaveCount(0);
    await expect(selected.getByText('Independent guardian')).toBeVisible();
    await expect(sibling.locator('.remove-parent-btn')).toBeVisible();
    expect(await page.evaluate(() => window.inviteFixture.calls)).toEqual(
        Array.from({ length: 3 }, () => ['team-1', 'player-1', 'parent-1'])
    );
});
