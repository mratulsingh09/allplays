import { friendMessageRoute } from '../smoke/helpers/parent-friend-lifecycle.js';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    createParentCoverageMutationTracker,
    clickAndExpectDownload,
    openP32AwardAndDownload,
    P32_AWARD_TITLE,
    resolveP32Award,
    createParentCoverageRuntime,
    clickAndExpectGoogleAuth,
    executeParentCoverageCleanup,
    resolveParentCoverageInvite
} from '../smoke/helpers/parent-coverage-runner.js';

import { signInToApp } from '../smoke/helpers/app-auth.js';
import {
    buildParentCoverageOutcome,
    buildSanitizedParentCoverageFailureError,
    classifyParentCoverageError,
    validateContract
} from '../../scripts/parent-coverage-contract.mjs';

vi.mock('@playwright/test', () => {
    const expect = (locator) => ({
        toHaveCount: async (count) => { if (count !== 1) throw new Error('unexpected target count'); },
        toMatch: (pattern) => { if (!pattern.test(locator)) throw new Error('unexpected download type'); },
        toBeVisible: (options) => locator.assertVisible(options),
        toBeHidden: (options) => locator.assertHidden(options),
        toBeEnabled: (options) => locator.assertEnabled(options)
    });
    expect.poll = (read) => ({
        toContain: async (expected) => {
            if (!read().includes(expected)) throw new Error('expected route not found');
        }
    });
    return { expect };
});

vi.mock('../smoke/helpers/app-auth.js', async (importOriginal) => ({
    ...await importOriginal(),
    signInToApp: vi.fn(async (page) => page.signIn())
}));

const runnerSource = readFileSync('tests/smoke/helpers/parent-coverage-runner.js', 'utf8');
const censusSource = readFileSync('tests/smoke/app-parent-coverage-census.spec.js', 'utf8');

