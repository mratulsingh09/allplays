// Start an isolated testcopy from this checkout first:
// node tests/smoke/parent-census-p32-emulator.mjs <factory-qa-directory> <testcopy-run>
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect } from '@playwright/test';
import { readValidatedCatalog, readValidatedContract } from '../../scripts/parent-coverage-contract.mjs';
import { openP32AwardAndDownload, P32_AWARD_TITLE, queryP32Award } from './helpers/parent-coverage-runner.js';

const qa = (file) => import(pathToFileURL(resolve(process.argv[2], file)));
const { findRun } = await qa('testcopy.mjs');
const { openAs } = await qa('browser.mjs');
const { connect, Person } = await qa('people.mjs');
const run = findRun(process.argv[3]);
const place = await connect('testcopy');
assert.equal(run.checkout, process.cwd());
assert.equal(new URL(place.firestore).port, String(run.ports.firestore));
for (const endpoint of [run.app, place.auth, place.firestore]) {
    assert.equal(new URL(endpoint).hostname, '127.0.0.1');
}
assert.match(place.project, /^demo-/);

const catalog = await readValidatedCatalog('tests/parent-census/workflows.json');
const contract = await readValidatedContract('tests/parent-census/contracts/P32.json', catalog, 'P32');
const [,, intro, open] = contract.steps;
const accounts = JSON.parse(readFileSync(run.accounts, 'utf8'));
const coach = new Person(place, accounts.coach);
const parent = new Person(place, accounts.parent);
await coach.enter();
await parent.enter();

const teamId = 'qa-team-a';
const playerId = 'avery';
const certificateId = 'p32-fixture';
const collection = 'teams/' + teamId + '/certificates';
const fixturePath = collection + '/' + certificateId;
const duplicatePath = collection + '/p32-duplicate';
const record = {
    title: P32_AWARD_TITLE, playerId, recipientName: 'Avery QA',
    teamName: 'QA Falcons', templateId: 'banner', signers: [], seasonLabel: 'QA season'
};
const fetchFromEmulator = (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://firestore.googleapis.com');
    assert.equal(url.pathname, '/v1/projects/' + place.project + '/databases/(default)/documents/teams/' + teamId + ':runQuery');
    return fetch(place.firestore + url.pathname, { ...init, redirect: 'error' });
};
const audit = (linkedPlayer = playerId) =>
    queryP32Award({ projectId: place.project, idToken: parent.token }, teamId, linkedPlayer, fetchFromEmulator);

const viewer = await openAs({ run, role: 'parent', size: contract.viewport === 'mobile' ? 'phone' : 'desktop' });
const { page, context } = viewer;
const opened = [];
context.on('page', (popup) => opened.push(popup));
let mutations = 0;
context.on('request', (request) => {
    if (/\/(?:documents:commit|Write\/channel)(?:\?|$)/.test(request.url()) &&
        request.method() === 'POST') mutations++;
});
try {
    // Testcopy deliberately routes away from production. Repoint just the
    // certificate-link origin in the local React chunk, keeping the real UI,
    // viewer, Firebase rules and PNG exporter in the browser.
    await page.route('**/assets/parentCertificatesService-*.js', async (route) => {
        const response = await route.fetch({ maxRedirects: 0 });
        const source = await response.text();
        await route.fulfill({ response, body: source.replaceAll('https://allplays.ai', new URL(run.site).origin) });
    });
    const showAwards = async () => {
        await page.goto('about:blank');
        await viewer.open('/#' + contract.steps[1].route);
        await expect(page.getByText(intro.target.name, { exact: intro.target.exact })).toBeVisible();
    };

    // Missing, draft-only and published to an unlinked player are setup
    // failures. A valid heading cannot make any of these count as proof.
    await assert.rejects(audit());
    await coach.set(fixturePath, { ...record, status: 'draft' }, { now: ['updatedAt'] });
    await assert.rejects(audit());
    await coach.set(fixturePath, { ...record, status: 'published', playerId: 'blake' }, { now: ['updatedAt'] });
    await assert.rejects(audit('blake'));
    await assert.rejects(audit());
    await showAwards();
    await expect(page.getByText(P32_AWARD_TITLE, { exact: true })).toHaveCount(0);

    await coach.set(fixturePath, { ...record, status: 'published' }, { now: ['updatedAt'] });
    assert.deepEqual(await audit(), { teamId, certificateId });
    await coach.set(duplicatePath, { ...record, status: 'published' }, { now: ['updatedAt'] });
    await assert.rejects(audit());
    await showAwards();
    await expect(page.getByText(P32_AWARD_TITLE, { exact: true })).toHaveCount(2);
    // Even if the page gains a duplicate after the audit, do not click it.
    await assert.rejects(openP32AwardAndDownload(page, run.app, { teamId, certificateId }, 500));
    assert.equal(opened.length, 0);

    await coach.set(duplicatePath, { ...record, status: 'draft' }, { now: ['updatedAt'] });
    const award = await audit();
    assert.deepEqual(award, { teamId, certificateId });
    await showAwards();
    await expect(page.getByRole(open.target.role, { name: open.target.name, exact: open.target.exact })).toHaveCount(1);
    const before = await coach.list(collection);
    const beforeMutations = mutations;
    await openP32AwardAndDownload(page, run.app, award);
    assert.equal(opened.length, 1);
    assert.equal(opened[0].isClosed(), true);
    assert.deepEqual(await coach.list(collection), before);
    assert.equal(mutations, beforeMutations);
    console.log('P32: the isolated linked parent exported one PNG; missing, draft, unlinked and duplicate fixtures did not export.');
} finally {
    await viewer.close();
    const admin = new Person(place, accounts.admin);
    await admin.enter();
    await Promise.all([admin.remove(fixturePath), admin.remove(duplicatePath)]);
}
