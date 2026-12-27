import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { validateContract } from '../../scripts/parent-coverage-contract.mjs';
import { createParentCoverageRuntime, executeParentCoverageCleanup } from './helpers/parent-coverage-runner.js';

const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const contract = validateContract(read('tests/parent-census/examples/P21.json'), read('tests/parent-census/workflows.json'), 'P21');
const marker = 'synthetic-p21-2';

async function fixture(page, fault = '') {
    const writes = [];
    let state = '';
    let note = '';
    let problem = fault;
    const render = () => {
        const card = (id, owner, text, action) => `
            <article data-ride-id="${id}" data-ride-owner="${owner}">Your offer
                <div data-ride-note>${text}</div>
                <button onclick="act('${id}', '${action}').then(refresh)">${action}</button>
                ${problem === 'buttons' && id === 'new' ? '<button>Close</button>' : ''}
            </article>`;
        return `<section data-ride-ready="true" data-ride-team="team" data-ride-event="${problem === 'event' ? 'other' : 'game'}">
            <h2>Rideshare</h2><button onclick="document.querySelectorAll('form').forEach(f => f.hidden=false)">Offer Ride</button>
            ${'<form hidden onsubmit="act(\'new\', \'Save\', this.elements.note.value).then(refresh);return false"><label>Note<input name="note"></label><button>Save</button></form>'.repeat(problem === 'forms' ? 2 : 1)}
            ${card('old', true, problem === 'existing' ? marker : 'synthetic-p21-1', problem === 'prior-open' ? 'Close' : 'Reopen')}
            ${card('other', false, problem === 'duplicate' ? marker : 'family', 'Close')}
            ${state ? card(problem === 'id' ? 'replacement' : 'new', problem !== 'manager', note, state) : ''}
        </section>`;
    };
    await page.exposeFunction('view', render);
    await page.exposeFunction('act', (id, action, value) => {
        writes.push([id, action]);
        if (action === 'Save') note = value;
        if (fault === 'lost-' + action) problem = 'manager';
        state = action === 'Close' ? 'Reopen' : 'Close';
    });
    await page.route('**/*', (route) => {
        if (fault.startsWith('lost-')) problem = '';
        return route.fulfill({
            contentType: 'text/html',
            body: `<button>Save</button><button>Close</button><main></main>
                <script>async function refresh() { document.querySelector('main').innerHTML = location.hash.endsWith('section=rideshare') ? await view() : 'Availability'; }
                onhashchange = refresh; refresh();</script>`
        });
    });
    const base = 'https://fixture.invalid/app/';
    await page.goto(base + '#/schedule/team/game');
    await expect(page.getByText('Availability')).toBeVisible();
    const env = { PARENT_CENSUS_TEAM_ID: 'team', PARENT_CENSUS_EVENT_ID: 'game', PARENT_CENSUS_RUN_MARKER: 'synthetic', GITHUB_RUN_ATTEMPT: '2' };
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    let runtime;
    try {
        Object.assign(process.env, env);
        runtime = await createParentCoverageRuntime(null, contract, base);
    } finally {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
    runtime.actors.set('primary', { page, signedIn: true, issues: [] });
    return {
        writes,
        execute: async (end = contract.steps.length) => {
            for (const step of contract.steps.slice(1, end)) await runtime.executeStep(step);
        },
        next: () => runtime.executeStep(contract.steps[7]),
        cleanup: () => executeParentCoverageCleanup(runtime, contract.cleanupSteps),
        fault: async (next) => {
            problem = next;
            await page.evaluate(() => window.refresh());
        }
    };
}

for (const [end, actions] of [
    [6, []],
    [7, ['Save', 'Close']],
    [8, ['Save', 'Close', 'Reopen', 'Close']],
    [9, ['Save', 'Close', 'Reopen', 'Close', 'Reopen', 'Close']],
    [10, ['Save', 'Close', 'Reopen', 'Close', 'Reopen', 'Close']]
]) {
    test(`P21 unwinds after step ${end}`, async ({ page }) => {
        const run = await fixture(page);
        await run.execute(end);
        expect(await run.cleanup()).toEqual([]);
        expect(run.writes).toEqual(actions.map((action) => ['new', action]));
        if (actions.length) await expect(page.locator('[data-ride-id="new"] button')).toHaveText('Reopen');
    });
}

for (const fault of ['event', 'existing', 'prior-open', 'forms']) {
    test(`P21 refuses ${fault} before creation`, async ({ page }) => {
        const run = await fixture(page, fault);
        await expect(run.execute()).rejects.toThrow();
        expect(await run.cleanup()).toEqual([]);
        expect(run.writes).toEqual([]);
    });
}

for (const fault of ['manager', 'duplicate', 'buttons', 'id']) {
    test(`P21 refuses ${fault} during execution and cleanup`, async ({ page }) => {
        const run = await fixture(page);
        await run.execute(7);
        await run.fault(fault);
        await expect(run.next()).rejects.toThrow();
        expect(await run.cleanup()).not.toHaveLength(0);
        expect(run.writes).toEqual([['new', 'Save']]);
    });
}

for (const action of ['Save', 'Close', 'Reopen']) {
    test(`P21 reconciles lost ${action} acknowledgement without reopening`, async ({ page }) => {
        const run = await fixture(page, 'lost-' + action);
        await expect(run.execute()).rejects.toThrow();
        expect(await run.cleanup()).toEqual([]);
        const expected = action === 'Reopen' ? ['Save', 'Close', 'Reopen', 'Close'] : ['Save', 'Close'];
        expect(run.writes).toEqual(expected.map((name) => ['new', name]));
        await expect(page.locator('[data-ride-id="new"] button')).toHaveText('Reopen');
    });
}
