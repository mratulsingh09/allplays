import { test, expect } from '@playwright/test';
import { buildUrl, createBootIssueCollector } from './helpers/boot-path.js';

const DB_STUB = `
export async function getTeam(teamId) {
    return {
        id: teamId,
        name: 'Wildcats',
        ownerId: 'user-1',
        adminEmails: [],
        calendarUrls: ['https://calendar.example.test/team.ics'],
        scheduleNotifications: {}
    };
}
export async function getTeams() { return []; }
export async function getGames() { return []; }
export async function getEvents() { return []; }
export async function addGame() { return 'game-1'; }
export async function updateGame() {}
export async function updateTeam() {}
export async function deleteGame() {}
export async function addPractice() { return 'practice-1'; }
export async function updateEvent() {}
export async function deleteEvent() {}
export async function getConfigs() { return []; }
export async function addCalendarToTeam() {}
export async function removeCalendarFromTeam() {}
export async function getTrackedCalendarEventUids() { return []; }
export async function cancelOccurrence() {}
export async function updateOccurrence() {}
export async function restoreOccurrence() {}
export async function clearOccurrenceOverride() {}
export async function updateSeries() {}
export async function deleteSeries() {}
export async function getUnreadChatCount() { return 0; }
export async function getPracticeSessions() { return []; }
export async function cancelGame() { return { cancelled: false }; }
export async function getLatestGameAssignments() { return {}; }
export async function postChatMessage() {}
export async function applyTournamentAdvancementPatches() {}
export async function getRsvpBreakdownByPlayer() { return {}; }
export async function getPlayers() { return []; }
export async function getRsvps() { return []; }
export async function saveTournamentPoolOverride() {}
export async function clearTournamentPoolOverride() {}
export async function getOfficials() { return []; }
export async function addOfficial() { return 'official-created'; }
export async function updateOfficial() {}
export async function deleteOfficial() {}
export async function createOfficiatingAssignmentNotificationRecords() { return []; }
`;

const CALENDAR_GAME_MATERIALIZATION_STUB = `
export async function materializeCalendarGame() {
    return 'calendar-created';
}
`;

const UTILS_STUB = `
function relativeDate(daysFromNow, hour, minute) {
    const date = new Date();
    date.setUTCDate(date.getUTCDate() + daysFromNow);
    date.setUTCHours(hour, minute, 0, 0);
    return date;
}

const calendarEvents = [
    {
        uid: 'cancelled-game-1',
        dtstart: relativeDate(-7, 18, 0),
        summary: 'Wildcats vs Cancelled Lions',
        location: 'Field 1',
        status: 'CANCELLED',
        isPractice: false
    },
    {
        uid: 'cancelled-practice-1',
        dtstart: relativeDate(-8, 17, 30),
        summary: '[CANCELED] Team Practice',
        location: 'Main Gym',
        isPractice: true
    }
];

export function renderHeader() {}
export function renderFooter() {}
export function getUrlParams() {
    return { teamId: 'team-1' };
}
export function formatDate(date) {
    return new Date(date).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        timeZone: 'UTC'
    });
}
export function formatShortDate(date) {
    return formatDate(date);
}
export function formatTime(date) {
    return new Date(date).toLocaleTimeString('en-US', {
        hour: 'numeric',
        minute: '2-digit',
        timeZone: 'UTC'
    });
}
export function formatTimeRange(start, end) {
    return end ? formatTime(start) + ' - ' + formatTime(end) : formatTime(start);
}
export function getDefaultEndTime() {
    return '19:00';
}
export async function fetchAndParseCalendar() {
    return calendarEvents;
}
export function extractOpponent(summary, teamName = '') {
    const cleaned = String(summary || '').replace(/^\s*\[(?:CANCELED|CANCELLED)\]\s*/i, '');
    return cleaned.replace(new RegExp('^' + teamName + '\\s+vs\\.?\\s+', 'i'), '');
}
export function isPracticeEvent(summary) {
    return /practice|training|skills club/i.test(summary || '');
}
export function getCalendarEventStatus(event) {
    const status = String(event?.status || '').trim().toUpperCase();
    if (status === 'CANCELLED' || status === 'CANCELED') return 'cancelled';
    return /\[(?:CANCELED|CANCELLED)\]/i.test(String(event?.summary || '')) ? 'cancelled' : 'scheduled';
}
export function getCalendarEventTrackingId(event) {
    return event?.id || event?.uid || '';
}
export function isTrackedCalendarEvent() {
    return false;
}
export function generateSeriesId() {
    return 'series-1';
}
export function expandRecurrence() {
    return [];
}
export function formatRecurrence() {
    return '';
}
export async function shareOrCopy() {}
export function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[char]);
}
`;

