import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserSpecifier } from '../helpers/browser-release.js';
import { assertPageBootsWithoutFatalErrors } from './helpers/boot-path.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function listRootPages(prefix) {
    return readdirSync(REPO_ROOT)
        .filter((file) => file.startsWith(prefix) && file.endsWith('.html'))
        .sort();
}

const helpTopicPages = listRootPages('help-');
const workflowPages = listRootPages('workflow-');
const workflowTocPage = 'workflow-live-watch-replay.html';

async function bootWorkflowPage(page, baseURL, path) {
    await assertPageBootsWithoutFatalErrors(page, {
        baseURL,
        path,
        titlePatterns: [/ALL PLAYS Help/i],
        skipDefaultForbiddenTexts: true,
        requiredSelectors: [
            '[data-help-back-link]',
            '#workflow-toc',
            '#workflow-mobile-toc',
            '.help-workflow-body h2[id]'
        ]
    });
}

test.describe('help topic and workflow pages', () => {
    for (const file of ['help.html', ...helpTopicPages]) {
        test(`${file} boots with help navigation`, async ({ page, baseURL }) => {
            await assertPageBootsWithoutFatalErrors(page, {
                baseURL,
                path: `/${file}`,
                titlePatterns: [/Help/i],
                skipDefaultForbiddenTexts: true,
                requiredSelectors: ['body', 'a[href="help.html"], a[href="/help.html"], #help-page-reference-link']
            });
            if (file === 'help.html') await expectAnonymousChrome(page);
        });
    }

    for (const file of ['help-account.html', 'help-game-operations.html']) {
        test(`${file} returns to the same team Help context`, async ({ page, baseURL }) => {
            const params = new URLSearchParams({ context: 'team', teamId: 'team-123', role: 'coach' });
            await assertPageBootsWithoutFatalErrors(page, {
                baseURL,
                path: `/${file}?${params}`,
                titlePatterns: [/Help/i],
                skipDefaultForbiddenTexts: true,
                requiredSelectors: ['main']
            });

            await page.getByRole('link', { name: /Back to Help Portal/ }).click();
            await expect(page).toHaveURL((url) =>
                url.pathname.endsWith('/help.html') &&
                [...params].every(([key, value]) => url.searchParams.get(key) === value));
            await expect(page.locator('#help-role')).toHaveValue('Coach');
        });
    }

    test('help-watch-chat exposes context-aware watch and chat deep links', async ({ page, baseURL }) => {
        await assertPageBootsWithoutFatalErrors(page, {
            baseURL,
            path: '/help-watch-chat.html?context=team&teamId=team-123&gameId=game-456&role=parent',
            titlePatterns: [/Help/i],
            skipDefaultForbiddenTexts: true,
            requiredSelectors: [
                'a[data-help-context-link][data-quick-link-label="Team Page"]',
                'a[data-help-context-link][data-quick-link-label="Game Viewer"]',
                'a[data-help-context-link][data-quick-link-label="Open Team Chat"]'
            ]
        });

        await expect(page.getByRole('link', { name: 'Team Page' })).toHaveAttribute('href', 'team.html#teamId=team-123');
        await expect(page.getByRole('link', { name: 'Game Viewer' })).toHaveAttribute('href', 'live-game-overlay.html?teamId=team-123&gameId=game-456');
        await expect(page.getByRole('link', { name: 'Team Chat' })).toHaveAttribute('href', 'team-chat.html#teamId=team-123');
    });

    test('help-watch-chat does not expose an invalid viewer link without game context', async ({ page, baseURL }) => {
        await assertPageBootsWithoutFatalErrors(page, {
            baseURL,
            path: '/help-watch-chat.html?context=team&teamId=team-123&role=parent',
            titlePatterns: [/Help/i],
            skipDefaultForbiddenTexts: true,
            requiredSelectors: [
                'a[data-help-context-link][data-quick-link-label="Team Page"]',
                'a[data-help-context-link][data-quick-link-label="Open Team Chat"]'
            ]
        });

        await expect(page.getByRole('link', { name: 'Team Page' })).toHaveAttribute('href', 'team.html#teamId=team-123');
        await expect(page.locator('a[data-quick-link-label="Game Viewer"]')).toBeHidden();
        await expect(page.getByRole('link', { name: 'Team Chat' })).toHaveAttribute('href', 'team-chat.html#teamId=team-123');
    });

    test('help-watch-chat preserves team context when returning to the Help Portal', async ({ page, baseURL }) => {
        await page.goto(`${baseURL}/help-watch-chat.html?context=team&teamId=team-123&role=parent`);
        await page.getByRole('link', { name: 'Back to Help Portal' }).click();

        await expect(page).toHaveURL(/\/help\.html\?context=team&teamId=team-123&role=parent$/);
        await expect(page.locator('#help-role')).toHaveValue('Parent');
    });

    test('help-watch-chat hides team-scoped links without team context', async ({ page, baseURL }) => {
        await assertPageBootsWithoutFatalErrors(page, {
            baseURL,
            path: '/help-watch-chat.html?role=parent',
            titlePatterns: [/Help/i],
            skipDefaultForbiddenTexts: true,
            requiredSelectors: [
                'a[data-help-context-link][data-quick-link-label="Team Page"]',
                'a[data-help-context-link][data-quick-link-label="Game Viewer"]',
                'a[data-help-context-link][data-quick-link-label="Open Team Chat"]'
            ]
        });

        await expect(page.locator('a[data-quick-link-label="Team Page"]')).toBeHidden();
        await expect(page.locator('a[data-quick-link-label="Game Viewer"]')).toBeHidden();
        await expect(page.locator('a[data-quick-link-label="Open Team Chat"]')).toBeHidden();
    });

    test('Getting Started exposes working account entry points instead of a nonexistent homepage CTA', async ({ page, baseURL }) => {
        await bootWorkflowPage(page, baseURL, '/workflow-getting-started.html');

        const workflowBody = page.locator('.help-workflow-body');
        await expect(workflowBody.getByRole('link', { name: 'Sign Up' })).toHaveAttribute('href', '/app/#/auth?mode=signup');
        await expect(workflowBody.getByRole('link', { name: 'Sign In' })).toHaveAttribute('href', '/app/#/auth');
        await expect(page.getByText('Get Started Now')).toHaveCount(0);
    });

    for (const file of workflowPages) {
        test(`${file} boots with generated workflow navigation`, async ({ page, baseURL }) => {
            await assertPageBootsWithoutFatalErrors(page, {
                baseURL,
                path: `/${file}`,
                titlePatterns: [/ALL PLAYS Help/i],
                skipDefaultForbiddenTexts: true,
                requiredSelectors: [
                    '[data-help-back-link]',
                    '#workflow-toc',
                    '#workflow-mobile-toc',
                    '.help-workflow-body h2[id]'
                ]
            });

            await expect(page.locator('#workflow-toc a').first()).toBeVisible();
            await expectAnonymousChrome(page);
            expect(await page.locator('.help-workflow-body h2[id]').count()).toBeGreaterThan(2);
        });
    }

    test('workflow pages expose mobile table-of-contents links', async ({ page, baseURL }) => {
        // This aggregate check makes 18 sequential production navigations.
        test.setTimeout(60_000);
        await page.setViewportSize({ width: 390, height: 844 });

        for (const file of workflowPages) {
            await bootWorkflowPage(page, baseURL, `/${file}`);

            await expect(page.locator('#workflow-mobile-toc')).toBeVisible();
            expect(await page.locator('#workflow-mobile-toc a').count(), `${file} should populate mobile TOC links`).toBeGreaterThan(0);
        }
    });

    test('mobile workflow table-of-contents links sync active state and collapse after click', async ({ page, baseURL }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await bootWorkflowPage(page, baseURL, `/${workflowTocPage}`);

        const mobileTocDetails = page.locator('#workflow-mobile-toc details');
        const mobilePrerequisitesLink = page.locator('#workflow-mobile-toc a[href="#prerequisites"]');
        const desktopPrerequisitesLink = page.locator('.wf-sidebar #workflow-toc a[href="#prerequisites"]');

        await page.locator('#workflow-mobile-toc summary').click();
        await expect(mobileTocDetails).toHaveJSProperty('open', true);

        await mobilePrerequisitesLink.click();

        await expect(page).toHaveURL(/#prerequisites$/);
        await expect(mobilePrerequisitesLink).toHaveClass(/is-active/);
        await expect(desktopPrerequisitesLink).toHaveClass(/is-active/);
        await expect(mobileTocDetails).toHaveJSProperty('open', false);
    });

    test('workflow table-of-contents keeps hash active after mobile resize and updates on scroll', async ({ page, baseURL }) => {
        await page.setViewportSize({ width: 1280, height: 900 });
        await bootWorkflowPage(page, baseURL, `/${workflowTocPage}#prerequisites`);

        await expect(page.locator('#workflow-mobile-toc details')).toHaveCount(0);
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(page.locator('#workflow-mobile-toc details')).toHaveCount(1);

        const mobilePrerequisitesLink = page.locator('#workflow-mobile-toc a[href="#prerequisites"]');
        const desktopPrerequisitesLink = page.locator('.wf-sidebar #workflow-toc a[href="#prerequisites"]');
        await expect(mobilePrerequisitesLink).toHaveClass(/is-active/);
        await expect(desktopPrerequisitesLink).toHaveClass(/is-active/);
        await page.waitForTimeout(120);

        const targetSection = page.locator('.help-workflow-body h2#common-questions');
        await targetSection.evaluate((element) => element.scrollIntoView());
        await expect(page.locator('#workflow-mobile-toc a[href="#common-questions"]')).toHaveClass(/is-active/);
        await expect(page.locator('.wf-sidebar #workflow-toc a[href="#common-questions"]')).toHaveClass(/is-active/);
        await expect(mobilePrerequisitesLink).not.toHaveClass(/is-active/);
    });
});

async function expectAnonymousChrome(page) {
    await expect(page.locator('#header-container #nav-signin-desktop')).toHaveText('Sign In');
    await expect(page.locator('#footer-container a[href="help.html"]')).toHaveText('Help Center');
}

const family = 'workflow-family-sharing.html';
const bridge = 'js/help-workflow-chrome.js';
const loopback = url => ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);

