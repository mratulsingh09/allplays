import { randomUUID } from 'node:crypto';
import { createRideRunner } from './parent-coverage-ride.js';
import { expect } from '@playwright/test';
import {
    assertParentCoverageStepCapability,
    interpolateTemplate,
    interpolateTextTemplate,
    redactParentCoverageValue,
    workflowRouteAllowed
} from '../../../scripts/parent-coverage-contract.mjs';
import {
    buildAppSmokeUrl,
    collectAppRuntimeIssues,
    signInToApp
} from './app-auth.js';
import {
    createFirebaseRestSession,
    findFirestoreDocumentsByStringField,
    findFirestoreDocumentsByStringFields,
    getFirestoreDocumentPath,
    getFirestoreStringField
} from './firebase-rest.js';

const actorEnvironment = {
    primary: ['PARENT_CENSUS_PRIMARY_EMAIL', 'PARENT_CENSUS_PRIMARY_PASSWORD'],
    peer: ['PARENT_CENSUS_PEER_EMAIL', 'PARENT_CENSUS_PEER_PASSWORD'],
    lifecycle: ['PARENT_CENSUS_LIFECYCLE_EMAIL', 'PARENT_CENSUS_LIFECYCLE_PASSWORD']
};

export function getParentCoverageVariables() {
    return {
        TEAM_ID: process.env.PARENT_CENSUS_TEAM_ID || '',
        PLAYER_ID: process.env.PARENT_CENSUS_PLAYER_ID || '',
        GAME_ID: process.env.PARENT_CENSUS_GAME_ID || '',
        EVENT_ID: process.env.PARENT_CENSUS_EVENT_ID || '',
        REGISTRATION_FORM_ID: process.env.PARENT_CENSUS_REGISTRATION_FORM_ID || '',
        CONVERSATION_ID: process.env.PARENT_CENSUS_CONVERSATION_ID || '',
        RUN_MARKER: process.env.PARENT_CENSUS_RUN_MARKER || '',
        LIFECYCLE_EMAIL: process.env.PARENT_CENSUS_LIFECYCLE_EMAIL || '',
        LIFECYCLE_SIGNUP_INVITE_CODE: '',
        LIFECYCLE_TEAM_INVITE_CODE: ''
    };
}

export function getParentCoverageSecrets() {
    return [
        process.env.PARENT_CENSUS_PRIMARY_EMAIL,
        process.env.PARENT_CENSUS_PRIMARY_PASSWORD,
        process.env.PARENT_CENSUS_PEER_EMAIL,
        process.env.PARENT_CENSUS_PEER_PASSWORD,
        process.env.PARENT_CENSUS_LIFECYCLE_EMAIL,
        process.env.PARENT_CENSUS_LIFECYCLE_PASSWORD,
        process.env.PARENT_CENSUS_ADMIN_EMAIL,
        process.env.PARENT_CENSUS_ADMIN_PASSWORD
    ].filter(Boolean);
}

export function resolveParentCoverageInvite(documents, recipient, purpose, teamId, playerId, now = Date.now()) {
    return documents.find((document) => {
        const fields = document?.fields || {};
        return getFirestoreStringField(document, 'type') === 'parent_invite' &&
            getFirestoreStringField(document, 'email').toLowerCase() === recipient.toLowerCase() &&
            getFirestoreStringField(document, 'relation') === `Parent census ${purpose}` &&
            getFirestoreStringField(document, 'teamId') === teamId &&
            getFirestoreStringField(document, 'playerId') === playerId &&
            fields.used?.booleanValue !== true &&
            Date.parse(String(fields.expiresAt?.timestampValue || '')) > now;
    });
}

function actorCredentials(actor) {
    const names = actorEnvironment[actor];
    if (!names) throw new Error(`actor ${actor} cannot sign in`);
    const email = String(process.env[names[0]] || '');
    const password = String(process.env[names[1]] || '');
    if (!email || !password) throw new Error(`protected ${actor} credentials are unavailable`);
    return { email, password };
}

function baseLocator(root, descriptor, variables) {
    const name = interpolateTextTemplate(descriptor.name, variables);
    const options = descriptor.exact === undefined ? undefined : { exact: descriptor.exact };
    switch (descriptor.kind) {
    case 'role':
        return root.getByRole(descriptor.role, { name, ...(options || {}) });
    case 'label':
        return root.getByLabel(name, options);
    case 'placeholder':
        return root.getByPlaceholder(name, options);
    case 'text':
        return root.getByText(name, options);
    case 'testId':
        return root.getByTestId(name);
    default:
        throw new Error(`unsupported locator kind ${descriptor.kind}`);
    }
}

async function locatorFor(page, descriptor, variables, scope = '') {
    if (!scope) return baseLocator(page, descriptor, variables);
    const scopeText = interpolateTextTemplate(scope, variables);
    const anchors = page.getByText(scopeText, { exact: true });
    await expect(anchors).toHaveCount(1, { timeout: 20_000 });
    const anchor = anchors;
    await expect(anchor).toBeVisible({ timeout: 20_000 });
    const container = anchor.locator(
        'xpath=ancestor-or-self::*[self::article or self::li or self::tr or @role="row" or @role="listitem" or @data-testid][1]'
    );
    if (await container.count() !== 1) {
        throw new Error('run-scoped mutation container is unavailable');
    }
    return baseLocator(container, descriptor, variables);
}

function assertProtectedApp(current, allowed, exactPath = false) {
    if (current.origin !== allowed.origin || (exactPath
        ? current.pathname !== allowed.pathname
        : !current.pathname.startsWith(allowed.pathname))) {
        throw new Error('contract attempted to leave the protected AllPlays app origin');
    }
}

async function assertAllowedPage(page, appBaseUrl, workflowId = '') {
    const current = new URL(page.url());
    assertProtectedApp(current, new URL(appBaseUrl));
    if (workflowId) {
        const route = current.hash.startsWith('#') ? current.hash.slice(1) : '/';
        if (!workflowRouteAllowed(workflowId, route || '/', true)) {
            throw new Error(`contract navigation left the trusted ${workflowId} route capability`);
        }
    }
}

function p37Route(current, appBaseUrl) {
    assertProtectedApp(current, new URL(buildAppSmokeUrl(appBaseUrl)), true);
    const [path, ...query] = current.hash.slice(1).split('?');
    return { path, params: new URLSearchParams(query.join('?')) };
}

