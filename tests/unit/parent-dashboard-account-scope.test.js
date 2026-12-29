import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const dashboard = readFileSync(new URL('../../parent-dashboard.html', import.meta.url), 'utf8');

function loadDashboardFunctions(first, next, exports, deps) {
    const start = dashboard.indexOf(`        async function ${first}(`);
    const end = dashboard.indexOf(`        ${next}`, start + 1);
    return new Function(...Object.keys(deps), dashboard.slice(start, end) + `\nreturn ${exports};`)(
        ...Object.values(deps)
    );
}

describe('Dashboard account-scoped hydration', () => {
    it.each(['success', 'error'])('discards fee rendering from an inactive load on %s', async (outcome) => {
        const old = Promise.withResolvers();
        let active = true;
        const card = { classList: { add: vi.fn(), remove: vi.fn() } };
        const list = { innerHTML: '' };
        const load = loadDashboardFunctions('loadParentTeamFees', 'function queueParentDashboardHydration', 'loadParentTeamFees', {
            document: { getElementById: (id) => id === 'team-fees-card' ? card : list },
            listParentTeamFeeRecipients: (id) => id === 'first' ? old.promise : Promise.resolve('current'),
            renderParentTeamFees: (fees) => fees,
            paymentsEnabled: true,
            console: { warn: vi.fn() }
        });

        const pending = load('first', [], () => active);
        active = false;
        await load('second', [], () => true);
        expect(list.innerHTML).toBe('current');
        if (outcome === 'success') old.resolve('previous');
        else old.reject(new Error('unavailable'));
        await pending;
        expect(list.innerHTML).toBe('current');
        expect(card.classList.remove).toHaveBeenCalledTimes(1);
    });

    it('keeps the current schedule unchanged when a superseded RSVP read finishes', async () => {
        const old = Promise.withResolvers();
        const started = Promise.withResolvers();
        const event = { id: 'game', teamId: 'team', childId: 'child', isDbGame: true };
        const hydrate = loadDashboardFunctions('hydrateParentDashboardData', 'async function ensureParentTeamAccess', `{
            hydrateParentDashboardData,
            advance: () => ++parentDashboardHydrationRun,
            schedule: () => allScheduleEvents
        }`, {
            parentDashboardHydrationRun: 1,
            allScheduleEvents: [],
            allPracticePacketSessions: [],
            buildCombinedSchedule: async () => [{ ...event }],
            hydrateRideshareOffersForSchedule: async () => {},
            hydrateAssignmentClaimsForSchedule: async () => {},
            parseTeamGameKey: (key) => key.split('::'),
            getMyRsvps: (_team, _game, viewer) => {
                if (viewer !== 'first') return Promise.resolve(['current']);
                started.resolve();
                return old.promise;
            },
            buildAvailabilityNoteRows: (rows) => rows,
            resolveMyRsvpByChildForGame: (_events, _team, _game, rows) => ({ child: rows[0] }),
            applyRsvpHydration: vi.fn(),
            buildPracticePacketSessions: async () => [],
            initPlayerFilter: vi.fn(),
            setScheduleFilter: vi.fn(),
            renderScheduleFromControls: vi.fn(),
            renderPracticePackets: vi.fn()
        });

        const pending = hydrate.hydrateParentDashboardData([], 'first', 1, () => true);
        await started.promise;
        const currentRun = hydrate.advance();
        await hydrate.hydrateParentDashboardData([], 'second', currentRun, () => true);
        const expected = { ...event, myRsvp: 'current', availabilityNotes: ['current'] };
        expect(hydrate.schedule()).toEqual([expected]);
        old.resolve(['previous']);
        await pending;
        expect(hydrate.schedule()).toEqual([expected]);
    });
});

