import { describe, expect, it, vi } from 'vitest';
import { addPendingFamilyMember, addPendingHouseholdInvite, removeFamilyMember, revokeHouseholdInvite } from '../../js/family-plan.js';
import { handleParentTeamFeeCheckoutClick } from '../../js/parent-dashboard-fees.js';
import { createParentDashboardRsvpController } from '../../js/parent-dashboard-rsvp-controls.js';

function account() {
    let generation = 0;
    return {
        capture() {
            const captured = generation;
            return () => captured === generation;
        },
        switch() { generation++; }
    };
}

describe('Dashboard account-scoped mutations', () => {
    it.each(['parent', 'household'])('dispatches %s invites only for the current generation', async (kind) => {
        const session = account();
        const dispatch = vi.fn().mockResolvedValue({ data: { code: 'TEST1234' } });
        const entitlement = Promise.withResolvers();
        const player = { teamId: 'team', playerId: 'player' };
        const invite = (entitlementReader) => {
            const options = {
                active: session.capture(),
                entitlementReader,
                deps: { firebase: {
                    functions: {}, httpsCallable: () => dispatch,
                    db: {}, collection: (_, path) => path, addDoc: dispatch
                } }
            };
            return kind === 'parent'
                ? addPendingFamilyMember('parent', { ...player, email: 'invitee@example.test' }, options)
                : addPendingHouseholdInvite('parent', {
                    ...player, contactName: 'Contact', email: 'invitee@example.test', relation: 'Caregiver'
                }, { ...options, linkedPlayers: [player] });
        };
        const oldInvite = invite(() => entitlement.promise);
        session.switch();
        await invite(async () => ({ state: 'unlocked' }));
        expect(dispatch).toHaveBeenCalledTimes(1);
        entitlement.resolve({ state: 'unlocked' });
        await oldInvite;
        expect(dispatch).toHaveBeenCalledTimes(1);
    });

    it('does not dispatch member removal if the generation changes during SDK loading', async () => {
        const session = account();
        const dispatch = vi.fn().mockResolvedValue({ data: { success: true } });
        const deps = { firebase: { functions: {}, httpsCallable: () => dispatch } };
        const oldRemoval = removeFamilyMember('parent', 'old', { deps, active: session.capture() });
        session.switch();
        await oldRemoval;
        await removeFamilyMember('parent', 'current', { deps, active: session.capture() });
        expect(dispatch.mock.calls).toEqual([[{ membershipId: 'current' }]]);
    });

    it('does not dispatch invite revocation if the generation changes during its lookup', async () => {
        const session = account();
        const lookup = Promise.withResolvers();
        const started = Promise.withResolvers();
        const updateDoc = vi.fn();
        const deps = { firebase: {
            db: {}, doc: (_, ...parts) => parts.join('/'),
            getDoc: () => { started.resolve(); return lookup.promise; },
            updateDoc
        } };
        const oldRevocation = revokeHouseholdInvite('parent', 'old', { deps, active: session.capture() });
        await started.promise;
        session.switch();
        lookup.resolve(null);
        await oldRevocation;
        await revokeHouseholdInvite('parent', 'current', { deps, active: session.capture() });
        expect(updateDoc.mock.calls.map(([path]) => path)).toEqual(['users/parent/householdInvites/current']);
    });

    it.each(['resolve', 'reject'])('ignores checkout %s from a previous generation', async (outcome) => {
        const session = account();
        const locationTarget = { assign: vi.fn() };
        const url = 'https://checkout.stripe.com/synthetic';
        const result = Promise.withResolvers();
        const errorEl = { textContent: '', classList: { add: vi.fn(), remove: vi.fn() } };
        const button = {
            dataset: { teamId: 'team', batchId: 'batch', recipientId: 'recipient' },
            textContent: 'Pay online',
            closest: () => ({ querySelector: () => errorEl })
        };
        const click = (initiateCheckout) => handleParentTeamFeeCheckoutClick({
            target: { closest: () => button }
        }, { active: session.capture(), locationTarget, initiateCheckout });
        const oldClick = click(() => result.promise);
        session.switch();
        await click(async () => url);
        result[outcome](outcome === 'resolve' ? url : new Error('Old checkout failed'));
        await oldClick;
        expect(locationTarget.assign.mock.calls).toEqual([[url]]);
        expect(errorEl.textContent).toBe('');
        expect(errorEl.classList.remove).not.toHaveBeenCalled();
    });

    it.each(['resolve', 'reject'])('ignores RSVP %s from a previous generation', async (outcome) => {
        const session = account();
        const oldEvent = { teamId: 'team', id: 'game', childId: 'child' };
        const currentEvent = { ...oldEvent };
        let events = [oldEvent];
        const result = Promise.withResolvers();
        const submitRsvpForPlayer = vi.fn().mockReturnValueOnce(result.promise).mockResolvedValue(null);
        const renderScheduleFromControls = vi.fn();
        const afterRender = vi.fn();
        const alertFn = vi.fn();
        const error = vi.fn();
        const { submitGameRsvp } = createParentDashboardRsvpController({
            captureAccount: session.capture,
            getAllScheduleEvents: () => events,
            getCurrentUserId: () => 'parent',
            resolveRsvpPlayerIdsForSubmission: () => ['child'],
            submitRsvpForPlayer, renderScheduleFromControls, afterRender, alertFn, consoleRef: { error }
        });
        const oldSave = submitGameRsvp('team', 'game', 'going');
        session.switch();
        events = [currentEvent];
        await submitGameRsvp('team', 'game', 'maybe');
        result[outcome](outcome === 'resolve' ? { going: 1 } : new Error('Old RSVP failed'));
        await oldSave;
        expect(renderScheduleFromControls).toHaveBeenCalledTimes(1);
        expect(afterRender).toHaveBeenCalledTimes(1);
        expect(alertFn).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
        expect(currentEvent.myRsvp).toBe('maybe');
        expect(oldEvent.myRsvp).toBeUndefined();
    });
});