async function traceChrome(page, baseURL) {
    expect(loopback(baseURL)).toBe(true);
    const urls = [bridge, 'js/auth.js', 'js/utils.js'].map(file => new URL(browserSpecifier(file, '/'), baseURL).href);
    const [entry, auth, utils] = urls;
    const requests = [], finished = [], errors = [];
    const tracked = request => urls.some(url => request.url().split('?')[0] === url.split('?')[0]);
    page.on('request', request => { if (tracked(request)) requests.push(request.url()); });
    page.on('requestfinished', request => { if (tracked(request)) finished.push(request); });
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => { window.calls = []; window.expectedUser = null; });
    await page.route(url => url.href === auth, route => route.fulfill({ contentType: 'application/javascript', body: `
        export function checkAuth(callback) {
            window.calls.push(['subscribe', arguments.length, typeof callback]);
            window.deliver = callback;
        }` }));
    await page.route(url => url.href === utils, route => route.fulfill({ contentType: 'application/javascript', body: `
        export function renderHeader(container, user) {
            window.calls.push([container.id, arguments.length, user === window.expectedUser, user]);
            container.textContent = user ? user.uid : 'anonymous';
        }
        export function renderFooter(container) {
            window.calls.push([container.id, arguments.length]);
            container.textContent = 'footer';
        }` }));

    async function verify(file, deliveries) {
        const header = user => ['header-container', 2, true, user];
        const calls = file === family ? [] : [header(null)];
        calls.push(['footer-container', 1], ['subscribe', 1, 'function']);
        async function state(label) {
            expect(await page.evaluate(() => window.calls)).toEqual(calls);
            await expect(page.locator('#header-container')).toHaveText(label);
            await expect(page.locator('#footer-container')).toHaveText('footer');
            expect(errors).toEqual([]);
        }
        await page.waitForLoadState();
        expect(new URL(page.url()).pathname).toBe('/' + file);
        await state(file === family ? '' : 'anonymous');
        expect(requests.splice(0).sort()).toEqual([...urls].sort());
        expect(finished.map(r => r.url()).sort()).toEqual([...urls].sort());
        const response = await finished.find(r => r.url() === entry).response();
        expect(response.status()).toBe(200);
        expect(response.headers()['content-type']).toMatch(/javascript/i);
        expect(await response.body()).toEqual(readFileSync(resolve(REPO_ROOT, bridge)));
        finished.length = 0;
        expect(await page.evaluate(async urls => {
            const [api, auth, utils] = await Promise.all(urls.map(url => import(url)));
            return [Object.keys(api), api.checkAuth === auth.checkAuth,
                api.renderHeader === utils.renderHeader, api.renderFooter === utils.renderFooter];
        }, urls)).toEqual([['checkAuth', 'renderFooter', 'renderHeader'], true, true, true]);
        for (const user of deliveries) {
            await page.evaluate(value => {
                window.expectedUser = value;
                window.deliver(value);
            }, user);
            calls.push(header(user));
            await state(user?.uid ?? 'anonymous');
        }
    }
    return { verify, entry, requests };
}