describe('parent coverage cleanup execution', () => {
    it('rejects a missing P33 run marker before creating any browser context', async () => {
        vi.stubEnv('PARENT_CENSUS_RUN_MARKER', '');
        try {
            const browser = { newContext: vi.fn() };
            await expect(createParentCoverageRuntime(browser, { workflowId: 'P33' }, 'https://example.test/app/'))
                .rejects.toThrow('P33 run marker unavailable');
            expect(browser.newContext).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('attempts every restoration and retains every cleanup failure', async () => {
        const executeStep = vi.fn()
            .mockRejectedValueOnce(new Error('first secret failure'))
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('last secret failure'));
        const steps = [
            { action: 'restoreControl', option: 'first' },
            { action: 'restoreControl', option: 'second' },
            { action: 'restoreControl', option: 'third' }
        ];

        const failures = await executeParentCoverageCleanup({ executeStep, shouldExecuteCleanup: () => true }, steps);

        expect(executeStep).toHaveBeenCalledTimes(3);
        expect(executeStep.mock.calls.every(([, phase]) => phase === 'cleanup')).toBe(true);
        expect(failures.map(({ action, error }) => `${action}: ${error.message}`)).toEqual([
            'restoreControl: first secret failure',
            'restoreControl: last secret failure'
        ]);
    });

    it('runs cleanup only for mutations that completed in execution', async () => {
        const executeStep = vi.fn();
        const steps = [
            { action: 'restoreControl', option: 'completed', mutationId: 'completed' },
            { action: 'restoreControl', option: 'not-started', mutationId: 'not-started' }
        ];
        await executeParentCoverageCleanup({
            executeStep,
            shouldExecuteCleanup: (step) => step.mutationId === 'completed'
        }, steps);
        expect(executeStep).toHaveBeenCalledTimes(1);
        expect(executeStep).toHaveBeenCalledWith(steps[0], 'cleanup');
    });

    it('fails cleanup on runtime issues raised after restoration begins without retaining raw details', async () => {
        const issues = [];
        const failures = await executeParentCoverageCleanup({
            executeStep: async () => issues.push('private production value'),
            shouldExecuteCleanup: () => true,
            runtimeIssues: () => [...issues]
        }, [{ action: 'click', mutationId: 'cleanup' }]);

        expect(failures).toHaveLength(1);
        expect(failures[0].action).toBe('cleanup-runtime');
        expect(failures[0].error.message).toBe('application runtime issue occurred during cleanup');
        expect(failures[0].error.message).not.toContain('private production value');
    });

    it('does not arm destructive cleanup until the declared forward operation completes', () => {
        const tracker = createParentCoverageMutationTracker();
        const cleanup = { action: 'click', mutationId: 'new-message' };
        tracker.record({ action: 'fill', mutationId: 'new-message' });
        expect(tracker.shouldExecute(cleanup)).toBe(false);
        tracker.record({ action: 'click', mutationId: 'new-message', commitMutation: true });
        expect(tracker.shouldExecute(cleanup)).toBe(true);
        tracker.record({ action: 'click', mutationId: 'other', commitMutation: true }, 'cleanup');
        expect(tracker.shouldExecute({ action: 'click', mutationId: 'other' })).toBe(false);
    });

    it('arms upload cleanup before a later save or send can fail', () => {
        const tracker = createParentCoverageMutationTracker();
        tracker.record({
            action: 'uploadSyntheticImage',
            mutationId: 'synthetic-upload',
            commitMutation: true
        });
        expect(tracker.shouldExecute({ action: 'click', mutationId: 'synthetic-upload' })).toBe(true);
    });

    it('requires the exact team and one matching direct recipient before following a friend link', () => {
        const allowed = (hash) => friendMessageRoute(new URL('https://example.test/app/#' + hash), 'team', 'peer');
        expect(allowed('/messages/team?compose=user%3Apeer&recipientName=Parent')).toBe(true);
        expect(allowed('/messages/team?compose=user%3Apeer2')).toBe(false);
        expect(allowed('/messages/team?compose=user%3Apeer&compose=user%3Aother')).toBe(false);
        expect(allowed('/messages/other?compose=user%3Apeer')).toBe(false);
        expect(allowed('/messages/team')).toBe(false);
        const restoration = runnerSource.slice(runnerSource.indexOf('async function countVisibleRestorationTargets'),
            runnerSource.indexOf('async function assertRelationshipRestored'));
        expect(restoration).not.toContain('rounded-xl');
    });

    it('never writes raw Playwright messages into the uploaded report', () => {
        expect(censusSource).toContain('classifyParentCoverageError(cleanupFailure)');
        expect(censusSource).toContain('classifyParentCoverageError(productError)');
        expect(censusSource).not.toContain('cleanupFailure?.message');
        expect(censusSource).not.toContain('productError?.message');
    });

    it('redeems the exact run-scoped household invite without mailbox access', () => {
        expect(runnerSource).toContain("step.action === 'redeemRunScopedHouseholdInvite'");
        expect(runnerSource).toContain('run-scoped household invite code is unavailable');
        expect(runnerSource).toContain("toMatch(/^#\\/home(?:\\?|$)/)");
        expect(runnerSource).not.toContain('PARENT_CENSUS_MAILBOX_');
        expect(runnerSource).not.toContain('findLatestParentMailboxActionLink');
    });

    it('suppresses navigation aborts only for explicit lifecycle transitions', () => {
        expect(runnerSource).toContain("new Set(['P02', 'P08', 'P37'])");
        expect(runnerSource).toContain('controlledLifecycleClickWorkflows.has(contract.workflowId)');
        expect(runnerSource).toContain('else await target.click()');
    });

    it('fails closed on ambiguous entity scopes and mutation targets', () => {
        expect(runnerSource).toContain('await expect(anchors).toHaveCount(1');
        expect(runnerSource).toContain('await expect(target).toHaveCount(1');
        expect(runnerSource).not.toContain("getByText(scopeText, { exact: true }).first()");
    });

    it('resolves exact placeholder locators for production controls', () => {
        expect(runnerSource).toContain("case 'placeholder':");
        expect(runnerSource).toContain('return root.getByPlaceholder(name, options);');
    });

    it('waits through Firebase auth-handler navigation for popup and same-tab Google handoffs', async () => {
        const page = new EventEmitter();
        page.mainFrame = () => ({ url: () => 'https://accounts.google.com/o/oauth2/auth' });
        const nonDestinations = [
            '',
            'https://[invalid',
            'https://game-flow-c6311.firebaseapp.com/__/auth/handler',
            'https://accounts.google.com.example.test/',
            'http://accounts.google.com/',
            'https://accounts.google.com:8443/'
        ];
        const destination = 'https://accounts.google.com/o/oauth2/auth';
        const popup = {
            waitForURL: vi.fn(async (predicate) => {
                for (const url of nonDestinations) expect(predicate(url)).toBe(false);
                expect(predicate(new URL(destination))).toBe(true);
            })
        };
        await expect(clickAndExpectGoogleAuth(page, {
            click: () => page.emit('popup', popup)
        }, 50)).resolves.toBe(popup);
        expect(popup.waitForURL).toHaveBeenCalledOnce();
        expect(page.listenerCount('popup')).toBe(0);
        expect(page.listenerCount('framenavigated')).toBe(0);

        let mainFrameUrl = '';
        const mainFrame = { url: () => mainFrameUrl };
        page.mainFrame = () => mainFrame;
        await expect(clickAndExpectGoogleAuth(page, {
            click: () => {
                for (const url of nonDestinations) {
                    mainFrameUrl = url;
                    page.emit('framenavigated', mainFrame);
                    expect(page.listenerCount('framenavigated')).toBe(1);
                }
                mainFrameUrl = destination;
                page.emit('framenavigated', mainFrame);
            }
        }, 50)).resolves.toBeNull();
        expect(page.listenerCount('popup')).toBe(0);
        expect(page.listenerCount('framenavigated')).toBe(0);
    });

    it.each(['popup', 'same-tab'])('returns P07 to auth after a %s handoff', async (handoff) => {
        const base = 'http://localhost:4173/app/';
        const auth = `${base}#/auth`;
        const google = 'https://accounts.google.com/o/oauth2/auth';
        let url = auth;
        const page = new EventEmitter();
        const frame = { url: () => url };
        page.url = frame.url;
        page.mainFrame = () => frame;
        page.waitForLoadState = vi.fn(async () => {});
        page.goBack = vi.fn(async () => { url = auth; });
        page.goto = vi.fn(async (next) => { url = next; });
        const popup = {
            url: () => google,
            waitForURL: vi.fn(async (predicate) => { expect(predicate(new URL(google))).toBe(true); }),
            waitForLoadState: vi.fn(async () => {}),
            close: vi.fn(async () => {})
        };
        page.getByRole = () => ({
            click: () => {
                if (handoff === 'popup') page.emit('popup', popup);
                else {
                    url = google;
                    page.emit('framenavigated', frame);
                }
            }
        });
        const browser = { newContext: async () => ({ newPage: async () => page }) };
        const runtime = await createParentCoverageRuntime(browser, { workflowId: 'P07', actors: ['anonymous'] }, base);
        await runtime.executeStep({ action: 'goto', route: '/auth' });
        const initialFrameListeners = page.listenerCount('framenavigated');
        await runtime.executeStep({
            action: 'clickAndExpectGoogleAuth',
            target: { kind: 'role', role: 'button', name: 'Continue with Google', exact: true }
        });
        await runtime.executeStep({ action: 'expectRoute', route: '/auth' });
        expect(page.url()).toBe(auth);
        expect(popup.close).toHaveBeenCalledTimes(handoff === 'popup' ? 1 : 0);
        expect(page.goBack).toHaveBeenCalledTimes(handoff === 'same-tab' ? 1 : 0);
        expect(page.listenerCount('popup')).toBe(0);
        expect(page.listenerCount('framenavigated')).toBe(initialFrameListeners);
    });

    it('uses the lifecycle identity, run marker and a bounded P27 inverse for pending or accepted access', () => {
        expect(runnerSource).toContain("restoreHouseholdAccess(page, actorCredentials('lifecycle').email, appBaseUrl,");
        expect(runnerSource).toContain("page.reload({ waitUntil: 'domcontentloaded' })), variables.RUN_MARKER);");
        expect(runnerSource).toContain("name: 'Revoke access', exact: true");
        expect(runnerSource).toContain('bounded household restoration target is unavailable or ambiguous');
        expect(runnerSource).toMatch(/Household access revoked\.[\s\S]+await reload\(\)[\s\S]+toBeAttached[\s\S]+expect\(revoke\)\.toHaveCount\(0\)/);
    });

    it('reloads and verifies every generic or control cleanup postcondition', () => {
        expect(runnerSource).toContain('assertCleanupClickPersisted(page, target');
        expect(runnerSource).toContain('assertCleanupGroupPersisted(');
        expect(runnerSource).toContain('cleanupGroupHasStateCommit(step)');
        expect(runnerSource).toContain('pendingCleanupTargets.set(pendingKey, pending)');
        expect(runnerSource).toContain("page.once('dialog', acceptDialog)");
        expect(runnerSource).toMatch(/withControlledNavigation\(page, \(\) => page\.reload[\s\S]+toEqual\(restoration\.state\)/);
    });

    it('resolves an invite only for its exact purpose-bound team and player target', () => {
        const document = {
            fields: {
                type: { stringValue: 'parent_invite' },
                email: { stringValue: 'lifecycle@example.com' },
                relation: { stringValue: 'Parent census team-redemption' },
                teamId: { stringValue: 'redemption-team' },
                playerId: { stringValue: 'redemption-player' },
                code: { stringValue: 'P08-CODE' },
                used: { booleanValue: false },
                expiresAt: { timestampValue: '2026-08-10T00:00:00.000Z' }
            }
        };
        const resolve = (teamId, playerId) => resolveParentCoverageInvite(
            [document],
            'lifecycle@example.com',
            'team-redemption',
            teamId,
            playerId,
            Date.parse('2026-08-02T00:00:00.000Z')
        );

        expect(resolve('redemption-team', 'redemption-player')).toBe(document);
        expect(resolve('signup-team', 'redemption-player')).toBeUndefined();
        expect(resolve('redemption-team', 'signup-player')).toBeUndefined();
        expect(runnerSource).toContain('PARENT_CENSUS_REDEMPTION_TEAM_ID');
        expect(runnerSource).toContain('PARENT_CENSUS_REDEMPTION_PLAYER_ID');
        expect(runnerSource).toContain('redemptionTeamId === variables.TEAM_ID');
    });

});

describe('P32 award verification and download', () => {
    const award = { teamId: 't1', certificateId: 'c1' };
    const origin = 'https://allplays.ai';
    const viewerUrl = origin + '/certificates.html#teamId=t1&certificateId=c1';
    const appBase = origin + '/app/';
    const failure = 'P32 clickAndExpectDownload failed on /parent-tools/certificates';
    const document = (fields = {}, path = 'teams/t1/certificates/c1') => ({
        name: 'projects/demo/databases/(default)/documents/' + path,
        fields: Object.fromEntries(Object.entries({
            title: P32_AWARD_TITLE, playerId: 'p1', status: 'published', ...fields
        }).map(([name, value]) => [name, { stringValue: value }]))
    });

    it('only resolves a unique synthetic title published to the configured team and linked player', () => {
        expect(resolveP32Award([document(), document({ title: 'Another award' })], 't1', 'p1')).toEqual(award);
        for (const documents of [
            [], [document({ status: 'draft' })], [document({ playerId: 'p2' })],
            [document(), document({}, 'teams/t1/certificates/c2')],
            [document({}, 'teams/t2/certificates/c1')]
        ]) {
            expect(() => resolveP32Award(documents, 't1', 'p1')).toThrow(/P32/);
        }
    });

    function download(filename, reason = null) {
        return {
            suggestedFilename: () => filename,
            failure: vi.fn().mockResolvedValue(reason),
            cancel: vi.fn().mockResolvedValue(undefined),
            delete: vi.fn().mockResolvedValue(undefined)
        };
    }

    it('does not expand the P29 calendar download type to PNG', async () => {
        for (const [name, valid] of [['calendar.ics', true], ['calendar.png', false]]) {
            const file = download(name);
            const operation = clickAndExpectDownload({ waitForEvent: async () => file }, { click: async () => {} });
            if (valid) await expect(operation).resolves.toBeUndefined();
            else await expect(operation).rejects.toThrow();
            expect(file.cancel).toHaveBeenCalledOnce();
        }
    });

    // Event-only unit tests cover runtime cleanup after real Playwright locators
    // resolve. The isolated browser test covers the title and control locators.
    it.each([
        ['direct download', viewerUrl, 'award.png', null],
        ['foreign origin', 'https://outside.test/certificates.html#teamId=t1&certificateId=c1', 'award.png', null],
        ['wrong path', viewerUrl.replace('certificates.html', 'other.html'), 'award.png', null],
        ['wrong team', viewerUrl.replace('t1', 't2'), 'award.png', null],
        ['wrong certificate', viewerUrl.replace('c1', 'c2'), 'award.png', null],
        ['duplicate fragment key', viewerUrl + '&certificateId=c1', 'award.png', null],
        ['PDF', viewerUrl, 'award.pdf', null],
        ['failed PNG', viewerUrl, 'award.png', 'download failed'],
        ['export timeout', viewerUrl, '', null],
        ['handoff timeout', '', '', null]
    ])('rejects %s and disposes browser resources', async (kind, url, filename, reason) => {
        const expectable = { assertVisible: async () => {} };
        const opener = new EventEmitter();
        const popup = new EventEmitter();
        const file = download(filename, reason);
        const exportClick = vi.fn(() => { if (filename) popup.emit('download', file); });
        const button = { ...expectable, click: exportClick, and: () => button };
        Object.assign(popup, {
            waitForLoadState: async () => {}, url: () => url,
            close: vi.fn().mockResolvedValue(undefined),
            getByRole: () => button, locator: () => button
        });
        const card = {
            ...expectable, filter: () => card,
            getByRole: () => ({ click: async () => {
                if (kind === 'direct download') opener.emit('download', file);
                else if (url) opener.emit('popup', popup);
            } })
        };
        Object.assign(opener, {
            url: () => appBase + '#/parent-tools/certificates',
            getByText: () => expectable, locator: () => card
        });
        await expect(openP32AwardAndDownload(opener, appBase, award, 20)).rejects.toThrow(failure);
        const clicked = ['PDF', 'failed PNG', 'export timeout'].includes(kind);
        expect(exportClick).toHaveBeenCalledTimes(Number(clicked));
        expect(popup.close).toHaveBeenCalledTimes(Number(!!url && kind !== 'direct download'));
        const hasDownload = kind === 'direct download' || (clicked && !!filename);
        expect(file.cancel).toHaveBeenCalledTimes(Number(hasDownload));
        expect(file.delete).toHaveBeenCalledTimes(Number(hasDownload));
        expect(opener.listenerCount('popup')).toBe(0);
        expect(opener.listenerCount('download')).toBe(0);
        expect(popup.listenerCount('download')).toBe(0);
    });
});
describe('P37 deletion transition', () => {
    const base = 'http://localhost:4173/app';
    const settings = `${base}/#/profile/settings?section=security`;
    const auth = `${base}/#/auth`;
    const marked = `${auth}?deleted=requested&days=30`;
    const button = (name) => ({ kind: 'role', role: 'button', name, exact: true });
    const label = (name) => ({ kind: 'label', name, exact: true });
    const catalog = JSON.parse(readFileSync('tests/parent-census/workflows.json', 'utf8'));
    const contract = validateContract({
        schemaVersion: 'parent-coverage-contract-v1',
        workflowId: 'P37', title: catalog.workflows[36].title, actors: ['lifecycle'],
        viewport: 'mobile', mutatesProduction: true, cleanupRequired: false, lifecycleTransition: true,
        steps: [
            { action: 'login' },
            { action: 'goto', route: '/profile/settings?section=security' },
            { action: 'click', target: button('Delete my account') },
            { action: 'fillActorPassword', target: label('Account password (email sign-in only)') },
            { action: 'fill', target: label('Type DELETE to confirm'), value: 'DELETE' },
            { action: 'click', target: button('Delete account') },
            { action: 'expectVisible', target: { kind: 'role', role: 'heading', name: 'Sign in', exact: true } },
            { action: 'expectRoute', route: '/auth' }
        ],
        cleanupSteps: []
    }, catalog, 'P37');
    const [login, , , , , submit, visible, route] = contract.steps;

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.useRealTimers();
        vi.clearAllMocks();
    });

    async function fixture(options = {}) {
        vi.useFakeTimers();
        vi.stubEnv('PARENT_CENSUS_LIFECYCLE_EMAIL', 'synthetic-login');
        vi.stubEnv('PARENT_CENSUS_LIFECYCLE_PASSWORD', 'synthetic-secret');
        const page = new EventEmitter();
        let url = settings;
        const frame = { url: () => url, parentFrame: () => null };
        page.url = frame.url;
        page.mainFrame = () => frame;
        page.signIn = async () => {
            if (options.loginError) throw options.loginError;
        };
        const navigate = (next) => {
            url = next;
            page.emit('framenavigated', frame);
        };
        page.goto = vi.fn(async (next) => navigate(next));
        page.waitForTimeout = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        page.waitForURL = async (predicate, { timeout }) => {
            if (predicate(new URL(url))) return;
            await new Promise((resolve, reject) => {
                const finish = (error) => {
                    clearTimeout(timer);
                    page.off('framenavigated', check);
                    if (error) reject(error);
                    else resolve();
                };
                const check = () => {
                    try {
                        if (predicate(new URL(url))) finish();
                    } catch (error) {
                        finish(error);
                    }
                };
                const timer = setTimeout(() => finish(new Error('navigation timed out')), timeout);
                page.on('framenavigated', check);
            });
        };
        const abort = (errorText = 'net::ERR_ABORTED') => page.emit('requestfailed', {
            resourceType: () => 'fetch', failure: () => ({ errorText }), url: () => `${base}/request`
        });
        const responseError = () => page.emit('response', {
            request: () => ({ resourceType: () => 'fetch' }), status: () => 503, url: () => `${base}/request`
        });
        const click = vi.fn(async (name) => {
            if (name === 'Delete my account' && options.openerRedirect) navigate(marked);
            if (name !== 'Delete account') return;
            const land = () => {
                if (options.abort) abort(options.abort);
                if (options.httpError) responseError();
                if (options.destination) navigate(options.destination);
            };
            if (options.delay) {
                navigate(auth);
                setTimeout(land, options.delay);
            } else land();
            if (options.clickError) throw new Error('submit rejected');
        });
        const assertVisible = vi.fn(async (name, { timeout }) => {
            expect(name).toBe('Sign in');
            if (options.renderAbort) abort();
            if (options.noHeading) {
                await page.waitForTimeout(timeout);
                throw new Error('heading assertion timed out');
            }
            if (options.duringVisible) navigate(options.duringVisible);
        });
        page.getByRole = (_role, { name }) => ({
            click: () => click(name),
            getAttribute: async () => (name === 'Delete account' ? options.href : null),
            assertVisible: (options) => assertVisible(name, options)
        });
        page.getByLabel = () => ({ fill: async () => {} });
        const browser = { newContext: async () => ({ newPage: async () => page, close: async () => {} }) };
        const runtime = await createParentCoverageRuntime(browser, contract, base);
        const run = (...steps) => {
            const outcome = (async () => {
                for (const step of steps) await runtime.executeStep(step);
            })();
            // Let bounded waits elapse, without unhandled rejections in negative cases.
            outcome.catch(() => {});
            return vi.runAllTimersAsync().then(() => outcome);
        };
        return {
            runtime, run, click, navigate, abort, responseError, assertVisible, page,
            prepare: () => run(...contract.steps.slice(0, 5))
        };
    }

    it.each([[0, 30], [1_200, 45]])('accepts a marked redirect after %i ms', async (delay, days) => {
        const f = await fixture({ delay, destination: `${auth}?deleted=requested&days=${days}`, abort: 'net::ERR_ABORTED', renderAbort: true });
        await f.run(...contract.steps);
        expect(f.click.mock.calls.filter(([name]) => name === 'Delete account')).toHaveLength(1);
        expect(f.assertVisible).toHaveBeenCalledExactlyOnceWith('Sign in', { timeout: 20_000 });
        expect(f.runtime.actors.get('lifecycle').signedIn).toBe(false);
        expect(f.runtime.runtimeIssues()).toEqual([]);
        await expect(f.run(route)).rejects.toThrow();
        f.abort();
        f.responseError();
        f.page.emit('pageerror', new Error('synthetic-secret'));
        expect(f.runtime.runtimeIssues()).toEqual([
            expect.stringMatching(/^network:net::ERR_ABORTED:/),
            expect.stringMatching(/^response:503:/),
            'pageerror:[REDACTED]'
        ]);
    });

    it.each([
        ['different origin', 'http://elsewhere.invalid/app/#/auth?deleted=requested'],
        ['wrong app path', 'http://localhost:4173/other/#/auth?deleted=requested'],
        ['app prefix lookalike', 'http://localhost:4173/app-extra/#/auth?deleted=requested'],
        ['auth path lookalike', `${auth}-extra?deleted=requested`],
        ['document query only', `${base}/?deleted=requested#/auth`],
        ['wrong marker', `${auth}?deleted=completed`],
        ['duplicate marker', `${auth}?deleted=requested&deleted=requested`],
        ['conflicting marker', `${auth}?deleted=requested&deleted=no`],
        ['ordinary auth', auth],
        ['no redirect', settings]
    ])('fails closed on %s', async (_case, destination) => {
        const f = await fixture({ destination });
        await f.prepare();
        await expect(f.run(submit, visible, route)).rejects.toThrow();
        expect(f.assertVisible).not.toHaveBeenCalled();
        await expect(f.run(submit)).rejects.toThrow();
        expect(f.click.mock.calls.filter(([name]) => name === 'Delete account')).toHaveLength(1);
        f.abort();
        expect(f.runtime.runtimeIssues()).toHaveLength(1);
    });

    it.each(['early', 'opener', 'href', 'goto'])('rejects auth before a resolved submit: %s', async (scenario) => {
        const f = await fixture({ openerRedirect: scenario === 'opener', href: scenario === 'href' ? marked : null });
        if (scenario === 'opener') {
            await expect(f.prepare()).rejects.toThrow(/route capability/);
        } else {
            await f.prepare();
            if (scenario === 'early') f.navigate(marked);
            const step = scenario === 'goto' ? { action: 'goto', route: '/auth' } : submit;
            await expect(f.run(step)).rejects.toThrow(/capability/);
        }
        await expect(f.run(route)).rejects.toThrow();
        expect(f.click.mock.calls).not.toContainEqual(['Delete account']);
    });

    it.each(['before heading', 'during heading', 'before final route', 'missing heading'])(
        'requires both visible and route assertions: %s', async (scenario) => {
            const f = await fixture({
                destination: marked,
                duringVisible: scenario === 'during heading' ? auth : '',
                noHeading: scenario === 'missing heading'
            });
            await f.prepare();
            await f.run(submit);
            if (scenario === 'before heading') f.navigate(auth);
            if (scenario === 'before final route') {
                await f.run(visible);
                f.navigate(auth);
                await expect(f.run(route)).rejects.toThrow();
            } else {
                await expect(f.run(visible)).rejects.toThrow();
                await expect(f.run(route)).rejects.toThrow();
            }
            f.abort();
            expect(f.runtime.runtimeIssues()).toHaveLength(1);
        }
    );

    it('only submits once from Security and never arms another actor', async () => {
        const f = await fixture({ destination: marked });
        await expect(f.run(submit)).rejects.toThrow(/signed-in lifecycle actor/);
        await f.prepare();
        f.navigate(`${base}/#/profile/settings?section=general`);
        await expect(f.run(submit)).rejects.toThrow(/on Security/);
        f.navigate(settings);
        await expect(f.run({ ...submit })).rejects.toThrow();
        expect(f.click.mock.calls).not.toContainEqual(['Delete account']);
        await f.run(submit);
        await expect(f.run({ ...route, actor: 'primary' })).rejects.toThrow();
        await f.run(visible, route);
        f.navigate(settings);
        await expect(f.run(submit)).rejects.toThrow(/only once/);
        expect(f.click.mock.calls.filter(([name]) => name === 'Delete account')).toHaveLength(1);
    });

    it('does not grant a terminal exception to cleanup or interaction', async () => {
        const f = await fixture({ destination: marked });
        await f.prepare();
        await f.run(submit);
        await expect(f.runtime.executeStep(visible, 'cleanup')).rejects.toThrow();
        await expect(f.run(contract.steps[4])).rejects.toThrow();
        await f.run(visible, route);
    });

    it.each(['rejected click', 'offline', 'HTTP error'])('preserves failure and diagnostics on %s', async (scenario) => {
        const f = await fixture({
            clickError: scenario === 'rejected click',
            destination: scenario === 'rejected click' ? marked : '',
            abort: scenario === 'offline' ? 'net::ERR_INTERNET_DISCONNECTED' : '',
            httpError: scenario === 'HTTP error'
        });
        await f.prepare();
        await expect(f.run(submit, visible, route)).rejects.toThrow();
        await expect(f.run(route)).rejects.toThrow();
        expect(f.assertVisible).not.toHaveBeenCalled();
        f.abort();
        expect(f.runtime.runtimeIssues()).toHaveLength(scenario === 'rejected click' ? 1 : 2);
    });

    it('keeps login timeouts attributed and sanitized', async () => {
        const f = await fixture({ loginError: new Error('login timed out: synthetic-secret') });
        const error = await f.run(login).catch((failure) => failure);
        expect(signInToApp).toHaveBeenCalledOnce();
        const report = buildParentCoverageOutcome({
            workflowId: 'P37', productAction: login.action,
            productSummary: classifyParentCoverageError(error)
        });
        expect(report).toMatchObject({
            status: 'failed', sourceArea: 'contract/P37/login', summary: 'Product: playwright-timeout'
        });
        expect(buildSanitizedParentCoverageFailureError(report).message).not.toContain('synthetic-secret');
        expect(f.runtime.actors.get('lifecycle').signedIn).toBe(false);
        expect(f.click).not.toHaveBeenCalled();
        f.abort();
        expect(f.runtime.runtimeIssues()).toHaveLength(1);
    });
});


describe('P13 profile photo persistence', () => {
    const base = 'http://localhost:4173/app/';
    const settings = base + '#/profile/settings';
    const remove = { kind: 'role', role: 'button', name: 'Remove', exact: true };
    const save = { kind: 'role', role: 'button', name: 'Save profile', exact: true };
    const upload = {
        action: 'uploadSyntheticImage', target: { kind: 'label', name: 'Choose photo', exact: true },
        mutationId: 'photo', commitMutation: true
    };
    const hidden = { action: 'expectHidden', target: remove };
    const visible = { action: 'expectVisible', target: remove };
    const commit = { action: 'click', target: save, mutationId: 'photo' };
    const cleanup = [{ action: 'click', target: remove, mutationId: 'photo' }, commit];

    async function fixture({ existing = false, failsToPersist = '', fleeting = false, saveFails = '' } = {}) {
        const events = [];
        const page = Object.assign(new EventEmitter(), { url: () => settings });
        let persisted = existing;
        let hydrated = false;
        let preview = false;
        let previewPending = false;
        let savePending = false;
        let saved = false;
        const banner = { nodeName: 'SPAN', textContent: 'Profile saved.' };
        const form = { querySelectorAll: () => saved ? [banner] : [] };
        let notifySave;
        let observer;
        const finishSave = () => {
            if (!savePending) throw new Error('missing fresh save');
            savePending = false;
            events.push('save finished');
            const phase = preview ? 'upload' : 'cleanup';
            if (saveFails === phase) return;
            if (failsToPersist !== phase) persisted = preview;
            saved = !fleeting;
            notifySave?.([{ addedNodes: [banner] }]);
        };
        page.waitForFunction = async (read, handle) => {
            expect(handle).toBe(observer);
            if (savePending) finishSave();
            if (!await handle.evaluate(read)) throw new Error('missing fresh save');
            return { dispose: async () => {} };
        };
        page.getByLabel = (name, options) => {
            expect([name, options]).toEqual(['Choose photo', { exact: true }]);
            return {
                async assertEnabled() {
                    if (!hydrated) {
                        hydrated = true;
                        preview = persisted;
                        events.push('hydrate');
                    }
                },
                async setInputFiles() {
                    events.push('upload');
                    previewPending = true;
                }
            };
        };
        page.getByRole = (_role, { name }) => ({
            getAttribute: async () => null,
            count: async () => Number(preview),
            async evaluateHandle(install) {
                expect(name).toBe('Save profile');
                vi.stubGlobal('MutationObserver', class {
                    constructor(callback) { this.callback = callback; }
                    observe(target) {
                        expect(target).toBe(form);
                        notifySave = this.callback;
                    }
                    disconnect() { notifySave = undefined; }
                });
                try {
                    const state = install({ closest: () => form });
                    observer = { evaluate: async (read) => read(state), dispose: async () => {} };
                    return observer;
                } finally {
                    vi.unstubAllGlobals();
                }
            },
            async assertVisible() {
                if (previewPending) {
                    preview = true;
                    previewPending = false;
                    events.push('preview');
                }
                if (!preview) throw new Error('no photo after reload');
            },
            async assertHidden() {
                if (preview) throw new Error('photo still present after reload');
            },
            async click() {
                if (name === 'Remove') {
                    events.push('remove');
                    preview = false;
                    saved = false;
                } else {
                    events.push('save');
                    savePending = true;
                    if (fleeting || saveFails) finishSave();
                }
            }
        });
        page.getByText = (text, options) => {
            expect([text, options]).toEqual(['Profile saved.', { exact: true }]);
            return {
                async assertHidden() {
                    if (saved) throw new Error('stale save confirmation');
                },
                async assertVisible() {
                    if (savePending) finishSave();
                    if (!saved) throw new Error('missing fresh save');
                }
            };
        };
        page.reload = async () => {
            if (savePending) throw new Error('reloaded before save finished');
            events.push('reload');
            hydrated = preview = saved = false;
        };
        const browser = { newContext: async () => ({ newPage: async () => page, close: async () => {} }) };
        const contract = {
            workflowId: 'P13', actors: ['primary'],
            steps: [hidden, upload, commit, visible], cleanupSteps: cleanup
        };
        const runtime = await createParentCoverageRuntime(browser, contract, base);
        return {
            events,
            run: async () => {
                for (const step of contract.steps) await runtime.executeStep(step);
            },
            cleanup: () => executeParentCoverageCleanup(runtime, cleanup),
            persisted: () => persisted
        };
    }

    it('does not upload or remove an existing photo revealed by delayed hydration', async () => {
        const f = await fixture({ existing: true });
        await expect(f.run()).rejects.toThrow(/initially empty/);
        expect(await f.cleanup()).toEqual([]);
        expect(f.events).toEqual(['hydrate']);
        expect(f.persisted()).toBe(true);
    });

    it('waits for preview and both saves, then verifies both persisted states after hydration', async () => {
        const f = await fixture();
        await f.run();
        expect(f.persisted()).toBe(true);
        expect(await f.cleanup()).toEqual([]);
        expect(f.persisted()).toBe(false);
        expect(f.events).toEqual([
            'hydrate', 'upload', 'preview', 'save', 'save finished', 'reload', 'hydrate',
            'remove', 'save', 'save finished', 'reload', 'hydrate'
        ]);
    });

    it('verifies both persisted states even if save confirmations disappear before polling', async () => {
        const f = await fixture({ fleeting: true });
        await f.run();
        expect(f.persisted()).toBe(true);
        expect(await f.cleanup()).toEqual([]);
        expect(f.persisted()).toBe(false);
        expect(f.events.filter(event => event === 'reload')).toHaveLength(2);
    });

    it('does not reload or report success when the upload save actually fails', async () => {
        const f = await fixture({ saveFails: 'upload' });
        await expect(f.run()).rejects.toThrow(/missing fresh save/);
        expect(f.events).not.toContain('reload');
        expect(f.persisted()).toBe(false);
    });

    it('reports a failed cleanup save even though Remove hid the preview', async () => {
        const f = await fixture({ saveFails: 'cleanup' });
        await f.run();
        expect(await f.cleanup()).toEqual([
            expect.objectContaining({ error: expect.objectContaining({ message: 'missing fresh save' }) })
        ]);
        expect(f.events.filter(event => event === 'reload')).toHaveLength(1);
        expect(f.persisted()).toBe(true);
    });

    it('rejects successful upload status without persisted photo', async () => {
        await expect((await fixture({ failsToPersist: 'upload' })).run()).rejects.toThrow(/no photo after reload/);
    });

    it('rejects successful cleanup status when the photo returns after hydration', async () => {
        const f = await fixture({ failsToPersist: 'cleanup' });
        await f.run();
        expect(await f.cleanup()).toEqual([
            expect.objectContaining({ error: expect.objectContaining({ message: 'photo still present after reload' }) })
        ]);
    });
});

it('blocks P22 at setup before opening a browser context or signing in', async () => {
    const browser = { newContext: vi.fn() };
    signInToApp.mockClear();
    const result = createParentCoverageRuntime(browser, { workflowId: 'P22' }, 'https://fixture.invalid/app/');
    await expect(result).rejects.toThrow(/P22 QA fixture.*attempt-bound cleanup/);
    expect(classifyParentCoverageError(await result.catch((error) => error))).toBe('fixture-setup-failed');
    expect(browser.newContext).not.toHaveBeenCalled();
    expect(signInToApp).not.toHaveBeenCalled();
});

it.each([
    ['missing fixture', '', '', '', {}],
    ['partial fixture', 'qa-team', '', 'qa-run', {}],
    ['extra child', 'qa-team', 'qa-player', 'qa-run', { children: ['qa-player', 'other-player'] }],
    ['wrong owner', 'qa-team', 'qa-player', 'qa-run', { owner: 'other-owner' }],
    ['duplicate marker', 'qa-team', 'qa-player', 'qa-run', { existingMarkers: ['qa-run'] }],
    ['plausible configured IDs', 'qa-team', 'qa-player', 'qa-run', {}]
])('blocks P28 at setup with %s', async (_case, teamId, playerId, marker, untrustedFixture) => {
    vi.stubEnv('PARENT_CENSUS_TEAM_ID', teamId);
    vi.stubEnv('PARENT_CENSUS_PLAYER_ID', playerId);
    vi.stubEnv('PARENT_CENSUS_RUN_MARKER', marker);
    const browser = { newContext: vi.fn(() => { throw new Error('unexpected browser context'); }) };
    const fetch = vi.fn(() => { throw new Error('unexpected network request'); });
    vi.stubGlobal('fetch', fetch);
    signInToApp.mockClear();
    try {
        const result = createParentCoverageRuntime(browser, {
            workflowId: 'P28', actors: ['primary', 'anonymous'], cleanupRequired: true,
            steps: [], cleanupSteps: [], untrustedFixture
        }, 'https://fixture.invalid/app/');
        await expect(result).rejects.toThrow(/P28 QA fixture.*attempt-bound cleanup/);
        const setupSummary = classifyParentCoverageError(await result.catch((error) => error));
        expect(setupSummary).toBe('fixture-setup-failed');
        expect(buildParentCoverageOutcome({ workflowId: 'P28', setupSummary, cleanupRequired: true }))
            .toMatchObject({ status: 'failed', phase: 'setup', failureClass: 'fixture-setup', cleanup: 'not-started' });
        expect(browser.newContext).not.toHaveBeenCalled();
        expect(signInToApp).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    } finally {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    }
});