function p37DeletionRedirect(current, appBaseUrl, pending = false) {
    const { path, params } = p37Route(current, appBaseUrl);
    const markers = params.getAll('deleted');
    if (path === '/auth' && markers.length === 1 && markers[0] === 'requested') return true;
    if (pending && (path === '/profile/settings' || (path === '/auth' && !markers.length))) return false;
    throw new Error('P37 navigation did not reach the marked deletion sign-in route');
}

async function assertClickNavigationAllowed(target, page, appBaseUrl, workflowId) {
    const href = await target.getAttribute('href');
    if (!href) return;
    const destination = new URL(href, page.url());
    const allowed = new URL(appBaseUrl);
    if (destination.origin !== allowed.origin || !destination.pathname.startsWith(allowed.pathname)) {
        throw new Error('contract click target leaves the protected AllPlays app origin');
    }
    const route = destination.hash.startsWith('#') ? destination.hash.slice(1) : '/';
    if (!workflowRouteAllowed(workflowId, route || '/', true)) {
        throw new Error(`contract click target leaves the trusted ${workflowId} route capability`);
    }
}

function makeSyntheticImage(runMarker, workflowId) {
    return {
        name: `${runMarker}.png`,
        mimeType: 'image/png',
        buffer: Buffer.from(
            // The P13 preview and P33 upload need a decodable PNG, as in the profile emulator smoke.
            ['P13', 'P33'].includes(workflowId)
                ? 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOQrJgGAAHVASijfq9bAAAAAElFTkSuQmCC'
                : 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nMcAAAAASUVORK5CYII=',
            'base64'
        )
    };
}

async function makeSyntheticDocument(runMarker) {
    return {
        name: `${runMarker}.pdf`,
        mimeType: 'application/pdf',
        buffer: Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n')
    };
}

export async function executeParentCoverageCleanup(runtime, cleanupSteps) {
    const failures = [];
    const issueCountBeforeCleanup = typeof runtime.runtimeIssues === 'function'
        ? runtime.runtimeIssues().length
        : 0;
    for (const step of cleanupSteps) {
        if (step.mutationId && !runtime.shouldExecuteCleanup(step)) continue;
        try {
            await runtime.executeStep(step, 'cleanup');
        } catch (error) {
            failures.push({ action: step.action, error });
        }
    }
    if (typeof runtime.runtimeIssues === 'function') {
        const newRuntimeIssues = runtime.runtimeIssues().slice(issueCountBeforeCleanup);
        if (newRuntimeIssues.length) {
            failures.push({
                action: 'cleanup-runtime',
                error: new Error('application runtime issue occurred during cleanup')
            });
        }
    }
    return failures;
}

export function createParentCoverageMutationTracker() {
    const completedMutationIds = new Set();
    return {
        record(step, phase = 'execution') {
            if (phase === 'execution' && step.mutationId && step.commitMutation === true) {
                completedMutationIds.add(step.mutationId);
            }
        },
        shouldExecute(step) {
            return !step.mutationId || completedMutationIds.has(step.mutationId);
        }
    };
}

export async function clickAndExpectGoogleAuth(page, target, timeout = 20_000) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error, popup = null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            page.off('popup', onPopup);
            page.off('framenavigated', onFrameNavigated);
            if (error) reject(error);
            else resolve(popup);
        };
        const isGoogleAuthDestination = (url) => {
            try {
                const destination = new URL(url);
                return destination.protocol === 'https:'
                    && destination.hostname === 'accounts.google.com'
                    && !destination.port;
            } catch {
                return false;
            }
        };
        const onPopup = (popup) => {
            popup.waitForURL(isGoogleAuthDestination, { timeout })
                .then(() => finish(null, popup))
                .catch((error) => finish(error));
        };
        const onFrameNavigated = (frame) => {
            if (frame !== page.mainFrame()) return;
            if (isGoogleAuthDestination(frame.url())) finish(null);
        };
        const timer = setTimeout(() => finish(new Error('Google sign-in handoff timed out')), timeout);
        page.on('popup', onPopup);
        page.on('framenavigated', onFrameNavigated);
        Promise.resolve(target.click()).catch((error) => finish(error));
    });
}

export const P32_AWARD_TITLE = 'AllPlays QA Parent Census Award';

export function resolveP32Award(documents, teamId, playerId) {
    const awards = documents.filter((doc) => getFirestoreStringField(doc, 'title') === P32_AWARD_TITLE);
    if (awards.length !== 1 || getFirestoreStringField(awards[0], 'status') !== 'published' ||
        getFirestoreStringField(awards[0], 'playerId') !== playerId) {
        throw new Error('P32 requires one published synthetic award for the linked fixture player');
    }
    const [collection, ownerTeam, subcollection, certificateId, ...rest] = getFirestoreDocumentPath(awards[0]).split('/');
    if (collection !== 'teams' || ownerTeam !== teamId || subcollection !== 'certificates' ||
        !certificateId || rest.length) {
        throw new Error('P32 award is outside the protected fixture team');
    }
    return { teamId, certificateId };
}

export async function queryP32Award(session, teamId, playerId, fetchImpl) {
    if (!teamId || !playerId || teamId.includes('/') || playerId.includes('/')) throw new Error('P32 fixture identity is incomplete');
    // Include both constraints on the server: Firestore rules authorize this query
    // only for published awards of a player linked to the signed-in parent.
    const documents = await findFirestoreDocumentsByStringFields(session, 'teams/' + teamId + '/certificates', {
        playerId,
        status: 'published'
    }, { matchAllOnServer: true, fetchImpl });
    return resolveP32Award(documents, teamId, playerId);
}

async function auditP32Award(appBaseUrl, teamId, playerId) {
    try {
        const session = await createFirebaseRestSession({ appBaseUrl, ...actorCredentials('primary') });
        return await queryP32Award(session, teamId, playerId);
    } catch {
        throw new Error('P32 synthetic award fixture is missing, ambiguous or not readable by the linked parent');
    }
}

export async function clickAndExpectDownload(page, target) {
    const downloadPromise = page.waitForEvent('download', { timeout: 20_000 });
    await target.click();
    const download = await downloadPromise;
    try {
        expect(download.suggestedFilename()).toMatch(/\.(?:ics|pdf)$/i);
    } finally {
        await download.cancel().catch(() => {});
    }
}

function p32ViewerMatches(rawUrl, origin, { teamId, certificateId }) {
    const url = new URL(rawUrl);
    const params = new URLSearchParams(url.hash.slice(1));
    return url.origin === origin && !url.username && !url.password &&
        url.pathname === '/certificates.html' && !url.search &&
        [...params].length === 2 &&
        params.get('teamId') === teamId && params.get('certificateId') === certificateId;
}