const AUTH_STUB = `
export function checkAuth(callback) {
    callback({ uid: 'user-1', email: 'coach@example.com', displayName: 'Coach' });
}
`;

const TEAM_ADMIN_BANNER_STUB = `
export function renderTeamAdminBanner() {}
`;

const TEAM_ACCESS_STUB = `
export function getTeamAccessInfo() {
    return { hasAccess: true, accessLevel: 'full' };
}
`;

const LIVE_GAME_STATE_STUB = `
export function resolvePreferredStatConfigId() {
    return null;
}
`;

const CANCEL_GAME_STUB = `
export async function cancelScheduledGame() {
    return { cancelled: false, notificationError: null };
}
`;

const PRACTICE_PAYLOAD_STUB = `
export function applyPracticeRecurrenceFields(payload) {
    return payload;
}
`;

const PRACTICE_SUBMIT_STUB = `
export async function savePracticeForm() {
    return { success: true };
}
`;

const FIREBASE_STUB = `
export const Timestamp = {
    fromDate(date) {
        return { toDate: () => date };
    }
};
export const auth = {
    currentUser: { getIdToken: async () => 'id-token' },
    app: { options: { projectId: 'demo-project' } }
};
export function deleteField() {
    return Symbol('deleteField');
}
`;

const FIREBASE_APP_STUB = `
export function getApp() {
    return {};
}
`;

const FIREBASE_AI_STUB = `
export class GoogleAIBackend {}
export const Schema = {
    object(value) { return value; },
    array(value) { return value; },
    string() { return { type: 'string' }; },
    number() { return { type: 'number' }; },
    boolean() { return { type: 'boolean' }; }
};
export function getAI() {
    return {};
}
export function getGenerativeModel() {
    return {
        async generateContent() {
            return {
                response: {
                    text() {
                        return '{}';
                    }
                }
            };
        }
    };
}
`;

const TOURNAMENT_STUB = `
export function buildPoolStandingsIndex() {
    return new Map();
}
export function collectTournamentAdvancementPatches() {
    return [];
}
export function collectTournamentPoolSeeds() {
    return [];
}
export function describeTournamentSource() {
    return '';
}
export function planTournamentPoolAdvancement() {
    return { patches: [], warnings: [] };
}
`;

const TOURNAMENT_STANDINGS_STUB = `
export function buildTournamentPoolStandings() {
    return {};
}

export function buildTournamentPoolOverrideKey(poolName = '') {
    return String(poolName || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'pool';
}

export function buildTournamentGroupOverrideKey(groupKey = '') {
    const normalized = String(groupKey || '').trim();
    return normalized ? 'group-' + normalized : null;
}
`;

const SCHEDULE_NOTIFICATIONS_STUB = `
export function normalizeScheduleNotificationSettings(settings = {}) {
    return { enabled: false, reminderHours: 24, ...settings };
}
export function buildScheduleNotificationMetadata() {
    return {};
}
export function buildScheduleChangeMessage() {
    return '';
}
export function buildScheduleNotificationTargets() {
    return [];
}
export async function postScheduleNotificationTargets() {
    return { sent: false, sentCount: 0, failedCount: 0, failures: [], errorMessage: '' };
}
export function buildRsvpReminderMessage() {
    return '';
}

export async function sendPublicRsvpReminderEmails() {
    return { sent: false, sentCount: 0, failedCount: 0, failures: [], errorMessage: '' };
}

export function describeScheduleReminderWindow() {
    return 'Team default reminder window: 24 hours before event start.';
}

export function buildAvailabilityReminderRecipients() {
    return [];
}

export function buildAvailabilityReminderEmailPreview() {
    return { recipients: [], subject: '', body: '' };
}
`;

const SCHEDULE_CSV_IMPORT_STUB = `
export const SCHEDULE_CSV_IMPORT_FIELDS = [];
export function buildScheduleImportPreview() {
    return [];
}
export function inferScheduleCsvMapping() {
    return {};
}
export function normalizeScheduleImportDraft() {
    return {};
}
export function parseCsvText() {
    return [];
}
`;

