import { expect } from '@playwright/test';
import { buildAppSmokeUrl } from './app-auth.js';

const timeout = { timeout: 20_000 };
const button = (root, name) => root.getByRole('button', { name, exact: true });
const opposite = (actor) => actor === 'primary' ? 'peer' : 'primary';
const safeId = /^[A-Za-z0-9_-]{1,160}$/;

export function friendMessageRoute(url, team, recipient) {
    const [path, query, extra] = url.hash.slice(1).split('?');
    if (extra !== undefined) return false;
    const targets = new URLSearchParams(query).getAll('compose');
    return path === '/messages/' + encodeURIComponent(team) &&
        targets.length === 1 && targets[0] === 'user:' + recipient;
}

// P26 uses fresh, separately signed-in contexts. A marker identifies a message,
// never the account to which a request or message should be sent.
export function createFriendLifecycle({
    actors, credentials, appBaseUrl, variables, navigate, guard, guardLink, record
}) {
    const { TEAM_ID: team, RUN_MARKER: marker } = variables;
    const ids = {};
    let sentConversationId;
    const messageActions = (root) => root.getByRole('button', { name: /^Open message actions for / });
    const progress = { relationship: 'unchecked', send: 'none', receipt: 'none' };
    const pageFor = (actor) => actors.get(actor).page;

    async function home(actor) {
        const page = pageFor(actor);
        const url = buildAppSmokeUrl(appBaseUrl, '/home?section=friends');
        await navigate(page, async () => {
            if (page.url() !== url) await page.goto(url, { waitUntil: 'domcontentloaded' });
            // A hash change alone may reuse the model from before the other actor's write.
            await page.reload({ waitUntil: 'domcontentloaded' });
        });
        await guard(page);
        const section = page.locator('[data-friends-viewer]');
        await expect(section).toBeVisible(timeout);
        const viewer = await section.getAttribute('data-friends-viewer');
        if (!safeId.test(viewer || '') || (ids[actor] && ids[actor] !== viewer)) {
            throw new Error('P26 fixture identity unavailable or changed');
        }
        ids[actor] = viewer;
        return page.locator('[data-friends-viewer="' + viewer + '"]');
    }

    async function cardFor(actor, section) {
        const other = opposite(actor);
        const selector = '[data-friend-user="' + ids[other] + '"]';
        let scope = section;
        let card = scope.locator(selector);
        if (await card.count() === 0) {
            await guard(pageFor(actor));
            await section.getByLabel('Search friends by name, email, or team', { exact: true }).fill(credentials(other).email);
            await button(section, 'Search').click();
            scope = section.getByRole('region', { name: 'Search results', exact: true });
            card = scope.locator(selector);
            // Wait for asynchronous results before checking uniqueness.
            await expect(card).not.toHaveCount(0, timeout);
        }
        if (await card.count() > 1) throw new Error('ambiguous P26 card');
        await expect(card).toHaveCount(1, timeout);
        await expect(card).toBeVisible(timeout);
        const key = [ids.primary, ids.peer].sort().join('__');
        if (await card.getAttribute('data-friend-key') !== key) throw new Error('P26 unexpected friendship');
        await guard(pageFor(actor));
        return scope.locator(selector + '[data-friend-key="' + key + '"]');
    }

    async function pair() {
        const primary = await home('primary');
        const peer = await home('peer');
        if (ids.primary === ids.peer) throw new Error('P26 requires distinct fixture accounts');
        return [await cardFor('primary', primary), await cardFor('peer', peer)];
    }

    async function cleanPair() {
        const cards = await pair();
        for (const card of cards) {
            if (!(await button(card, 'Add friend').isVisible()) ||
                await card.getAttribute('data-friend-team') !== team) {
                throw new Error('P26 needs a clean fixture pair on the shared team');
            }
        }
        return cards[0];
    }

    async function restore() {
        if (progress.relationship === 'unchecked') throw new Error('no P26 request to restore');
        const [primary, peer] = await pair();
        if (progress.relationship === 'accepted' && await button(primary, 'Remove').isVisible() && await button(peer, 'Remove').isVisible()) {
            await button(primary, 'Remove').click();
            await expect(pageFor('primary').getByText('Friend removed.', { exact: true })).toBeVisible(timeout);
        } else if (await primary.getByText('Request sent', { exact: true }).isVisible() &&
            await button(peer, 'Decline').isVisible()) {
            await button(peer, 'Decline').click();
            await expect(pageFor('peer').getByText('Friend request declined.', { exact: true })).toBeVisible(timeout);
        } else {
            throw new Error('P26 inconsistent friendship state');
        }
        await cleanPair();
        progress.relationship = 'restored';
    }

    function thread(actor, existing) {
        return pageFor(actor).locator('[data-chat-team="' + team + '"][data-chat-viewer="' + ids[actor] +
            '"][data-direct-peer="' + ids[opposite(actor)] + '"]' + (existing ? '[data-chat-thread="existing"]' : ''));
    }

    async function openDirect(actor) {
        const page = pageFor(actor);
        const card = await cardFor(actor, await home(actor));
        const link = card.getByRole('link', { name: 'Message', exact: true });
        await expect(link).toBeVisible(timeout);
        await guardLink(link, page);
        const destination = new URL(await link.getAttribute('href'), page.url());
        if (!friendMessageRoute(destination, team, ids[opposite(actor)])) throw new Error('wrong P26 recipient route');
        await link.click();
        await page.waitForURL((url) => friendMessageRoute(url, team, ids[opposite(actor)]), timeout);
        await guard(page);
        const chat = thread(actor, actor === 'peer');
        await expect(page.locator('[data-direct-peer]')).toBeVisible(timeout);
        if (!(await chat.count())) {
            throw new Error('unexpected P26 direct thread');
        }
        await expect(chat).toBeVisible(timeout);
        return chat;
    }

    async function sentThread(actor) {
        const chat = thread(actor, true);
        if (sentConversationId) {
            await expect(chat).toHaveAttribute('data-chat-conversation', sentConversationId, timeout);
            return chat.and(pageFor(actor).locator('[data-chat-conversation="' + sentConversationId + '"]'));
        }
        if (actor !== 'primary') throw new Error('P26 sender thread was not verified');
        await expect(chat).toHaveAttribute('data-chat-conversation', /^[A-Za-z0-9_%.-]{1,512}$/, timeout);
        sentConversationId = await chat.getAttribute('data-chat-conversation');
        if (!/^[A-Za-z0-9_%.-]{1,512}$/.test(sentConversationId || '')) {
            throw new Error('P26 sender thread identity unavailable');
        }
        return sentThread(actor);
    }

    async function message(actor) {
        const chat = await sentThread(actor);
        const text = pageFor(actor).locator('.chat-message-html').and(pageFor(actor).getByText(marker, { exact: true }));
        const bubble = chat.locator('[data-message-owner]').filter({ has: text });
        await expect(bubble).toHaveCount(1, timeout);
        const owner = actor === 'primary' ? 'self' : 'other';
        await expect(bubble).toHaveAttribute('data-message-owner', owner, timeout);
        // Optimistic bubbles have no message actions; they do not prove persistence.
        await expect(messageActions(bubble)).toHaveCount(1, timeout);
        await guard(pageFor(actor));
        return chat.locator('[data-message-owner="' + owner + '"]').filter({ has: text });
    }

    async function deleteMessage() {
        const page = pageFor('primary');
        const bubble = await message('primary');
        await messageActions(bubble).click();
        const confirm = (dialog) => dialog.type() === 'confirm' && dialog.message() === 'Delete this message?'
            ? dialog.accept() : dialog.dismiss();
        page.once('dialog', confirm);
        try {
            await button(bubble, 'Delete').click();
        } finally {
            page.off('dialog', confirm);
        }
        // Local snapshots can hide a bubble before the write is acknowledged.
        const chatBeforeReload = await sentThread('primary');
        await expect(chatBeforeReload.getByRole('status').filter({ hasText: /^Message deleted\.$/ })).toBeVisible(timeout);
        await expect(bubble).toHaveCount(0, timeout);
        await navigate(page, () => page.reload({ waitUntil: 'domcontentloaded' }));
        await guard(page);
        const chat = await sentThread('primary');
        await expect(chat).toBeVisible(timeout);
        await expect(chat.getByText(marker, { exact: true })).toHaveCount(0, timeout);
        progress.send = 'deleted';
    }

    async function execute(step, phase) {
        if (!actors.get('primary')?.signedIn || !actors.get('peer')?.signedIn ||
            !safeId.test(team) || !marker.trim()) throw new Error('P26 fixture setup incomplete');
        if (step.action === 'restoreFriendship') return restore();
        if (phase === 'cleanup') return deleteMessage();
        if (step.action === 'fill') {
            const chat = await openDirect('primary');
            await expect(chat.getByText(marker, { exact: true })).toHaveCount(0);
            await chat.getByPlaceholder('Message', { exact: false }).fill(marker);
            return;
        }
        if (step.action === 'expectVisible' || step.action === 'expectText') {
            progress.receipt = 'opening';
            await openDirect('peer');
            progress.receipt = 'waiting';
            await expect(await message('peer')).toBeVisible(timeout);
            progress.receipt = 'delivered';
            return;
        }
        switch (step.target.name) {
        case 'Add friend': {
            const primary = await cleanPair();
            await button(primary, 'Add friend').click();
            // The request can persist even if the UI never confirms its refresh.
            record(step);
            progress.relationship = 'requested';
            await expect(pageFor('primary').getByRole('status').filter({ hasText: /^Friend request sent\.$/ })).toBeVisible(timeout);
            break;
        }
        case 'Accept': {
            const peer = await cardFor('peer', await home('peer'));
            if (progress.relationship !== 'requested') throw new Error('no P26 request to accept');
            await button(peer, 'Accept').click();
            record(step);
            progress.relationship = 'accepted';
            await expect(pageFor('peer').getByText('Friend request accepted.', { exact: true })).toBeVisible(timeout);
            break;
        }
        case 'Send message': {
            const chat = thread('primary', false);
            await guard(pageFor('primary'));
            await expect(chat.getByPlaceholder('Message', { exact: false })).toHaveValue(marker);
            await button(chat, 'Send message').click();
            record(step);
            progress.send = 'submitted';
            await expect(await message('primary')).toBeVisible(timeout);
            progress.send = 'visible';
            break;
        }
        default:
            throw new Error('unexpected P26 action');
        }
    }

    return async (step, phase) => {
        try {
            await execute(step, phase);
        } catch (error) {
            // Only fixed categories; never log locators, actor IDs, URLs or DOM contents.
            const page = pageFor(step.actor || 'primary');
            const route = page.url().includes('#/messages/') ? 'chat' : page.url().includes('#/home') ? 'home' : 'other';
            console.info('P26', route, step.action, step.target?.kind, progress);
            throw error;
        }
    };
}