if (loopback(process.env.SMOKE_BASE_URL || 'http://127.0.0.1')) {
    const member = { uid: 'fixture' };
    for (const file of ['help.html', ...workflowPages]) {
        test(`${file} loads the shared Help entry once per document`, async ({ page, baseURL }) => {
            const { verify } = await traceChrome(page, baseURL);
            await page.goto('/' + file);
            await verify(file, [null, member, null]);
            await page.setViewportSize({ width: 390, height: 844 });
            await page.reload();
            await verify(file, [member, null]);
        });
    }

    for (const pending of [true, false]) {
        test(`Help navigation isolates document callbacks (pending: ${pending})`, async ({ page, baseURL }) => {
            const { verify } = await traceChrome(page, baseURL);
            const context = '?context=team&teamId=team-123&role=coach';
            await page.goto('/workflow-game-day.html' + context);
            await verify('workflow-game-day.html', pending ? [] : [member]);
            const previous = await page.evaluateHandle(() => window.deliver);
            await page.locator('[data-help-back-link]').click();
            await expect(page).toHaveURL(new URL('/help.html' + context, baseURL).href);
            await expect(page.locator('#help-role')).toHaveValue('Coach');
            await expect(previous.evaluate(callback => callback(null))).rejects.toThrow(/context|disposed/i);
            await verify('help.html', [member, null]);
        });
    }

    test('generated Help index and article each initialize chrome once', async ({ page, baseURL }) => {
        const root = mkdtempSync(resolve(tmpdir(), 'allplays-help-'));
        try {
            mkdirSync(resolve(root, 'scripts'));
            mkdirSync(resolve(root, 'workflow-docs'));
            const generator = 'scripts/build-help-workflow-html-loop.mjs';
            copyFileSync(resolve(REPO_ROOT, generator), resolve(root, generator));
            writeFileSync(resolve(root, 'workflow-docs/example.md'), '# Example workflow\n\n## First step\nRead the guide.\n');
            execFileSync(process.execPath, [resolve(root, generator)], { timeout: 10000 });
            const { verify } = await traceChrome(page, baseURL);
            for (const file of ['help.html', 'workflow-example.html']) {
                await page.route(new URL(file, baseURL).href, route => route.fulfill({ path: resolve(root, file) }));
                await page.goto('/' + file);
                await verify(file, [null, member, null]);
            }
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('Help article remains readable through one interrupted entry load', async ({ page, baseURL }) => {
        const { verify, entry, requests } = await traceChrome(page, baseURL);
        await page.route(url => url.href === entry, route => route.abort(), { times: 1 });
        await page.goto('/' + family);
        await expect(page.locator('.help-workflow-body h2[id]')).toHaveCount(10);
        await expect(page.locator('[data-help-back-link]')).toBeVisible();
        expect(requests.splice(0)).toEqual([entry]);
        expect(await page.evaluate(() => [window.calls, typeof window.deliver])).toEqual([[], 'undefined']);
        await page.reload();
        await verify(family, [member, null]);
    });
}
