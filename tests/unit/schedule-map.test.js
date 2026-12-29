// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getScheduleMapHref } from '../../apps/app/src/lib/scheduleLogic.ts';
import { mapLink } from '../../js/schedule-map.js';
import { escapeHtml } from '../../js/utils.js';
import { getGameReplayLifecycle } from '../../js/game-replay-video.js';
import { teamScheduleHelpers } from './team-schedule-extract.js';

const negative = ["Dad's", 'Dad’s', 'Coach Example', 'TBD', '  tBd Gym ', 'Park’s', 'Park\'s', '   ', '', null, undefined, 42];
const positive = ['Main Gym', '123 Main St', '12B École St', '  North & South Gym #2  '];
function assertMapsQuery(href, location) {
    const url = new URL(href);
    expect(url.origin + url.pathname).toBe('https://www.google.com/maps/search/');
    expect([...url.searchParams]).toEqual([['api', '1'], ['query', location.trim()]]);
    expect(url.hash).toBe('');
}

it.each([...negative.map(location => [location, false]), ...positive.map(location => [location, true])])(
    'matches the React map decision for %s', (location, link) => {
        const legacy = mapLink(location);
        const react = getScheduleMapHref(location);
        if (link) {
            assertMapsQuery(legacy, location);
            assertMapsQuery(react, location);
        } else {
            expect(react).toBe('');
            expect(legacy).toBeNull();
        }
    }
);

const deps = {
    escapeHtml, getGameReplayLifecycle, currentTeamId: 'team-1', gamesCache: {},
    formatDate: () => '', formatTime: () => '', formatTimeRange: () => '',
    hasReplayVideoEvidence: () => false, isCancelledGame: () => false,
    renderPracticePlanSummary: () => '', buildPracticePlanHref: () => '#plan',
    renderTournamentSummary: () => '', renderOfficiatingSummary: () => ''
};

describe.each([
    ['team.html', ['renderDbGame', 'renderCalendarEvent']],
    ['edit-schedule.html', ['renderPractice', 'renderCalendarEvent', 'renderDbGame']]
])('%s schedule map links', (file, renderers) => {
    const source = readFileSync(file, 'utf8');
    const isTeam = file === 'team.html';

    it.each(renderers)('%s renders the current location as escaped text or a protected link', (name) => {
        const definition = source.match(new RegExp(`^        function ${name}\\([\\s\\S]*?^        }`, 'm'))[0];
        expect(source).toContain("import { mapLink } from './js/schedule-map.js';");
        const bindings = { ...deps, mapLink };
        const render = new Function(...Object.keys(bindings), `
            ${isTeam ? teamScheduleHelpers(source) : ''}
            ${definition}
            return ${name};
        `)(...Object.values(bindings));
        const card = document.createElement('div');
        const event = { id: 'fixture', opponent: 'Fixture', date: new Date('2030-04-04T19:00:00Z') };
        const household = `Household's "${'A'.repeat(120)}" & <Annex>`;
        const venue = '  Main Gym "A" & <Annex> #2  ';
        for (const isPractice of name === 'renderPractice' ? [true] : [true, false]) {
            event.isPractice = isPractice;
            for (const location of [venue, ...negative.slice(0, 4), household, null, '', '  ', venue]) {
                event.location = location;
                card.innerHTML = render(event, 0);
                const links = card.querySelectorAll('a[href^="https://www.google.com/maps/"]');
                expect(links).toHaveLength(location === venue ? 1 : 0);
                if (location === venue) {
                    assertMapsQuery(links[0].href, location);
                    expect(links[0].textContent).toBe(location);
                    expect(links[0].target).toBe('_blank');
                    expect([...links[0].relList]).toEqual(['noopener', 'noreferrer']);
                }
                if (location) expect(card.textContent).toContain(location);
                expect(card.querySelector('annex')).toBeNull();
                if (isTeam) {
                    expect(card.querySelector('span.truncate')?.textContent).toBe(location === venue ? undefined : (location || ''));
                } else {
                    expect(card.querySelector('.text-sm.text-gray-600').textContent.trim()).toBe((location || 'TBD').trim());
                }
            }
        }
    });
});
