import { test, expect } from '@playwright/test';
import { createFriendLifecycle } from './helpers/parent-friend-lifecycle.js';
import { createParentCoverageMutationTracker, executeParentCoverageCleanup } from './helpers/parent-coverage-runner.js';

const base = 'https://fixture.invalid/app/';
const marker = 'synthetic-run-42';
const add = { action: 'click', target: { name: 'Add friend' }, mutationId: 'pair', commitMutation: true };
const accept = { ...add, actor: 'peer', target: { name: 'Accept' } };
const send = { ...add, mutationId: 'message', target: { name: 'Send message' } };
const cleanup = [
    { action: 'click', target: { name: 'Delete' }, mutationId: 'message', scope: '{RUN_MARKER}' },
    { action: 'restoreFriendship', mutationId: 'pair' }
];

// Two independently rendered views of the same synthetic records. No app or network access.
async function fixture(context, scenario = '') {
    const actors = new Map();
    const tracker = createParentCoverageMutationTracker();
    const clicks = [];
    let state = scenario === 'friends' ? 'accepted' : 'clean';
    let sent = false;
    for (const actor of ['primary', 'peer']) {
        const page = await context.newPage();
        actors.set(actor, { page, signedIn: true });
        const other = actor === 'primary' ? 'peer' : 'primary';
        await page.exposeFunction('act', (action) => {
            clicks.push(actor + ':' + action);
            if (action === 'add') state = 'pending';
            if (action === 'accept') state = 'accepted';
            if (action === 'decline' || action === 'remove') state = 'clean';
            if (action === 'send') sent = true;
            if (action === 'delete') sent = false;
        });
        await page.exposeFunction('view', (searched) => {
            const controls = state === 'clean' ? '<button id="add">Add friend</button>' :
                state === 'accepted' ? '<a href="#/messages/team?compose=user%3A' + other + '">Message</a><button id="remove">Remove</button>' :
                    actor === 'primary' ? '<span>Request sent</span>' : '<button id="accept">Accept</button><button id="decline">Decline</button>';
            const card = '<div data-friend-user="' + other + '" data-friend-key="peer__primary" data-friend-team="team">Parent' + controls + '</div>';
            const home = '<section data-friends-viewer="' + actor + '">' +
                '<div data-friend-user="unrelated">Parent<button id="unsafe">Remove</button></div>' +
                '<label>Search friends by name, email, or team<input></label><button id="search">Search</button>' +
                (searched ? '<section aria-label="Search results">' + card +
                    (scenario === 'duplicate-result' ? card : '') + '</section>' : '') +
                (scenario.startsWith('search-') || scenario === 'duplicate-result'
                    ? (searched ? card : '') : card) +
                (scenario === 'duplicate' ? card : '') + '</section>';
            const bubble = '<div data-message-owner="' + (actor === 'primary' ? 'self' : 'other') +
                '"><div class="chat-message-html">' + marker + '</div><button id="menu">Open message actions for Parent</button>' +
                '<button hidden id="delete">Delete</button></div>';
            const chat = '<section data-chat-team="team" data-chat-viewer="' + actor +
                '" data-direct-peer="' + (scenario === 'wrong' ? 'other' : other) +
                '" data-chat-thread="' + (clicks.includes('primary:send') ? 'existing' : 'draft') +
                '" data-chat-conversation="' + (scenario === 'wrong-thread' && actor === 'peer' ? 'other-thread' : 'direct-peer__primary') + '">' +
                '<div role="status"></div><textarea placeholder="Message Bears"></textarea><button id="send">Send message</button>' +
                (sent ? bubble : '') + '</section>';
            return { home, chat };
        });
        await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: `
            <main></main><div role="status"></div><script>
            let searched = false;
            const render = async () => {
                const views = await view(searched);
                document.querySelector('main').innerHTML = location.hash.startsWith('#/messages') ? views.chat : views.home;
            };
            onhashchange = render;
            onclick = async ({ target }) => {
                if (!target.id) return;
                if (target.id === 'menu') { document.querySelector('#delete').hidden = false; return; }
                if (target.id === 'delete' && !confirm('Delete this message?')) return;
                if (target.id === 'send' && document.querySelector('textarea').value !== '${marker}') return;
                if (target.id === 'search') searched = true;
                if (target.id === 'search' && ${scenario === 'duplicate-result'}) await new Promise(resolve => setTimeout(resolve, 250));
                await act(target.id);
                await render();
                document.querySelector(location.hash.startsWith('#/messages') ? 'main [role=status]' : 'body > [role=status]').textContent = {
                    add: ${JSON.stringify(scenario === 'lost-add-status' ? 'Unable to refresh.' : 'Friend request sent.')}, accept: 'Friend request accepted.',
                    decline: 'Friend request declined.', remove: 'Friend removed.', delete: 'Message deleted.'
                }[target.id] || '';
            };
            render();
            </script>` }));
    }
    const executeStep = createFriendLifecycle({
        actors, credentials: () => ({ email: 'synthetic@example.invalid' }), appBaseUrl: base,
        variables: { TEAM_ID: 'team', RUN_MARKER: marker }, navigate: (_, run) => run(),
        guard: (page) => expect(page.url()).toContain(base),
        guardLink: (link) => expect(link).toHaveAttribute('href', /^#\/messages\/team/),
        record: tracker.record
    });
    const runtime = { executeStep, shouldExecuteCleanup: tracker.shouldExecute };
    return { run: executeStep, clicks, restore: () => executeParentCoverageCleanup(runtime, cleanup) };
}

