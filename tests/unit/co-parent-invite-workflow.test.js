import { releaseVersion } from '../helpers/browser-release.js';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('co-parent invite workflow regression', () => {
    it('surfaces a shareable co-parent invite link on the parent dashboard', () => {
        const dashboardSource = readFileSync(resolve(process.cwd(), 'parent-dashboard.html'), 'utf8');

        expect(dashboardSource).toContain("import { functions, httpsCallable } from './js/firebase.js?v=4433199';");
        expect(dashboardSource).toContain("const createCoParentInvite = httpsCallable(functions, 'createCoParentInvite');");
        expect(dashboardSource).toContain('const response = await createCoParentInvite({');
        expect(dashboardSource).toContain('const invite = response?.data || {};');
        expect(dashboardSource).not.toContain('inviteCoParentToAthlete(currentUserId');
        expect(dashboardSource).toContain("buildAppJoinUrl(inviteCode, 'coparent'");
        expect(dashboardSource).toContain("import { buildAppJoinUrl } from './js/join-code.js?v=3'");
        expect(dashboardSource).toContain('Co-parent invite created and queued');
        expect(dashboardSource).not.toContain("if (statusEl) {\n                    statusEl.textContent = 'Invitation sent successfully!';");
    });

    it('wires co-parent invite redemption through the accept-invite page', () => {
        const acceptInviteSource = readFileSync(resolve(process.cwd(), 'accept-invite.html'), 'utf8');

        expect(acceptInviteSource).toContain('redeemCoParentInvite');
        expect(acceptInviteSource).toContain(`./js/db.js?v=${releaseVersion('js/db.js')}`);
        expect(acceptInviteSource).toContain("./js/accept-invite-flow.js?v=443316");
    });

    it('routes co-parent membership grants through a callable instead of browser membership writes', () => {
        const dbSource = readFileSync(resolve(process.cwd(), 'js/db.js'), 'utf8');
        const handlerIndex = dbSource.indexOf('export async function redeemCoParentInvite');
        expect(handlerIndex).toBeGreaterThanOrEqual(0);

        const handlerSource = dbSource.slice(handlerIndex, handlerIndex + 1400);
        expect(handlerSource).toContain("httpsCallable(functions, 'redeemCoParentInvite')");
        expect(handlerSource).toContain('await syncPublicUserProfile(userId);');
        expect(handlerSource).not.toContain('parentOf: arrayUnion');
        expect(handlerSource).not.toContain('parentTeamIds: arrayUnion');
        expect(handlerSource).not.toContain('parentPlayerKeys: arrayUnion');
    });

    it('privileged callable links the co-parent, trusted projection, private profile, and invite atomically', () => {
        const functionsSource = readFileSync(resolve(process.cwd(), 'functions/index.js'), 'utf8');
        const handlerIndex = functionsSource.indexOf('exports.redeemCoParentInvite');
        expect(handlerIndex).toBeGreaterThanOrEqual(0);

        const handlerSource = functionsSource.slice(handlerIndex, handlerIndex + 5200);
        expect(handlerSource).toContain('firestore.runTransaction(async (transaction) =>');
        expect(handlerSource).toContain("codeData.type !== 'coparent_invite'");
        expect(handlerSource).toContain('userId !== context.auth.uid');
        expect(handlerSource).toContain('parentOf: appendUniqueParentLink');
        expect(handlerSource).toContain('parentTeamIds: appendUniqueValue');
        expect(handlerSource).toContain('parentPlayerKeys: appendUniqueValue');
        expect(handlerSource).toContain('admin.firestore.FieldValue.arrayUnion');
        expect(handlerSource).toContain('const publicProfileRef = firestore.doc(`publicUserProfiles/${userId}`);');
        expect(handlerSource).toContain('const nextUserData = {');
        expect(handlerSource).toContain('transaction.set(publicProfileRef, buildTrustedPublicUserProfileProjectionPayload(nextUserData, {');
        expect(handlerSource).toContain('trustedEmail: signedInEmail || null');
        expect(handlerSource).toContain("status: 'accepted'");
    });
});

const dashboard = readFileSync(resolve(process.cwd(), 'parent-dashboard.html'), 'utf8');

