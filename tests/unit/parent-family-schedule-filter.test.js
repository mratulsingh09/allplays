import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildFinishGamePayload } from '../../js/game-day-wrapup.js';
import { filterParentScheduleEvents } from '../../apps/app/src/lib/scheduleLogic';

const now = new Date('2026-05-20T12:00:00Z');
const row = (id, date, fields = {}) => ({
    id, gameId: id, date: new Date(date), childId: 'child-1', type: 'game', isDbGame: true, ...fields
});
const early = row('early', '2026-05-20T14:00:00Z');
const next = row('next', '2026-05-20T15:00:00Z');
const cutoff = row('cutoff', '2026-05-20T09:00:00Z');
const older = row('older', '2026-05-20T08:59:59.999Z', { status: 'completed' });

function loadPage(name, document) {
    const source = readFileSync(new URL(`../../${name}.html`, import.meta.url), 'utf8');
    const indent = name === 'family' ? '    ' : '        ';
    const extract = (fn) => source.match(new RegExp(`^${indent}function ${fn}\\([^\\n]*\\) \\{[\\s\\S]*?^${indent}\\}`, 'm'))?.[0] || '';
    return new Function('document', `
        let allScheduleEvents, scheduleViewFilter, activeDayModal, currentTeam = {}, showPractices = true;
        let scheduleViewMode = 'list';
        const captureTeamAuthContext = () => ({});
        const isTeamAuthContextCurrent = () => true;
        const toDateSafe = (date) => new Date(date);
        const renderDayModalEvent = (event) => event.id;
        const formatDate = () => '', formatTime = () => '', escapeHtml = String;
        const renderSchedule = () => {}, renderScheduleList = () => {};
        const renderScheduleCalendar = () => {};
        const resolvePracticePacketContextForEvent = () => ({});
        const renderParentDayModalRsvpControls = () => '';
        const renderParentDayModalRideSummary = () => '';
        const renderAssignments = () => '', renderCalendarAvailabilityControls = () => '';
        const renderAvailabilityNotes = () => '', renderEventRideshare = () => '', formatRsvpSummary = () => '';
        ${['isDbScheduleCancelled', 'isCompletedScheduleGame', 'getDistinctCompletedScheduleGames',
            'hasFiniteScheduleScore', 'getFilteredScheduleEvents', 'getCalendarEntries', 'getScheduleEventDedupKey',
            'openScheduleDayModal', 'closeScheduleDayModal', 'renderModalEvent',
            'rerenderActiveDayModal', 'renderScheduleFromControls'].map(extract).join('\n')}
        return {
            select(rows, filter, player) {
                allScheduleEvents = rows;
                scheduleViewFilter = filter;
                return getFilteredScheduleEvents(player);
            },
            openScheduleDayModal,
            closeScheduleDayModal,
            renderScheduleFromControls
        };
    `)(document);
}

describe.each(['parent-dashboard', 'family', 'team', 'app'])('%s early finals', (surface) => {
    afterEach(() => vi.useRealTimers());

    it.each([
        { status: 'completed' }, { status: 'FINAL' }, { liveStatus: 'completed' },
        { liveStatus: 'FINAL' }, { status: 'scheduled', liveStatus: 'final' },
        { status: 'completed', liveStatus: 'live' },
        buildFinishGamePayload({ homeScoreValue: '0', awayScoreValue: '2' })
    ])('moves the game with %j into Past Events', (fields) => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(now);
        const rows = [{ ...early, ...fields }, next, older, cutoff];
        const page = surface === 'app' ? null : loadPage(surface);
        const select = (familyFilter, teamFilter = familyFilter, appFilter = familyFilter) => (
            surface === 'app'
                ? filterParentScheduleEvents(rows, { now, filter: appFilter, playerId: 'child-1' })
                : page.select(surface === 'team' ? rows.map((event) => ({ ...event, type: 'db' })) : rows,
                    surface === 'team' ? teamFilter : familyFilter, 'child-1')
        ).map((event) => event.id);
        expect(select('past-all', 'past-events')).toEqual(['early', 'older']);
        expect(select('upcoming-all', 'all-upcoming')).toEqual(['cutoff', 'next']);
        expect(select('upcoming-games')).toEqual(['cutoff', 'next']);
        if (surface === 'app' || surface === 'team') {
            expect(select('availability')).toEqual(['cutoff', 'next']);
            expect(select('recent-results')).toEqual(['early', 'older']);
        }
        Object.assign(rows[0], { status: undefined, liveStatus: undefined, homeScore: 0, awayScore: 2 });
        expect(select('past-all', 'past-events')).toEqual(['older']);
        expect(select('upcoming-games')).toEqual(['cutoff', 'early', 'next']);
        Object.assign(rows[0], { status: 'canceled', liveStatus: 'final' });
        expect(select('past-all', 'past-events')).toEqual(['older']);
    });
});

it.each(['parent-dashboard', 'family', 'team'])('%s refreshes an open calendar day with only the active filter', (surface) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    try {
        const elements = new Map();
        const document = { body: { style: {} }, getElementById(id) {
            if (!elements.has(id)) {
                const classes = new Set(['hidden']);
                elements.set(id, { innerHTML: '', classList: classes });
                classes.remove = classes.delete.bind(classes);
            }
            return elements.get(id);
        } };
        const page = loadPage(surface, document);
        const date = early.date;
        const open = () => page.openScheduleDayModal(date.getFullYear(), date.getMonth(), date.getDate());
        const content = document.getElementById('schedule-day-modal-content');
        const modal = document.getElementById('schedule-day-modal');
        const upcoming = surface === 'team' ? 'all-upcoming' : 'upcoming-all';
        const past = surface === 'team' ? 'past-events' : 'past-all';
        const adapt = (event) => ({ ...event, type: surface === 'team' ? 'db' : 'game' });
        const final = adapt({ ...early, opponent: 'Final fixture', liveStatus: 'final', homeScore: 0, awayScore: 2 });
        const unfinished = adapt({ ...next, opponent: 'Next fixture' });
        page.select([final], past);
        open();
        expect(content.innerHTML).not.toContain('No events');
        if (surface === 'team') expect(content.innerHTML).toContain('Score: 0 - 2');
        page.select([final], upcoming);
        page.renderScheduleFromControls();
        expect(content.innerHTML).toContain('No events on this day');
        open();
        expect(content.innerHTML).toContain('No events on this day');
        page.select([final, unfinished], upcoming);
        page.renderScheduleFromControls();
        expect(content.innerHTML).not.toContain('No events');
        expect(content.innerHTML).not.toContain('Final fixture');
        page.closeScheduleDayModal();
        page.renderScheduleFromControls();
        expect(modal.classList.has('hidden')).toBe(true);
    } finally {
        vi.useRealTimers();
    }
});