async function mockEditScheduleDependencies(page, { db = DB_STUB, realBrackets = false, standings = TOURNAMENT_STANDINGS_STUB } = {}) {
    await page.route('**/js/db.js*', (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: db }));
    await page.route('**/js/calendar-game-materialization.js*', (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: CALENDAR_GAME_MATERIALIZATION_STUB }));
    await page.route('**/js/utils.js?v=*', (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: UTILS_STUB }));
    await page.route(/\/js\/auth\.js(?:\?v=\d+)?$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: AUTH_STUB }));
    await page.route('**/js/team-admin-banner.js*', (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: TEAM_ADMIN_BANNER_STUB }));
    await page.route('**/js/team-access.js*', (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: TEAM_ACCESS_STUB }));
    await page.route(/\/js\/live-game-state\.js(?:\?v=\d+)?$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: LIVE_GAME_STATE_STUB }));
    await page.route('**/js/edit-schedule-cancel-game.js?v=5', (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: CANCEL_GAME_STUB }));
    await page.route('**/js/edit-schedule-practice-payload.js?v=1', (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: PRACTICE_PAYLOAD_STUB }));
    await page.route(/\/js\/edit-schedule-practice-submit\.js(?:\?v=\d+)?$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: PRACTICE_SUBMIT_STUB }));
    await page.route('**/js/firebase.js?v=*', (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: FIREBASE_STUB }));
    await page.route('**/js/vendor/firebase-app.js', (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: FIREBASE_APP_STUB }));
    await page.route('**/js/firebase-ai.js?v=*', (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: FIREBASE_AI_STUB }));
    if (!realBrackets) await page.route('**/js/tournament-brackets.js?v=3', (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: TOURNAMENT_STUB }));
    await page.route('**/js/schedule-notifications.js?v=*', (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: SCHEDULE_NOTIFICATIONS_STUB }));
    await page.route('**/js/tournament-standings.js?v=*', (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: standings }));
    await page.route('**/js/schedule-csv-import.js?v=2', (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: SCHEDULE_CSV_IMPORT_STUB }));
}

