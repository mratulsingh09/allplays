import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { commitFamilyRsvpWrite } from '../../js/rsvp-family-write.js';

const source = readFileSync(new URL('../../js/db.js', import.meta.url), 'utf8');
const names = [
    'writeRsvpNote', 'submitRsvp', 'submitRsvpForPlayer', 'createRideOffer',
    'releaseAssignmentClaim', 'claimAssignmentSlot'
];

function loadSaves(deps, dbSource = source) {
    const declarations = [...names, 'assertActiveSave'].map(name =>
        dbSource.match(new RegExp(`^(?:export )?((?:async )?function ${name}\\([\\s\\S]*?^\\})`, 'm'))?.[1] || '');
    return new Function(...Object.keys(deps), `${declarations.join('\n')}\nreturn { ${names.join(', ')} };`)(...Object.values(deps));
}

const event = 'teams/team/games/game';
const role = `${event}/assignmentClaims/snacks`;
const missing = { exists: () => false };
const present = { exists: () => true };

it.each([
    ['individual RSVP', 'cutoff', 'submitRsvpForPlayer', `${event}/rsvps/parent__child`],
    ['family RSVP', 'visibility', 'submitRsvp', `${event}/rsvps/parent`],
    ['individual RSVP note', 'visibility', 'submitRsvpForPlayer', `${event}/rsvpNotes/parent__child`],
    ['ride offer', 'event', 'createRideOffer', `${event}/rideOffers/maybe`],
    ['assignment release', 'claim', 'releaseAssignmentClaim', role],
    ['assignment claim', 'claim', 'claimAssignmentSlot', role]
])('preserves the current %s when a previous sign-in finishes preparation', async (label, phase, method, path) => {
    const gate = Promise.withResolvers();
    const started = Promise.withResolvers();
    const docs = new Map(method === 'releaseAssignmentClaim' ? [[role, { claimedByName: 'Old' }]] : []);
    let generation = 0;
    let held = false;
    const prepare = (step, value) => {
        if (step !== phase || held) return Promise.resolve(value);
        held = true;
        started.resolve();
        return gate.promise.then(() => value);
    };
    const read = async (ref) => prepare(ref === role ? 'claim' : '', docs.has(ref) ? present : missing);
    const set = async (ref, value) => { docs.set(ref, value); };
    const remove = async (ref) => { docs.delete(ref); };
    const saves = loadSaves({
        auth: { currentUser: { uid: 'parent' } },
        db: {}, Timestamp: { now: () => 1 }, deleteField: () => null,
        doc: (_, ...parts) => parts.join('/'), collection: (_, ref) => ref,
        assertAvailabilityOpen: () => prepare('cutoff'),
        loadTeamRsvpNoteVisibility: () => prepare('visibility', 'team'),
        uniqueNonEmptyIds: ids => [...new Set(ids)],
        normalizeRsvpDisplayName: name => name,
        normalizeRsvpNoteText: note => note,
        buildCoachOverrideRsvpDocId: (uid, player) => `${uid}__${player}`,
        refreshGameRsvpSummaryInBackground: () => {},
        commitFamilyRsvpWrite,
        writeBatch: () => {
            const operations = [];
            return {
                set: (...args) => operations.push(() => set(...args)),
                delete: (...args) => operations.push(() => remove(...args)),
                commit: async () => { for (const operation of operations) await operation(); }
            };
        },
        setDoc: set, deleteDoc: remove, getDoc: read,
        resolveRideOffersGameId: () => prepare('event', 'game'),
        toNonNegativeInteger: Number, RIDE_OFFER_STATUS: { OPEN: 'open' },
        addDoc: async (ref, value) => {
            await set(`${ref}/${value.note}`, value);
            return { id: value.note };
        },
        runTransaction: (_, operation) => operation({ get: read, set })
    });
    function save(choice) {
        const captured = generation;
        const active = () => captured === generation;
        if (method === 'createRideOffer') {
            return saves[method]('team', 'game', { seatCapacity: 1, note: choice }, { active });
        }
        if (method === 'releaseAssignmentClaim' || method === 'claimAssignmentSlot') {
            return saves[method]('team', 'game', 'snacks', { name: choice, active });
        }
        return saves[method]('team', 'game', 'parent', {
            playerId: 'child', playerIds: ['child', 'sibling'], response: choice, note: choice, active
        });
    }
    const previous = save('going').catch(error => error);
    await started.promise;
    generation++;
    if (method === 'releaseAssignmentClaim') {
        await save('maybe');
        await saves.claimAssignmentSlot('team', 'game', 'snacks', { name: 'maybe' });
    } else {
        await save('maybe');
    }
    gate.resolve();
    await previous;
    // Read back after both operations have settled, independent of optimistic UI.
    const saved = docs.get(path);
    expect(saved?.response ?? saved?.note ?? saved?.claimedByName).toBe('maybe');
    if (method === 'createRideOffer') expect([...docs.keys()]).toEqual([path]);
});