test('P26 verifies direct delivery, deletes the own message, then restores only the pair', async ({ context }) => {
    const { run, clicks, restore } = await fixture(context);
    for (const step of [add, accept, { action: 'fill' }, send, { action: 'expectVisible', actor: 'peer' }]) await run(step);
    expect(await restore()).toEqual([]);
    expect(clicks).toEqual(['primary:add', 'peer:accept', 'primary:send', 'primary:delete', 'primary:remove']);
});

test('P26 interruption after Add declines the exact incoming request', async ({ context }) => {
    const { run, clicks, restore } = await fixture(context);
    await run(add);
    expect(await restore()).toEqual([]);
    expect(clicks).toEqual(['primary:add', 'peer:decline']);
});

test('P26 refuses a different active recipient and still undoes acceptance', async ({ context }) => {
    const { run, clicks, restore } = await fixture(context, 'wrong');
    await run(add);
    await run(accept);
    await expect(run({ action: 'fill' })).rejects.toThrow(/unexpected P26 direct thread/);
    expect(await restore()).toEqual([]);
    expect(clicks).toEqual(['primary:add', 'peer:accept', 'primary:remove']);
});

for (const scenario of ['friends', 'duplicate', 'duplicate-result']) {
    test('P26 refuses ' + scenario + ' before any mutation', async ({ context }) => {
        const { run, clicks, restore } = await fixture(context, scenario);
        await expect(run(add)).rejects.toThrow(/clean fixture pair|ambiguous P26 card/);
        expect(await restore()).toEqual([]);
        expect(clicks.filter((click) => !click.endsWith(':search'))).toEqual([]);
    });
}

test('P26 restores a request even when its success status never appears', async ({ context }) => {
    test.setTimeout(45_000);
    const { run, clicks, restore } = await fixture(context, 'lost-add-status');
    await expect(run(add)).rejects.toThrow(/Friend request sent/);
    expect(await restore()).toEqual([]);
    expect(clicks).toEqual(['primary:add', 'peer:decline']);
});

test('P26 fallback uses the verified peer in Search results even when suggestions also contain that peer', async ({ context }) => {
    const { run, clicks, restore } = await fixture(context, 'search-overlap');
    await run(add);
    expect(await restore()).toEqual([]);
    expect(clicks.filter((click) => !click.endsWith(':search'))).toEqual(['primary:add', 'peer:decline']);
});

test('P26 does not count the same marker in a different thread for the verified peer', async ({ context }) => {
    test.setTimeout(45_000);
    const { run, clicks, restore } = await fixture(context, 'wrong-thread');
    for (const step of [add, accept, { action: 'fill' }, send]) await run(step);
    await expect(run({ action: 'expectVisible', actor: 'peer' })).rejects.toThrow(/data-chat-conversation/);
    expect(await restore()).toEqual([]);
    expect(clicks).toEqual(['primary:add', 'peer:accept', 'primary:send', 'primary:delete', 'primary:remove']);
});