it.each([
    ['refreshRideshareForEvent', 'async function hydrateRideshareOffersForSchedule', 'rideshareOffersByEvent', 'getEventRideKey', 'listRideOffersForEvent'],
    ['refreshAssignmentClaimsForEvent', 'function renderAssignments', 'assignmentClaimsByEvent', 'getEventClaimsKey', 'getAssignmentClaims']
])('%s does not replace current data after an account change', async (first, next, cacheName, keyName, readName) => {
    const old = Promise.withResolvers();
    const cache = new Map();
    let generation = 0;
    const read = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce('current');
    const refresh = loadDashboardFunctions(first, next, first, {
        [cacheName]: cache,
        [keyName]: () => 'shared',
        [readName]: read,
        captureDashboardAccount: () => {
            const captured = generation;
            return () => captured === generation;
        },
        allScheduleEvents: [],
        currentUserId: 'parent',
        currentUser: {},
        resolveChildChoices: () => []
    });

    const pending = refresh('team', 'shared');
    generation++;
    await refresh('team', 'shared');
    expect(cache.get('shared')).toBe('current');
    old.resolve('previous');
    await pending;
    expect(cache.get('shared')).toBe('current');
});

it.each(['resolve', 'reject'])('scopes ride-offer preparation to the current sign-in when a profile read settles (%s)', async (outcome) => {
    const pendingProfile = Promise.withResolvers();
    const parent = { uid: 'parent', displayName: 'Parent' };
    const currentProfile = { parentOf: [{ teamId: 'team', playerId: 'child' }] };
    const getUserProfile = vi.fn().mockReturnValueOnce(pendingProfile.promise).mockResolvedValue(currentProfile);
    const updateUserProfile = vi.fn().mockResolvedValue(undefined);
    const createRideOffer = vi.fn().mockResolvedValue(undefined);
    const refreshRideshareForEvent = vi.fn().mockResolvedValue(undefined);
    const renderScheduleFromControls = vi.fn();
    const alert = vi.fn();
    let generation = 0;
    const ensureParentTeamAccess = loadDashboardFunctions(
        'ensureParentTeamAccess', 'async function buildCombinedSchedule', 'ensureParentTeamAccess',
        { getUserProfile, updateUserProfile, console: { warn: vi.fn() } }
    );
    const submit = loadDashboardFunctions(
        'submitRideOfferFromForm', 'const rideshareRequestHandlers', 'submitRideOfferFromForm', {
            captureDashboardAccount: () => {
                const captured = generation;
                return () => generation === captured;
            },
            document: { getElementById: (id) => ({ value: id.startsWith('ride-seats-') ? '2' : '' }) },
            currentUserId: parent.uid,
            currentUser: parent,
            ensureParentTeamAccess,
            createRideOffer,
            refreshRideshareForEvent,
            renderScheduleFromControls,
            rerenderActiveDayModal: vi.fn(),
            toggleRideOfferForm: vi.fn(),
            console: { error: vi.fn() },
            alert
        }
    );

    const previous = submit('team', 'game', '', 'event');
    expect(getUserProfile.mock.calls).toEqual([[parent.uid]]);
    generation++;
    await submit('team', 'game', '', 'event');
    if (outcome === 'resolve') pendingProfile.resolve(currentProfile);
    else pendingProfile.reject(new Error('Profile unavailable'));
    await previous;

    expect(getUserProfile.mock.calls).toEqual([[parent.uid], [parent.uid]]);
    expect(updateUserProfile.mock.calls).toEqual([[parent.uid, {
        parentTeamIds: ['team'],
        parentPlayerKeys: ['team::child']
    }]]);
    expect(createRideOffer.mock.calls).toEqual([['team', 'game', {
        seatCapacity: 2, direction: 'to', note: '', driverName: 'Parent'
    }, { fallbackGameIds: [], active: expect.any(Function) }]]);
    expect(refreshRideshareForEvent).toHaveBeenCalledTimes(1);
    expect(renderScheduleFromControls).toHaveBeenCalledTimes(1);
    expect(alert).not.toHaveBeenCalled();
});
