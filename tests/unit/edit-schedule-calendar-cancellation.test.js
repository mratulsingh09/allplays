import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { getGameReplayLifecycle } from '../../js/game-replay-video.js';

function readEditSchedule() {
    return readFileSync(new URL('../../edit-schedule.html', import.meta.url), 'utf8');
}

function readCalendarImportHelper() {
    return readFileSync(new URL('../../js/edit-schedule-calendar-import.js', import.meta.url), 'utf8');
}

describe('edit schedule calendar cancellation handling', () => {
    it('uses shared calendar cancellation handling instead of inline brittle checks', () => {
        const source = readEditSchedule();
        const helperSource = readCalendarImportHelper();

        expect(source).toContain('getCalendarEventStatus');
        expect(source).toContain('mergeCalendarImportEvents');
        expect(helperSource).toContain("isCancelled: getCalendarEventStatus(event) === 'cancelled'");
        expect(source).not.toContain("event.status?.toUpperCase() === 'CANCELLED'");
        expect(source).not.toContain("event.summary?.includes('[CANCELED]')");
    });

    it('strips both cancelled summary prefixes before opponent extraction', () => {
        const helperSource = readCalendarImportHelper();

        expect(helperSource).toContain("replace(/\\[(?:CANCELED|CANCELLED)\\]\\s*/gi, '')");
    });

    it('excludes cancelled calendar and DB events from upcoming schedule filters', () => {
        const source = readEditSchedule();

        expect(source).toContain("const liveStatus = String(event?.liveStatus || '').toLowerCase();");
        expect(source).toContain("return event?.isCancelled === true");
        expect(source).toContain("|| status === 'cancelled'");
        expect(source).toContain("|| status === 'canceled'");
        expect(source).toContain("|| liveStatus === 'cancelled'");
        expect(source).toContain("|| liveStatus === 'canceled';");
        expect(source).toContain('const isUpcomingScheduleEvent = (event) => event.date >= cutoff && !isCancelledScheduleEvent(event) && !isCompletedScheduleGame(event);');
        expect(source).toContain("filteredEvents = filteredEvents.filter(event => isUpcomingScheduleEvent(event));");
        expect(source).toContain("filteredEvents = filteredEvents.filter(event => !event.isPractice && isUpcomingScheduleEvent(event));");
        expect(source).toContain("filteredEvents = filteredEvents.filter(event => event.isPractice && isUpcomingScheduleEvent(event));");
    });
});

function renderScheduleView(allEvents, scheduleViewFilter) {
    // Run the page's actual sorting, filtering and marker code without loading Firebase.
    const source = readEditSchedule();
    const start = source.indexOf('// Sort by date', source.indexOf('async function loadSchedule()'));
    const end = source.indexOf('// Auto-scroll to the next upcoming event', start);
    const container = { innerHTML: '' };
    runInNewContext(`(() => { ${source.slice(start, end)} })()`, {
        allEvents: [...allEvents],
        scheduleViewFilter,
        showPractices: true,
        Date: class extends Date {
            constructor(value = '2026-12-20T12:00:00Z') { super(value); }
        },
        getGameReplayLifecycle,
        console: { log() {} },
        container,
        renderDbGame: event => event.id,
        renderCalendarEvent: event => event.id,
        renderPractice: event => event.id,
    });
    const rows = Array.from(container.innerHTML.matchAll(/<div data-schedule-row="\d+" ([^>]*)>([^<]+)<\/div>/g));
    return {
        ids: rows.map(row => row[2]),
        next: rows.filter(row => row[1] === 'data-next-up="true"').map(row => row[2]),
        markerCount: (container.innerHTML.match(/>Next Up</g) || []).length,
        html: container.innerHTML,
    };
}

describe('early finals in Edit Schedule', () => {
    it.each(['completed', 'final'])('puts a future %s game only in Past Events', status => {
        const game = (id, hours, status) => ({
            id,
            date: new Date(Date.UTC(2026, 11, 20, 12 + hours)),
            source: 'db',
            eventType: 'game',
            status,
        });
        const earlyFinal = game('early-final', 2, status);
        const events = [
            { ...game('practice', 4, 'scheduled'), eventType: 'practice', isPractice: true },
            game('older-final', -24, 'final'),
            game('scheduled', 3, 'scheduled'),
            { ...game('cancelled-calendar', 1, 'cancelled'), source: 'calendar', isCancelled: true },
            game('cancelled-db', 1, 'canceled'),
            earlyFinal,
        ];

        for (const [filter, ids, next] of [
            ['upcoming-all', ['scheduled', 'practice'], ['scheduled']],
            ['upcoming-games', ['scheduled'], ['scheduled']],
            ['upcoming-practices', ['practice'], ['practice']],
            ['past-all', ['early-final', 'older-final'], []],
        ]) {
            expect(renderScheduleView(events, filter), filter).toMatchObject({
                ids,
                next,
                markerCount: next.length,
            });
        }

        expect(renderScheduleView([earlyFinal], 'upcoming-all')).toMatchObject({
            ids: [],
            next: [],
            markerCount: 0,
            html: expect.stringContaining('No events scheduled.'),
        });
    });
});
