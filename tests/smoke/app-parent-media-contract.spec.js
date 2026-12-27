import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { createParentCoverageRuntime, executeParentCoverageCleanup } from './helpers/parent-coverage-runner.js';

const contract = JSON.parse(readFileSync('tests/parent-census/P33.json', 'utf8'));
const team = 'allplays-smoke-team';
const album = 'allplays-smoke-p33';

async function fixture(page, scenario) {
    const env = { PARENT_CENSUS_TEAM_ID: team, PARENT_CENSUS_RUN_MARKER: 'allplays-parent-qa-123' };
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    let runtime;
    try {
        runtime = await createParentCoverageRuntime(null, contract, 'https://example.test/app/');
    } finally {
        for (const key of Object.keys(env)) {
            if (previous[key] === undefined) delete process.env[key];
            else process.env[key] = previous[key];
        }
    }
    // Supply an already signed-in synthetic actor. All network traffic stays in this fixture.
    runtime.actors.set('primary', { page, signedIn: true, issues: [] });
    const writes = [];
    let reads = 0;
    await page.route('**/*', async (route) => {
        reads++;
        if (reads === 2 && scenario === 'failed reload') return route.abort();
        const wrongAlbum = scenario === 'wrong album' || (scenario === 'changed album' && reads > 1);
        const unavailable = scenario === 'no grant' || (scenario === 'failed final read' && reads === 3);
        const other = reads > 1 && scenario === 'other owner';
        const id = reads > 1 && scenario === 'changed id' ? 'replacement' : 'new';
        const html = `<main data-media-team="${scenario === 'wrong team' ? 'other' : team}"
            data-contributor-album="${unavailable ? '' : wrongAlbum ? 'other' : album}">
            <div>Team media</div><input type="file" aria-label="Upload photos" accept="image/*" hidden>
            ${scenario === 'existing' ? '<article>Existing</article>' : ''}
            <div id="queue"></div><div id="items"></div></main>`;
        await route.fulfill({ contentType: 'text/html', body: `<body><script>
            function render() {
                document.body.innerHTML = ${JSON.stringify(html)};
                function show() {
                    const name = localStorage.photo;
                    if (!name) return;
                    items.innerHTML = ('<article data-own-photo="${other ? '' : id}"><span>' + name +
                        '</span><button aria-label="Delete ' + name + '">Delete</button></article>')
                        .repeat(${scenario === 'duplicate' && reads > 1 ? 2 : 1});
                    items.querySelector('button').onclick = async () => {
                        if (!confirm(${scenario === 'wrong prompt' ? "'Different action'" : "'Are you sure you want to delete ' + name + '? This cannot be undone.'"})) return;
                        await record('delete:${id}');
                        if (${scenario !== 'survived'}) localStorage.removeItem('photo');
                        items.innerHTML = 'Media item deleted.';
                    };
                }
                document.querySelector('input').onchange = async (event) => {
                    queue.textContent = localStorage.photo = event.target.files[0].name;
                    await record('upload');
                    if (${scenario !== 'queue only'}) setTimeout(show, 80);
                };
                show();
            }
            setTimeout(render, 60);
        </script></body>` });
    });
    await page.exposeFunction('record', (write) => writes.push(write));
    for (const step of contract.steps.slice(1, 5)) await runtime.executeStep(step);
    return {
        writes,
        upload: () => runtime.executeStep(contract.steps[5]),
        verify: () => runtime.executeStep(contract.steps[6]),
        cleanup: () => executeParentCoverageCleanup(runtime, contract.cleanupSteps)
    };
}

test('P33 does not treat queue text as a photo when upload acknowledgement is lost', async ({ page }) => {
    test.setTimeout(60_000);
    const f = await fixture(page, 'queue only');
    await f.upload();
    await expect(page.locator('#queue')).toHaveText(/^allplays-parent-qa-123-.*\.png$/);
    await expect(f.verify()).rejects.toThrow();
    // The card never appeared locally but the server-side write persisted.
    expect(await f.cleanup()).toEqual([]);
    expect(f.writes).toEqual(['upload', 'delete:new']);
});

for (const scenario of ['success', 'interrupted', 'wrong album', 'wrong team', 'no grant', 'existing',
    'changed album', 'failed reload', 'duplicate', 'other owner', 'changed id', 'wrong prompt', 'failed final read', 'survived']) {
    test(`P33 scoped photo: ${scenario}`, async ({ page }) => {
        const f = await fixture(page, scenario);
        if (['wrong album', 'wrong team', 'no grant', 'existing'].includes(scenario)) {
            await expect(f.upload()).rejects.toThrow(/P33/);
            expect(await f.cleanup()).toEqual([]);
            expect(f.writes).toEqual([]);
            return;
        }
        await f.upload();
        if (scenario !== 'interrupted') await f.verify();
        const failures = await f.cleanup();
        const restored = ['success', 'interrupted'].includes(scenario);
        expect(failures).toHaveLength(restored ? 0 : 1);
        const deleted = restored || ['failed final read', 'survived'].includes(scenario);
        expect(f.writes).toEqual(deleted ? ['upload', 'delete:new'] : ['upload']);
    });
}