async function withP32Timeout(operation, timeout) {
    let timer;
    try {
        return await Promise.race([
            operation,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('P32 browser event timed out')), timeout);
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

export async function openP32AwardAndDownload(page, appBaseUrl, award, timeout = 20_000) {
    const origin = new URL(appBaseUrl).origin;
    const popups = [];
    const openerDownloads = [];
    const viewerDownloads = [];
    let signalHandoff, signalExport;
    const handoff = new Promise((resolve) => { signalHandoff = resolve; });
    const exported = new Promise((resolve) => { signalExport = resolve; });
    const onPopup = (popup) => { popups.push(popup); signalHandoff(); };
    const onOpenerDownload = (download) => { openerDownloads.push(download); signalHandoff(); };
    const onViewerDownload = (download) => { viewerDownloads.push(download); signalExport(download); };
    let viewer;
    try {
        if (!award?.teamId || !award?.certificateId) throw new Error('P32 fixture was not audited');
        await assertAllowedPage(page, appBaseUrl, 'P32');
        if (new URL(page.url()).hash !== '#/parent-tools/certificates') {
            throw new Error('P32 must begin export on the bare parent awards route');
        }
        const title = page.getByText(P32_AWARD_TITLE, { exact: true });
        const card = page.locator('section').filter({ has: title });
        const open = card.getByRole('button', { name: 'Open', exact: true });
        await expect(title).toHaveCount(1, { timeout });
        await expect(card).toHaveCount(1, { timeout });
        await expect(title).toBeVisible({ timeout });

        page.on('popup', onPopup);
        page.on('download', onOpenerDownload);
        // Await the click itself too, so we do not detach handlers while a click
        // that can still produce a popup or download is in flight.
        await open.click({ timeout });
        await withP32Timeout(handoff, timeout);
        if (popups.length !== 1 || openerDownloads.length) throw new Error('P32 requires one viewer popup');
        [viewer] = popups;
        if (viewer.url() === 'about:blank') {
            await viewer.waitForURL((url) => url.href !== 'about:blank', { waitUntil: 'domcontentloaded', timeout });
        } else {
            await viewer.waitForLoadState('domcontentloaded', { timeout });
        }
        if (!p32ViewerMatches(viewer.url(), origin, award)) throw new Error('P32 viewer did not match the audited award');

        viewer.on('download', onViewerDownload);
        const png = viewer.getByRole('button', { name: 'PNG', exact: true }).and(viewer.locator('#cert-parent-png-btn'));
        await expect(png).toBeVisible({ timeout });
        if (!p32ViewerMatches(viewer.url(), origin, award)) throw new Error('P32 viewer changed before export');
        await png.click({ timeout });
        const download = await withP32Timeout(exported, timeout);
        if (!/\.png$/i.test(download.suggestedFilename()) ||
            await withP32Timeout(download.failure(), timeout) !== null ||
            viewerDownloads.length !== 1 || popups.length !== 1 || openerDownloads.length ||
            !p32ViewerMatches(viewer.url(), origin, award)) {
            throw new Error('P32 did not complete one PNG download from the audited viewer');
        }
        await assertAllowedPage(page, appBaseUrl, 'P32');
    } catch {
        // Never include Playwright messages with DOM, URL, fixture IDs or filenames.
        throw new Error('P32 clickAndExpectDownload failed on /parent-tools/certificates');
    } finally {
        page.off('popup', onPopup);
        page.off('download', onOpenerDownload);
        viewer?.off('download', onViewerDownload);
        await Promise.all([...openerDownloads, ...viewerDownloads].map(async (download) => {
            await download.cancel().catch(() => {});
            await download.delete().catch(() => {});
        }));
        await Promise.all(popups.map((popup) => popup.close().catch(() => {})));
    }
}

export async function restoreHouseholdAccess(page, email, appBaseUrl, reload, runMarker) {
    const marker = runMarker?.trim();
    if (!marker) throw new Error('run-scoped household restoration marker is unavailable');
    const escapedMarker = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const relation = page.getByText(new RegExp(`^${escapedMarker}\\s+for\\s+`, 'i'));
    await assertAllowedPage(page, appBaseUrl, 'P27');
    const household = page.locator('section').filter({
        has: page.getByRole('heading', {
            name: /^(Active household access|Pending parent & caregiver invites)$/
        })
    });
    const revoke = household.locator('.rounded-xl').filter({
        has: page.getByText(email, { exact: true })
    }).filter({ has: relation }).getByRole('button', { name: /^Revoke .+ access to .+$/ }).filter({ visible: true });
    // Count actual controls, not email occurrences: a linked contact may have
    // the same email, and two matching revoke controls must remain ambiguous.
    await expect(revoke, 'bounded household restoration target is unavailable or ambiguous')
        .toHaveCount(1, { timeout: 20_000 });
    await revoke.click();
    const dialog = page.getByRole('dialog', { name: 'Revoke household access?', exact: true });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Revoke access', exact: true }).click();
    await expect(page.getByText('Household access revoked.', { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(revoke).toHaveCount(0);

    await reload();
    await assertAllowedPage(page, appBaseUrl, 'P27');
    // A real linked-player option proves the household model loaded; the UI
    // also renders empty membership lists before loading or on load failure.
    const linkedPlayer = page.getByRole('combobox', { name: 'Linked player', exact: true });
    await expect(linkedPlayer.locator('option[value*="::"]').first()).toBeAttached({ timeout: 20_000 });
    await expect(revoke).toHaveCount(0);
}

export async function createParentCoverageRuntime(browser, contract, appBaseUrl) {
    const actors = new Map();
    const rememberedControls = new Map();
    const pendingControlRestorations = new Map();
    const pendingCleanupTargets = new Map();
    const mutationTracker = createParentCoverageMutationTracker();
    const variables = getParentCoverageVariables();
    if (contract.workflowId === 'P33') {
        if (!/^allplays-parent-qa-[0-9]+$/.test(variables.RUN_MARKER)) throw new Error('P33 run marker unavailable');
        // GitHub reruns reuse the run ID, so each upload needs its own marker.
        variables.RUN_MARKER += `-${randomUUID()}`;
    }
    const secrets = getParentCoverageSecrets();
    const p32Award = contract.workflowId === 'P32'
        ? await auditP32Award(appBaseUrl, variables.TEAM_ID, variables.PLAYER_ID)
        : null;
    const controlledNavigationDepth = new WeakMap();
    const controlledLifecycleClickWorkflows = new Set(['P02', 'P08', 'P37']);

    const ride = contract.workflowId === 'P21'
        ? createRideRunner(contract, variables, appBaseUrl, (page) =>
            withControlledNavigation(page, () => page.reload({ waitUntil: 'domcontentloaded', timeout: 20_000 })))
        : null;

    async function withControlledNavigation(page, operation) {
        controlledNavigationDepth.set(page, (controlledNavigationDepth.get(page) || 0) + 1);
        try {
            return await operation();
        } finally {
            const nextDepth = (controlledNavigationDepth.get(page) || 1) - 1;
            controlledNavigationDepth.set(page, Math.max(0, nextDepth));
        }
    }
    if (/\{LIFECYCLE_(?:SIGNUP|TEAM)_INVITE_CODE\}/.test(JSON.stringify(contract))) {
        const adminEmail = String(process.env.PARENT_CENSUS_ADMIN_EMAIL || '');
        const adminPassword = String(process.env.PARENT_CENSUS_ADMIN_PASSWORD || '');
        if (!adminEmail || !adminPassword) throw new Error('protected parent census admin credentials are unavailable');
        const session = await createFirebaseRestSession({ appBaseUrl, email: adminEmail, password: adminPassword });
        const documents = await findFirestoreDocumentsByStringField(
            session,
            'accessCodes',
            'generatedBy',
            session.localId
        );
        const recipient = actorCredentials('lifecycle').email.toLowerCase();
        const redemptionTeamId = String(process.env.PARENT_CENSUS_REDEMPTION_TEAM_ID || '');
        const redemptionPlayerId = String(process.env.PARENT_CENSUS_REDEMPTION_PLAYER_ID || '');
        if (!redemptionTeamId || !redemptionPlayerId || redemptionTeamId === variables.TEAM_ID) {
            throw new Error('protected team-redemption invite target is unavailable or not independent');
        }
        variables.LIFECYCLE_SIGNUP_INVITE_CODE = getFirestoreStringField(resolveParentCoverageInvite(
            documents,
            recipient,
            'signup',
            variables.TEAM_ID,
            variables.PLAYER_ID
        ), 'code');
        variables.LIFECYCLE_TEAM_INVITE_CODE = getFirestoreStringField(resolveParentCoverageInvite(
            documents,
            recipient,
            'team-redemption',
            redemptionTeamId,
            redemptionPlayerId
        ), 'code');
        if (
            JSON.stringify(contract).includes('{LIFECYCLE_SIGNUP_INVITE_CODE}') && !variables.LIFECYCLE_SIGNUP_INVITE_CODE ||
            JSON.stringify(contract).includes('{LIFECYCLE_TEAM_INVITE_CODE}') && !variables.LIFECYCLE_TEAM_INVITE_CODE
        ) throw new Error('protected purpose-bound lifecycle parent invite is unavailable');
    }

    async function actorRuntime(actor) {
        if (actors.has(actor)) return actors.get(actor);
        const viewport = contract.viewport === 'mobile'
            ? { width: 390, height: 844 }
            : { width: 1280, height: 720 };
        const context = await browser.newContext({ serviceWorkers: 'block', viewport });
        const page = await context.newPage();
        const runtime = {
            context,
            page,
            signedIn: false
        };
        runtime.issues = collectAppRuntimeIssues(page, secrets, {
            includeApiFailures: true,
            isControlledNavigation: () => {
                if ((controlledNavigationDepth.get(page) || 0) > 0) return true;
                // Signing out can abort in-flight requests after the hash changes,
                // while the destination is still rendering.
                if (!runtime.p37RenderDeadline || Date.now() >= runtime.p37RenderDeadline) return false;
                try {
                    return p37DeletionRedirect(new URL(page.url()), appBaseUrl);
                } catch {
                    return false;
                }
            }
        });
        actors.set(actor, runtime);
        return runtime;
    }

    async function readControlState(target) {
        return target.evaluate((element) => {
            const input = /** @type {HTMLInputElement} */ (element);
            if (input.type === 'checkbox') return { kind: 'checked', value: input.checked };
            if (input.type === 'radio') throw new Error('radio controls cannot be restored safely');
            if (element.tagName === 'SELECT') return { kind: 'select', value: input.value };
            return { kind: 'value', value: input.value };
        });
    }

    async function clickCleanupTarget(page, target) {
        const acceptDialog = (dialog) => dialog.accept().catch(() => {});
        page.once('dialog', acceptDialog);
        try {
            await target.click();
        } finally {
            page.off('dialog', acceptDialog);
        }
    }

    async function assertCleanupClickPersisted(page, target, workflowId) {
        await expect(target).toBeHidden({ timeout: 20_000 });
        await withControlledNavigation(page, () => page.reload({ waitUntil: 'domcontentloaded' }));
        await assertAllowedPage(page, appBaseUrl, workflowId);
        await expect(target).toBeHidden({ timeout: 20_000 });
    }

    async function countVisibleRestorationTargets(page, email, names) {
        const anchors = page.getByText(email, { exact: true });
        const count = await anchors.count();
        if (count === 0) return 0;
        if (count !== 1) throw new Error('bounded restoration subject is ambiguous');
        const container = anchors.locator(
            'xpath=ancestor-or-self::*[self::article or self::li or self::tr or @role="row" or @role="listitem" or @data-testid][1]'
        );
        await expect(container).toHaveCount(1, { timeout: 20_000 });
        let visible = 0;
        for (const name of names) {
            const candidate = container.getByRole('button', { name, exact: true });
            if (await candidate.count() === 1 && await candidate.isVisible()) visible += 1;
        }
        return visible;
    }

    async function assertRelationshipRestored(page, email, names, workflowId) {
        await expect.poll(
            () => countVisibleRestorationTargets(page, email, names),
            { timeout: 20_000 }
        ).toBe(0);
        await withControlledNavigation(page, () => page.reload({ waitUntil: 'domcontentloaded' }));
        await assertAllowedPage(page, appBaseUrl, workflowId);
        await expect.poll(
            () => countVisibleRestorationTargets(page, email, names),
            { timeout: 20_000 }
        ).toBe(0);
    }

    function cleanupGroupHasStateCommit(step) {
        return contract.cleanupSteps.some((candidate) =>
            candidate.mutationId === step.mutationId &&
            candidate.action === 'click' &&
            /^(?:save|save changes|save profile|update profile|update rsvp|submit)$/i.test(String(candidate.target?.name || ''))
        );
    }

    async function assertCleanupGroupPersisted(page, actor, mutationId, workflowId) {
        const key = `${actor}:${mutationId}`;
        const pendingControls = pendingControlRestorations.get(key) || [];
        const pendingTargets = pendingCleanupTargets.get(key) || [];
        if (!pendingControls.length && !pendingTargets.length) return false;
        await withControlledNavigation(page, () => page.reload({ waitUntil: 'domcontentloaded' }));
        await assertAllowedPage(page, appBaseUrl, workflowId);
        for (const restoration of pendingControls) {
            const restoredTarget = await locatorFor(page, restoration.target, variables, restoration.scope);
            await expect(restoredTarget).toHaveCount(1, { timeout: 20_000 });
            await expect.poll(
                () => readControlState(restoredTarget),
                { timeout: 20_000 }
            ).toEqual(restoration.state);
        }
        for (const restoredTarget of pendingTargets) {
            await expect(restoredTarget).toBeHidden({ timeout: 20_000 });
        }
        pendingControlRestorations.delete(key);
        pendingCleanupTargets.delete(key);
        return true;
    }

    async function hydratedProfilePhoto(page) {
        const current = new URL(page.url());
        assertProtectedApp(current, new URL(buildAppSmokeUrl(appBaseUrl)), true);
        if (current.hash !== '#/profile/settings') {
            throw new Error('P13 photo controls require the Profile settings route');
        }
        const input = page.getByLabel('Choose photo', { exact: true });
        await expect(input).toBeEnabled({ timeout: 20_000 });
        if (page.url() !== current.href) throw new Error('P13 left Profile settings during hydration');
        return page.getByRole('button', { name: 'Remove', exact: true });
    }

    async function saveAndVerifyProfilePhoto(page, target, removing) {
        const saved = page.getByText('Profile saved.', { exact: true });
        // Changing the photo clears the previous save status. Do not reuse it.
        await expect(saved).toBeHidden({ timeout: 20_000 });
        // Auth refresh can clear the confirmation before Playwright's next poll.
        // Latch it in the form before clicking; reload still proves persistence.
        const confirmation = await target.evaluateHandle((button) => {
            const form = button.closest('form');
            if (!form) throw new Error('P13 Save profile must belong to a form');
            const state = { seen: false, stop: () => observer.disconnect() };
            const isConfirmation = (node) => node.nodeName === 'SPAN' && node.textContent === 'Profile saved.';
            const observer = new MutationObserver((records) => {
                if ([...form.querySelectorAll('span')].some(isConfirmation) ||
                    records.some(record => [...record.addedNodes].some(isConfirmation))) {
                    state.seen = true;
                    observer.disconnect();
                }
            });
            observer.observe(form, { childList: true, subtree: true, characterData: true });
            return state;
        });
        try {
            await target.click();
            const seen = await page.waitForFunction(state => state.seen, confirmation, { timeout: 20_000 });
            await seen.dispose();
        } finally {
            await confirmation.evaluate(state => state.stop()).catch(() => {});
            await confirmation.dispose();
        }
        await withControlledNavigation(page, () => page.reload({ waitUntil: 'domcontentloaded' }));
        const remove = await hydratedProfilePhoto(page);
        if (removing) await expect(remove).toBeHidden({ timeout: 20_000 });
        else await expect(remove).toBeVisible({ timeout: 20_000 });
    }

    // The protected fixture supplies a team, not a user-selectable album. Only
    // a complete default album on that team can establish presence or absence.
    async function contributorAlbum(runtime) {
        const { page } = runtime;
        const team = variables.TEAM_ID;
        const root = page.locator('[data-media-team]');
        await expect(root).toBeVisible({ timeout: 20_000 });
        if (!runtime.signedIn || !/^allplays-smoke-[A-Za-z0-9_-]+$/.test(team) ||
            page.url() !== buildAppSmokeUrl(appBaseUrl, `/teams/${team}/media`)) {
            throw new Error('P33 requires the signed-in smoke team media route');
        }
        const album = page.locator(`[data-media-team="${team}"][data-contributor-album="allplays-smoke-p33"]`);
        if (await album.count() !== 1) throw new Error('P33 requires the complete QA contributor album');
        return album;
    }

    async function ownPhoto(runtime) {
        const album = await contributorAlbum(runtime);
        const card = album.locator('article');
        const id = await card.count() === 1 && await card.getAttribute('data-own-photo');
        const name = `${variables.RUN_MARKER}.png`;
        if (!id || !/^[A-Za-z0-9_-]+$/.test(id) || (runtime.photoId && id !== runtime.photoId) ||
            await card.getByText(name, { exact: true }).count() !== 1) {
            throw new Error('P33 cannot identify one owned run photo');
        }
        const target = album.locator(`article[data-own-photo="${id}"] button`)
            .and(album.getByRole('button', { name: `Delete ${name}`, exact: true }));
        if (await target.count() !== 1 || !await target.isVisible()) throw new Error('P33 photo delete control unavailable');
        runtime.photoId = id;
        return target;
    }

    async function cleanupPhoto(runtime, step) {
        const { page } = runtime;
        if (!runtime.photoMutation || runtime.photoMutation !== step.mutationId) {
            throw new Error('P33 cleanup requires its own attempted upload');
        }
        const reload = () => withControlledNavigation(page, () => page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 }));
        if (!runtime.photoId) {
            // A lost acknowledgement may leave the write in flight. Give the
            // card time to arrive, then reconcile against a fresh read.
            const album = await contributorAlbum(runtime);
            await album.locator('article').first().waitFor({ timeout: 20_000 }).catch((error) => {
                if (error.name !== 'TimeoutError') throw error;
            });
            if (await album.locator('article').count()) await ownPhoto(runtime);
        }
        await reload();
        const target = await ownPhoto(runtime);
        await assertClickNavigationAllowed(target, page, appBaseUrl, 'P33');
        let confirmed = false;
        const confirm = async (dialog) => {
            if (dialog.type() !== 'confirm' ||
                dialog.message() !== `Are you sure you want to delete ${variables.RUN_MARKER}.png? This cannot be undone.`) {
                await dialog.dismiss();
                return;
            }
            confirmed = true;
            await dialog.accept();
        };
        page.once('dialog', confirm);
        try {
            await target.click({ timeout: 15_000 });
        } finally {
            page.off('dialog', confirm);
        }
        if (!confirmed) throw new Error('P33 expected photo confirmation unavailable');
        await expect(page.getByText('Media item deleted.', { exact: true })).toBeVisible({ timeout: 20_000 });
        await reload();
        const album = await contributorAlbum(runtime);
        if (await album.locator('article').count()) throw new Error('P33 cleanup did not restore the empty album');
    }

    async function executeStep(step, phase = 'execution') {
        assertParentCoverageStepCapability(contract.workflowId, step, phase, contract.actors[0]);
        const actor = step.actor || contract.actors[0];
        const runtime = await actorRuntime(actor);
        const { page } = runtime;
        const markMutationCompleted = () => {
            mutationTracker.record(step, phase);
        };
        const p37StepIndex = contract.workflowId === 'P37' && phase === 'execution' && actor === 'lifecycle'
            ? contract.steps.indexOf(step)
            : -1;
        const p37Submit = contract.workflowId === 'P37' && step.action === 'click' && /^delete account$/i.test(step.target?.name);
        const p37AuthAssertion = contract.workflowId === 'P37' && step.action === 'expectRoute' &&
            /^\/auth(?:\?|$)/.test(step.route);
        const p37NextAssertion = p37StepIndex >= 0 && p37StepIndex === runtime.p37NextStepIndex;
        const p37VisibleAssertion = p37NextAssertion && runtime.p37Deletion === 'visible' &&
            ['expectVisible', 'expectText'].includes(step.action);
        if (p37AuthAssertion || p37VisibleAssertion) {
            const expected = p37AuthAssertion ? 'route' : 'visible';
            if (!p37NextAssertion || runtime.p37Deletion !== expected) {
                throw new Error('P37 deletion assertions require a completed submit and must run in order');
            }
            // Consume this assertion even if the route or locator check fails.
            runtime.p37Deletion = 'attempted';
            try {
                p37DeletionRedirect(new URL(page.url()), appBaseUrl);
                if (p37VisibleAssertion) {
                    const target = await locatorFor(page, step.target, variables, step.scope);
                    if (step.action === 'expectText') {
                        await expect(target).toContainText(interpolateTextTemplate(step.value, variables), { timeout: 20_000 });
                    } else await expect(target).toBeVisible({ timeout: 20_000 });
                    p37DeletionRedirect(new URL(page.url()), appBaseUrl);
                    runtime.p37Deletion = 'route';
                    runtime.p37NextStepIndex = p37StepIndex + 1;
                }
            } finally {
                runtime.p37RenderDeadline = 0;
            }
            return;
        }
        if (step.action === 'login') {
            const credentials = actorCredentials(actor);
            await withControlledNavigation(page, () => signInToApp(
                page,
                { appBaseUrl, ...credentials, roleLabel: `parent-census-${actor}` }
            ));
            runtime.signedIn = true;
            await assertAllowedPage(page, appBaseUrl);
            return;
        }
        if (step.action === 'goto') {
            await withControlledNavigation(page, () => page.goto(
                buildAppSmokeUrl(appBaseUrl, interpolateTemplate(step.route, variables)),
                { waitUntil: 'domcontentloaded', timeout: 45_000 }
            ));
            await assertAllowedPage(page, appBaseUrl, contract.workflowId);
            return;
        }
        if (step.action === 'reload') {
            await withControlledNavigation(page, () => page.reload({ waitUntil: 'domcontentloaded' }));
            await assertAllowedPage(page, appBaseUrl, contract.workflowId);
            return;
        }
        if (step.action === 'expectRoute') {
            const expectedRoute = interpolateTemplate(step.route, variables);
            await expect.poll(() => new URL(page.url()).hash, { timeout: 20_000 }).toContain(`#${expectedRoute}`);
            return;
        }
        if (step.action === 'redeemRunScopedHouseholdInvite') {
            if (!runtime.signedIn) throw new Error('lifecycle actor must sign in before household invite redemption');
            const source = await actorRuntime(step.option);
            await assertAllowedPage(source.page, appBaseUrl, contract.workflowId);
            const marker = variables.RUN_MARKER;
            if (!marker) throw new Error('run-scoped household invite marker is unavailable');
            const escapedMarker = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const relation = source.page.getByText(new RegExp(`^${escapedMarker}\\s+for\\s+`, 'i'));
            await expect(relation).toHaveCount(1, { timeout: 20_000 });
            const container = relation.locator(
                'xpath=ancestor-or-self::*[self::article or self::li or @role="listitem" or contains(@class,"rounded-xl")][1]'
            );
            await expect(container).toHaveCount(1, { timeout: 20_000 });
            await expect(container.getByText(actorCredentials('lifecycle').email, { exact: true })).toHaveCount(1);
            const inviteText = await container.innerText();
            const inviteCode = inviteText.match(/\bCode\s+([A-HJ-NP-Z2-9]{8})\b/i)?.[1]?.toUpperCase() || '';
            if (!inviteCode) throw new Error('run-scoped household invite code is unavailable');
            await withControlledNavigation(page, async () => {
                await page.goto(buildAppSmokeUrl(
                    appBaseUrl,
                    `/accept-invite?code=${encodeURIComponent(inviteCode)}&type=household`
                ), { waitUntil: 'domcontentloaded', timeout: 45_000 });
                await assertAllowedPage(page, appBaseUrl, contract.workflowId);
                await expect.poll(
                    () => new URL(page.url()).hash,
                    { timeout: 20_000 }
                ).toMatch(/^#\/home(?:\?|$)/);
            });
            markMutationCompleted();
            await assertAllowedPage(page, appBaseUrl, contract.workflowId);
            return;
        }
        if (step.action === 'openRunScopedShareLink') {
            const source = await actorRuntime(step.option);
            await assertAllowedPage(source.page, appBaseUrl, contract.workflowId);
            const marker = variables.RUN_MARKER;
            if (!marker) throw new Error('run-scoped share marker is unavailable');
            const link = source.page.locator('a[href*="#/family/"]')
                .filter({ hasText: marker })
                .first();
            await expect(link).toBeVisible({ timeout: 20_000 });
            const href = await link.getAttribute('href');
            if (!href) throw new Error('run-scoped family share link is unavailable');
            const destination = new URL(href, source.page.url());
            const allowed = new URL(appBaseUrl);
            const route = destination.hash.startsWith('#') ? destination.hash.slice(1) : '/';
            if (
                destination.origin !== allowed.origin ||
                !destination.pathname.startsWith(allowed.pathname) ||
                !workflowRouteAllowed(contract.workflowId, route || '/', true)
            ) {
                throw new Error('run-scoped family share link left the trusted workflow capability');
            }
            await withControlledNavigation(page, () => page.goto(
                destination.toString(),
                { waitUntil: 'domcontentloaded', timeout: 45_000 }
            ));
            await assertAllowedPage(page, appBaseUrl, contract.workflowId);
            return;
        }
        if (step.action === 'logout') {
            await assertAllowedPage(page, appBaseUrl, contract.workflowId);
            await withControlledNavigation(page, async () => {
                await page.getByRole('button', { name: 'Sign out' }).first().click();
                await expect.poll(() => new URL(page.url()).hash, { timeout: 20_000 }).toMatch(/^#\/(?:auth|home)(?:\?|$)/);
            });
            runtime.signedIn = false;
            return;
        }

        await assertAllowedPage(page, appBaseUrl, contract.workflowId);
        if (ride) {
            if (!runtime.signedIn || actor !== 'primary') throw new Error('P21 requires the primary driver');
            await ride.execute(page, step, phase);
            markMutationCompleted();
            return;
        }
        if (step.action === 'restoreFriendship') {
            const peerEmail = actorCredentials('peer').email;
            const restorationNames = ['Cancel request', 'Remove friend'];
            const anchors = page.getByText(peerEmail, { exact: true });
            await expect(anchors).toHaveCount(1, { timeout: 20_000 });
            const container = anchors.locator(
                'xpath=ancestor-or-self::*[self::article or self::li or self::tr or @role="row" or @role="listitem" or @data-testid][1]'
            );
            await expect(container).toHaveCount(1, { timeout: 20_000 });
            const candidates = [
                container.getByRole('button', { name: 'Cancel request', exact: true }),
                container.getByRole('button', { name: 'Remove friend', exact: true })
            ];
            const visible = [];
            for (const candidate of candidates) {
                if (await candidate.count() === 1 && await candidate.isVisible()) visible.push(candidate);
            }
            if (visible.length !== 1) {
                throw new Error('bounded friendship restoration target is unavailable or ambiguous');
            }
            await clickCleanupTarget(page, visible[0]);
            await assertAllowedPage(page, appBaseUrl, contract.workflowId);
            await assertRelationshipRestored(page, peerEmail, restorationNames, contract.workflowId);
            return;
        }
        if (step.action === 'restoreHouseholdAccess') {
            await restoreHouseholdAccess(page, actorCredentials('lifecycle').email, appBaseUrl, () =>
                withControlledNavigation(page, () => page.reload({ waitUntil: 'domcontentloaded' })), variables.RUN_MARKER);
            return;
        }
        if (contract.workflowId === 'P32' && step.action === 'clickAndExpectDownload') {
            if (!runtime.signedIn) throw new Error('P32 requires primary parent sign-in before exporting');
            await openP32AwardAndDownload(page, appBaseUrl, p32Award);
            return;
        }
        if (contract.workflowId === 'P33') {
            if (step.action === 'click') return cleanupPhoto(runtime, step);
            if (step.action === 'uploadSyntheticImage') {
                const album = await contributorAlbum(runtime);
                const input = album.getByLabel('Upload photos', { exact: true })
                    .and(album.locator('input[type="file"][accept="image/*"]'));
                if (runtime.photoMutation || !step.mutationId || !step.commitMutation ||
                    await album.locator('article').count() || await input.count() !== 1) {
                    throw new Error('P33 requires one photo input in an empty fixture album');
                }
                const image = makeSyntheticImage(variables.RUN_MARKER, 'P33');
                // Input dispatch can commit even if Playwright loses the response.
                runtime.photoMutation = step.mutationId;
                markMutationCompleted();
                await input.setInputFiles(image, { timeout: 15_000 });
                return;
            }
            if (step.action === 'expectVisible' && step.target.kind === 'role') {
                const album = await contributorAlbum(runtime);
                await expect(baseLocator(album, step.target, variables)).toBeVisible({ timeout: 20_000 });
                await ownPhoto(runtime);
                return;
            }
        }
        const target = await locatorFor(page, step.target, variables, step.scope);
        if ([
            'click', 'clickAndExpectGoogleAuth', 'clickAndExpectRoute',
            'clickAndExpectDownload', 'clickAndExpectStripeCheckout', 'fill',
            'fillActorEmail', 'fillActorPassword', 'check', 'uncheck', 'select',
            'rememberControl', 'restoreControl', 'uploadSyntheticImage',
            'uploadSyntheticDocument'
        ].includes(step.action)) {
            await expect(target).toHaveCount(1, { timeout: 20_000 });
        }
        switch (step.action) {
        case 'click':
            await assertClickNavigationAllowed(target, page, appBaseUrl, contract.workflowId);
            if (contract.workflowId === 'P13') {
                const remove = await hydratedProfilePhoto(page);
                if (phase === 'cleanup' && step.target.name === 'Remove') {
                    if (runtime.p13Upload !== step.mutationId) {
                        throw new Error('P13 cannot remove a photo without its own upload');
                    }
                    await target.click();
                    await expect(remove).toBeHidden({ timeout: 20_000 });
                    runtime.p13Removal = step.mutationId;
                } else {
                    const removing = phase === 'cleanup';
                    if ((removing ? runtime.p13Removal : runtime.p13Upload) !== step.mutationId) {
                        throw new Error('P13 cannot save without a staged photo change');
                    }
                    if (!removing) await expect(remove).toBeVisible({ timeout: 20_000 });
                    await saveAndVerifyProfilePhoto(page, target, removing);
                }
                return;
            }
            if (p37Submit) {
                const { path, params } = p37Route(new URL(page.url()), appBaseUrl);
                const sections = params.getAll('section');
                if (p37StepIndex < 0 || !runtime.signedIn || runtime.p37Deletion || path !== '/profile/settings' ||
                    sections.length !== 1 || sections[0] !== 'security') {
                    throw new Error('P37 submit requires the signed-in lifecycle actor on Security and runs only once');
                }
                runtime.p37Deletion = 'attempted';
                await withControlledNavigation(page, async () => {
                    await target.click({ timeout: 20_000 });
                    await page.waitForURL(
                        (url) => p37DeletionRedirect(url, appBaseUrl, true),
                        { timeout: 20_000, waitUntil: 'domcontentloaded' }
                    );
                    p37DeletionRedirect(new URL(page.url()), appBaseUrl);
                    runtime.signedIn = false;
                    runtime.p37Deletion = 'visible';
                    runtime.p37NextStepIndex = p37StepIndex + 1;
                    runtime.p37RenderDeadline = Date.now() + 20_000;
                });
                return;
            }
            if (phase === 'cleanup') await clickCleanupTarget(page, target);
            else if (controlledLifecycleClickWorkflows.has(contract.workflowId)) {
                await withControlledNavigation(page, async () => {
                    await target.click();
                    // Lifecycle transitions such as invite redemption schedule
                    // their route change just after the click promise resolves.
                    await page.waitForTimeout(750);
                });
            } else await target.click();
            markMutationCompleted();
            await assertAllowedPage(page, appBaseUrl, contract.workflowId);
            if (phase === 'cleanup') {
                const isStateCommit = /^(?:save|save changes|save profile|update profile|update rsvp|submit)$/i
                    .test(String(step.target?.name || ''));
                if (!isStateCommit && cleanupGroupHasStateCommit(step)) {
                    const pendingKey = `${actor}:${step.mutationId}`;
                    const pending = pendingCleanupTargets.get(pendingKey) || [];
                    pending.push(target);
                    pendingCleanupTargets.set(pendingKey, pending);
                } else {
                    const cleanupGroupPersisted = await assertCleanupGroupPersisted(
                        page,
                        actor,
                        step.mutationId,
                        contract.workflowId
                    );
                    if (!cleanupGroupPersisted) {
                        await assertCleanupClickPersisted(page, target, contract.workflowId);
                    }
                }
            }
            break;
        case 'clickAndExpectGoogleAuth': {
            await withControlledNavigation(page, async () => {
                const popup = await clickAndExpectGoogleAuth(page, target);
                const authPage = popup || page;
                await authPage.waitForLoadState('domcontentloaded', { timeout: 45_000 });
                const destination = new URL(authPage.url());
                if (destination.protocol !== 'https:' || destination.hostname !== 'accounts.google.com' || destination.port) {
                    throw new Error('Google sign-in did not reach the allowlisted account handoff');
                }
                if (popup) await popup.close();
                else await page.goBack({ waitUntil: 'domcontentloaded' });
            });
            await assertAllowedPage(page, appBaseUrl, contract.workflowId);
            break;
        }
        case 'clickAndExpectRoute': {
            await assertClickNavigationAllowed(target, page, appBaseUrl, contract.workflowId);
            const expectedRoute = interpolateTemplate(step.route, variables);
            await withControlledNavigation(page, async () => {
                await target.click();
                await expect.poll(() => new URL(page.url()).hash, { timeout: 20_000 }).toContain(`#${expectedRoute}`);
            });
            await assertAllowedPage(page, appBaseUrl, contract.workflowId);
            break;
        }
        case 'clickAndExpectDownload': {
            await clickAndExpectDownload(page, target);
            await assertAllowedPage(page, appBaseUrl, contract.workflowId);
            break;
        }
        case 'clickAndExpectStripeCheckout': {
            const popupPromise = page.waitForEvent('popup', { timeout: 20_000 });
            await target.click();
            const popup = await popupPromise;
            try {
                await popup.waitForLoadState('domcontentloaded', { timeout: 45_000 });
                const destination = new URL(popup.url());
                if (
                    destination.protocol !== 'https:' ||
                    destination.hostname !== 'checkout.stripe.com' ||
                    destination.port ||
                    destination.username ||
                    destination.password ||
                    !destination.pathname.startsWith('/c/pay/')
                ) {
                    throw new Error('checkout popup did not reach the allowlisted Stripe destination');
                }
                await expect(popup).not.toHaveTitle(/(?:page not found|something went wrong|error)/i, { timeout: 10_000 });
                await expect(popup.locator('body')).not.toContainText(
                    /(?:page not found|something went wrong|unable to load checkout)/i,
                    { timeout: 10_000 }
                );
            } finally {
                await popup.close().catch(() => {});
            }
            await assertAllowedPage(page, appBaseUrl, contract.workflowId);
            break;
        }
        case 'fill':
            await target.fill(interpolateTextTemplate(step.value, variables));
            markMutationCompleted();
            break;
        case 'fillActorEmail':
            await target.fill(actorCredentials(actor).email);
            break;
        case 'fillActorPassword':
            await target.fill(actorCredentials(actor).password);
            break;
        case 'check':
            await target.check();
            markMutationCompleted();
            break;
        case 'uncheck':
            await target.uncheck();
            markMutationCompleted();
            break;
        case 'select':
            await target.selectOption({ label: interpolateTextTemplate(step.option, variables) });
            markMutationCompleted();
            break;
        case 'rememberControl': {
            const state = await readControlState(target);
            rememberedControls.set(`${actor}:${step.option}`, state);
            break;
        }
        case 'restoreControl': {
            const key = `${actor}:${step.option}`;
            const state = rememberedControls.get(key);
            if (!state) throw new Error(`remembered control ${step.option} is unavailable`);
            if (state.kind === 'checked') {
                if (state.value) await target.check();
                else await target.uncheck();
            } else if (state.kind === 'select') {
                await target.selectOption(state.value);
            } else {
                await target.fill(state.value);
            }
            const pendingKey = `${actor}:${step.mutationId}`;
            const pending = pendingControlRestorations.get(pendingKey) || [];
            pending.push({ target: step.target, scope: step.scope || '', state });
            pendingControlRestorations.set(pendingKey, pending);
            markMutationCompleted();
            break;
        }
        case 'uploadSyntheticImage': {
            const image = makeSyntheticImage(variables.RUN_MARKER, contract.workflowId);
            if (contract.workflowId === 'P13') {
                const remove = await hydratedProfilePhoto(page);
                // Check again after the ownership read, just before mutating the input.
                if (await remove.count() !== 0) throw new Error('P13 requires an initially empty profile photo slot');
            }
            await target.setInputFiles(image);
            markMutationCompleted();
            if (contract.workflowId === 'P13') runtime.p13Upload = step.mutationId;
            break;
        }
        case 'uploadSyntheticDocument':
            await target.setInputFiles(await makeSyntheticDocument(variables.RUN_MARKER));
            markMutationCompleted();
            break;
        case 'expectVisible':
            await expect(target).toBeVisible({ timeout: 20_000 });
            break;
        case 'expectHidden':
            await expect(target).toBeHidden({ timeout: 20_000 });
            break;
        case 'expectText':
            await expect(target).toContainText(interpolateTextTemplate(step.value, variables), { timeout: 20_000 });
            break;
        case 'expectNoText':
            await expect(target).not.toContainText(interpolateTextTemplate(step.value, variables), { timeout: 20_000 });
            break;
        default:
            throw new Error(`unsupported action ${step.action}`);
        }
    }

    return {
        actors,
        executeStep,
        shouldExecuteCleanup(step) {
            return mutationTracker.shouldExecute(step) || Boolean(ride?.needsReconciliation(step));
        },
        runtimeIssues() {
            return [...actors.values()].flatMap((runtime) => runtime.issues);
        },
        async close() {
            await Promise.all([...actors.values()].map(({ context }) => context.close().catch(() => {})));
        },
        redact(value) {
            return redactParentCoverageValue(value, secrets);
        }
    };
}
