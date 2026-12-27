/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { expect, test } from 'vitest';

const source = readFileSync('team.html', 'utf8');
const task = source.match(/const advancedStatsTask = \(async \(\) => \{[\s\S]+?\n\s*\}\)\(\);/)[0];
const render = new Script(`${task}\nadvancedStatsTask;`);

test.each([
    ['basketball', 'Point'],
    ['soccer', 'Goal'],
    ['  BaSeBaLl  ', 'Run'],
    [undefined, 'Point']
])('Scoring Analysis uses the right units for %s without changing scores', async (sport, unit) => {
    const container = document.createElement('div');
    const completedGames = [[4, 2], [2, 3], [3, 1]].map(([homeScore, awayScore], index) => ({
        homeScore,
        awayScore,
        date: new Date(Date.UTC(2026, 0, index + 1))
    }));

    await render.runInNewContext({
        document: { getElementById: () => container },
        team: { sport },
        teamId: 'fixture-team',
        currentUser: null,
        currentTeamAccessInfo: null,
        readTeamPremiumEntitlement: async () => ({ state: 'enabled' }),
        isCurrentLoad: () => true,
        renderPremiumGateState: () => false,
        completedGames,
        escapeHtml: value => value,
        seasonFilterLabel: 'All Seasons',
        buildLeaderboardSnapshotForSeason: async () => null,
        updateConfiguredTeamLeaderboardSection: () => {}
    });

    const heading = [...container.querySelectorAll('h3')].find(node => node.textContent.trim() === 'Scoring Analysis');
    expect(heading).toBeDefined();
    const labelsAndValues = [...heading.nextElementSibling.querySelectorAll('span')]
        .map(node => node.textContent.trim());
    expect(labelsAndValues).toEqual([
        `${unit}s Per Game`, '3.0',
        `${unit}s Conceded`, '2.0',
        `${unit} Differential`, '+3'
    ]);
    expect([...heading.nextElementSibling.querySelectorAll('[style]')].map(node => node.style.width))
        .toEqual(['60%', '40%']);
});