function dashboardDialog() {
    const elements = new Map();
    const pending = [];
    const document = {
        body: { style: {} },
        getElementById(id) {
            if (!elements.has(id)) elements.set(id, {
                value: '', textContent: '', disabled: false,
                get innerHTML() { return this.textContent; },
                set innerHTML(html) { this.textContent = html; },
                classList: { add() {}, remove() {} }
            });
            return elements.get(id);
        }
    };
    const source = dashboard.slice(dashboard.indexOf('let currentAthleteForInvite'),
        dashboard.indexOf("document.getElementById('send-co-parent-invite-btn')?.addEventListener"));
    const { open, close, send } = new Function(
        'document', 'currentUserId', 'httpsCallable', 'functions', 'buildAppJoinUrl',
        'window', 'escapeHtml', 'captureDashboardAccount',
        `${source}\nreturn { open: openInviteCoParentModal, close: closeInviteCoParentModal, send: sendCoParentInvite };`
    )(document, 'parent', () => (input) => new Promise((resolve, reject) => {
        pending.push({ input, resolve, reject });
    }), {}, (code, type) => code ? `https://example.test/join?code=${code}&type=${type}` : '',
    { location: { origin: 'https://example.test' } }, (value) => value.replaceAll('&', '&amp;'), () => () => true);
    return {
        open, close, send, pending,
        title: document.getElementById('invite-co-parent-modal-title'),
        input: document.getElementById('co-parent-email-input'),
        status: document.getElementById('co-parent-invite-status'),
        button: document.getElementById('send-co-parent-invite-btn')
    };
}

describe('dashboard invite dialog', () => {
    it('announces status in a persistent polite region', () => {
        expect(dashboard.match(/<div id="co-parent-invite-status"[^>]*>/)?.[0])
            .toMatch(/aria-live="polite"/);
        expect(dashboard.match(/<div id="co-parent-invite-status"[^>]*>/)?.[0])
            .not.toContain('hidden');
    });

    it.each(['OLDCODE1', ''])('reports reuse without promising an email (code: %s)', async (code) => {
        const dialog = dashboardDialog();
        dialog.open('team-a', 'player-a', 'Athlete A');
        dialog.input.value = 'family@example.test';
        const sent = dialog.send();
        dialog.pending[0].resolve({ data: { reused: true, code } });
        await sent;
        expect(dialog.status.textContent).toContain('Existing invite reused. No new email was sent.');
        expect(dialog.status.textContent).not.toContain('created');
        if (code) {
            expect(dialog.status.innerHTML).toContain('code=OLDCODE1&amp;type=coparent');
            expect(dialog.status.innerHTML).toContain('Join code:');
        }
    });

    it('validates input and restores retry without clearing the address on throttle', async () => {
        const dialog = dashboardDialog();
        dialog.open('team-a', 'player-a', 'Athlete A');
        await dialog.send();
        dialog.input.value = 'invalid';
        await dialog.send();
        expect(dialog.pending).toHaveLength(0);
        dialog.input.value = 'family@example.test';
        const sent = dialog.send();
        dialog.pending[0].reject({ code: 'functions/resource-exhausted', message: 'Quota exhausted' });
        await sent;
        expect(dialog.status.textContent).toBe('Too many co-parent invites. Please wait and try again.');
        expect(dialog.input.value).toBe('family@example.test');
        expect(dialog.button.disabled).toBe(false);
    });

    it.each([
        ['success', false, false], ['failure', false, false],
        ['success', true, false], ['failure', true, false], ['success', false, true]
    ])('ignores stale %s (current finished: %s, same player: %s)', async (outcome, finished, samePlayer) => {
        const dialog = dashboardDialog();
        dialog.open('team-a', 'player-a', 'Athlete A');
        dialog.input.value = 'old@example.test';
        const oldSend = dialog.send();
        expect(dialog.button.disabled).toBe(true);
        void dialog.send();
        expect(dialog.pending).toHaveLength(1);
        dialog.close();

        const target = samePlayer ? ['team-a', 'player-a', 'Athlete A'] : ['team-b', 'player-b', 'Athlete B'];
        dialog.open(...target);
        expect(dialog.button.disabled).toBe(false);
        dialog.input.value = 'current@example.test';
        const currentSend = dialog.send();
        expect(dialog.pending[1].input).toEqual({
            teamId: target[0], playerId: target[1], email: 'current@example.test'
        });
        const finishCurrent = async () => {
            dialog.pending[1].resolve({ data: { created: true, code: 'NEWCODE1' } });
            await currentSend;
            expect(dialog.status.innerHTML).toContain('Co-parent invite created and queued');
            expect(dialog.status.innerHTML).toContain('NEWCODE1');
        };
        if (finished) await finishCurrent();
        const currentStatus = dialog.status.innerHTML;
        if (outcome === 'success') dialog.pending[0].resolve({ data: { code: 'OLDCODE1' } });
        else dialog.pending[0].reject(new Error('stale offline error'));
        await oldSend;
        expect(dialog.title.textContent).toContain(target[2]);
        expect(dialog.status.innerHTML).toBe(currentStatus);
        expect(dialog.input.value).toBe(finished ? '' : 'current@example.test');
        expect(dialog.button.disabled).toBe(!finished);
        expect(dialog.button.textContent).toBe(finished ? 'Send Invitation' : 'Sending...');
        if (!finished) await finishCurrent();
    });
});