test('past cancelled imported calendar events stay visible but hide track and plan actions', async ({ page, baseURL }) => {
    await mockEditScheduleDependencies(page);
    const issues = createBootIssueCollector(page, { baseURL });

    await page.goto(buildUrl(baseURL, '/edit-schedule.html#teamId=team-1'), { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#schedule-list')).toBeVisible();
    await expect(page.locator('#schedule-list')).not.toContainText('Cancelled Lions');
    await expect(page.locator('#schedule-list')).not.toContainText('Team Practice');

    await page.getByRole('button', { name: 'Past Events' }).click();

    const cancelledGameRow = page.locator('#schedule-list > div', { hasText: 'Cancelled Lions' });
    const cancelledPracticeRow = page.locator('#schedule-list > div', { hasText: 'Team Practice' });

    await expect(cancelledGameRow).toContainText('Cancelled');
    await expect(cancelledPracticeRow).toContainText('Cancelled');

    await expect(cancelledGameRow.locator('.line-through')).toHaveCount(2);
    await expect(cancelledPracticeRow.locator('.line-through')).toHaveCount(2);

    await expect(cancelledGameRow.getByRole('button', { name: 'Track' })).toHaveCount(0);
    await expect(cancelledPracticeRow.getByRole('link', { name: 'Plan Practice' })).toHaveCount(0);

    await expect(page.getByRole('button', { name: 'Track' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Plan Practice' })).toHaveCount(0);

    expect(issues).toEqual([]);
});

test.use({ hasTouch: true });

for (const width of [390, 1280]) {
    test(`saved away bracket preview and pool controls at ${width}px`, async ({ page, baseURL }) => {
        const visitor = 'Visiting Club <North> & Long Synthetic Label';
        const row = (id, home, away, tournament = {}) => ({
            id, opponent: id, date: '2099-01-01T12:00:00Z', type: 'game',
            status: 'scheduled', competitionType: 'tournament',
            tournament: { slotAssignments: { home, away }, ...tournament }
        });
        const team = teamName => ({ sourceType: 'team', teamName });
        const seed = (poolName, rank) => ({ sourceType: 'pool_seed', poolName, seed: rank });
        const result = outcome => ({ sourceType: 'game_result', gameId: 'semi', outcome });
        const resolution = (home, away) => ({ homeLabel: home, awayLabel: away,
            homeTeamName: home, awayTeamName: away, matchupLabel: `${home} vs ${away}`, ready: true });
        const semi = { ...row('semi', seed('A', 1), seed('B', 1), { resolved: resolution('Host', visitor) }),
            status: 'completed', isHome: false, homeScore: 3, awayScore: 1, scoreOrientation: 'team-opponent' };
        const final = row('final', result('winner'), result('loser'), { resolved: resolution('Host', visitor) });
        const target = row('target', result('winner'), seed('B', 2));
        const rows = [semi, final, target, row('pool', team(visitor), team('Runner'), { poolName: 'B' })];
        const writes = [];
        let fail = false;
        await page.setViewportSize({ width, height: 800 });
        await page.exposeFunction('readFixtureSchedule', () => rows);
        await page.exposeFunction('saveFixtureSlots', patches => {
            if (fail) throw new Error('Fixture offline');
            for (const { gameId, tournament } of patches) {
                const game = rows.find(entry => entry.id === gameId);
                Object.assign(game.tournament, tournament);
                writes.push(gameId);
            }
        });
        await mockEditScheduleDependencies(page, {
            realBrackets: true,
            db: DB_STUB.replace("['https://calendar.example.test/team.ics']", '[]')
                .replace('function getEvents() { return []; }', 'function getEvents() { return window.readFixtureSchedule(); }')
                .replace('function applyTournamentAdvancementPatches() {}',
                    'function applyTournamentAdvancementPatches(_, patches) { return window.saveFixtureSlots(patches); }'),
            standings: TOURNAMENT_STANDINGS_STUB.replace('return {};', `return { b: {
                groupKey: 'pool-b', poolName: 'B', override: {}, computedRows: [{ teamName: 'Runner' }],
                rows: [{ teamName: ${JSON.stringify(visitor)} }, { teamName: 'Runner' }]
            } };`)
        });
        await page.goto(buildUrl(baseURL, '/edit-schedule.html#teamId=team-1'));
        const schedule = page.locator('#schedule-list');
        await expect(schedule.getByText(`${visitor} vs Host`, { exact: true })).toBeVisible();
        await expect(schedule.locator('north')).toHaveCount(0);
        expect(final.tournament.resolved.matchupLabel).toBe(`Host vs ${visitor}`);
        expect(writes).toEqual([]);

        const manual = page.getByRole('button', { name: 'Advance Pool', exact: true });
        const finalized = page.getByRole('button', { name: 'Advance bracket slots', exact: true });
        await expect(finalized).toBeVisible();
        await manual.focus();
        await expect(manual).toBeFocused();
        const cancelled = [];
        const cancel = async dialog => {
            cancelled.push(dialog.message());
            if (dialog.type() === 'prompt') await dialog.accept(`${visitor}\nRunner`);
            else await dialog.dismiss();
        };
        page.on('dialog', cancel);
        await manual.press('Enter');
        await expect.poll(() => cancelled.at(-1)).toContain('Preview bracket advancement for B:');
        page.off('dialog', cancel);
        expect(writes).toEqual([]);

        Object.assign(semi, { homeScore: 4, awayScore: 0, scoreOrientation: 'venue' });
        await page.reload();
        await expect(schedule.getByText(`Host vs ${visitor}`, { exact: true })).toBeVisible();
        const messages = [];
        page.on('dialog', async dialog => {
            messages.push(dialog.message());
            await dialog.accept();
        });
        fail = true;
        await finalized.tap();
        await expect.poll(() => messages.at(-1)).toContain('Fixture offline');
        expect(writes).toEqual([]);
        fail = false;
        await finalized.tap();
        await expect.poll(() => messages.at(-1)).toContain('Advanced B into 1 tournament game.');
        expect(writes).toEqual(['target']);
        expect(target.tournament.resolved.matchupLabel).toBe('Host vs Runner');
        await page.reload();
        await expect(schedule.getByText('Host vs Runner', { exact: true })).toBeVisible();
        rows.length = 0;
        await page.reload();
        await expect(schedule.getByText('No events scheduled.')).toBeVisible();
    });
}
