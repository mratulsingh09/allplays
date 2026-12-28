import { expect, test } from '@playwright/test';

function captureUnexpectedPageErrors(page) {
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.stack || error.message));
  return pageErrors;
}

test('legacy family page boots from the server projection without requesting raw token data', async ({ page, baseURL }) => {
  const pageErrors = captureUnexpectedPageErrors(page);
  await page.clock.setFixedTime(new Date('2100-07-20T16:00:00Z'));
  await page.addInitScript(() => {
    window.__familyShareProjectionSmoke = { projectionCalls: 0, rawTokenCalls: 0, payloads: [] };
  });
  await page.route(/https:\/\/www\.googletagmanager\.com\/.*/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: '' }));
  await page.route(/https:\/\/cdn\.tailwindcss\.com\/.*/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: 'window.tailwind = {};' }));
  await page.route(/\/js\/telemetry\.js(\?.*)?$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: '' }));
  await page.route(/\/js\/schedule-watch-cta\.js(\?.*)?$/, (route) => route.fulfill({
    status: 200,
    contentType: 'application/javascript',
    body: 'export function hasReplayVideoEvidence() { return false; } export function resolveScheduleWatchCta() { return null; }'
  }));
  await page.route(/\/js\/utils\.js(\?.*)?$/, (route) => route.fulfill({
    status: 200,
    contentType: 'application/javascript',
    body: `
      export function renderHeader() {}
      export function renderFooter() {}
      export function escapeHtml(value) { return String(value || ''); }
      export async function fetchAndParseCalendar() { throw new Error('raw calendar fetch must not run'); }
      export function extractOpponent(value) { return String(value || ''); }
      export function isPracticeEvent(value) { return /practice/i.test(String(value || '')); }
      export function expandRecurrence() { return []; }
      export function getCalendarEventTrackingId(value) { return value?.uid || ''; }
      export function isTrackedCalendarEvent() { return false; }
    `
  }));
  await page.route(/\/js\/db\.js(\?.*)?$/, (route) => route.fulfill({
    status: 200,
    contentType: 'application/javascript',
    body: `
      export async function getFamilyShareView() {
        window.__familyShareProjectionSmoke.projectionCalls += 1;
        const payload = {
          projectionVersion: 2,
          presentation: { label: 'Projected Family', expiresAt: '2100-08-01T00:00:00.000Z' },
          children: [{ teamId: 'team-1', teamName: 'Bears', playerId: 'player-1', playerName: 'Pat Star' }],
          teams: [{ teamId: 'team-1', teamName: 'Bears', games: [{ id: 'game-1', type: 'game', date: '2100-07-20T18:00:00.000Z', opponent: 'Comets', location: 'Court 1', status: 'scheduled', liveStatus: 'final' }] }],
          externalEvents: [],
          calendarWarnings: []
        };
        window.__familyShareProjectionSmoke.payloads.push(JSON.stringify(payload));
        return payload;
      }
      export async function getFamilyShareToken() {
        window.__familyShareProjectionSmoke.rawTokenCalls += 1;
        throw new Error('raw token access forbidden');
      }
      export async function resolveFamilyShareTokenChildren() { return []; }
      export async function getTeam() { throw new Error('direct team read forbidden'); }
      export async function getGames() { throw new Error('direct games read forbidden'); }
      export async function getTrackedCalendarEventUids() { throw new Error('direct tracking read forbidden'); }
    `
  }));

  await page.goto(`${baseURL}/family.html?token=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`, { waitUntil: 'domcontentloaded' });

  expect(pageErrors).toEqual([]);
  await expect(page.getByRole('heading', { name: 'Projected Family' })).toBeVisible();
  await expect(page.getByText('Pat Star').first()).toBeVisible();
  await expect(page.getByText('vs. Comets')).toBeHidden();
  await page.locator('#schedule-filter-past-all').press('Enter');
  await expect(page.getByText('vs. Comets')).toBeVisible();
  await page.locator('#schedule-view-calendar').click();
  await page.locator('#schedule-calendar-grid [onclick]').filter({ hasText: 'Comets' }).click();
  const detail = page.locator('#schedule-day-modal-content');
  await expect(detail).toContainText('Comets');
  await page.evaluate(() => window.setScheduleFilter('upcoming-games'));
  await expect(detail).toContainText('No events on this day.');
  const evidence = await page.evaluate(() => window.__familyShareProjectionSmoke);
  expect(evidence.projectionCalls).toBe(1);
  expect(evidence.rawTokenCalls).toBe(0);
  expect(evidence.payloads.join('')).not.toContain('ownerUserId');
  expect(evidence.payloads.join('')).not.toContain('extraCalendarUrls');
  expect(evidence.payloads.join('')).not.toContain('SENTINEL');
});

test('legacy family page does not reopen raw token reads after an authoritative projection rejection', async ({ page, baseURL }) => {
  const pageErrors = captureUnexpectedPageErrors(page);
  await page.addInitScript(() => {
    window.__familyShareProjectionSmoke = { projectionCalls: 0, rawTokenCalls: 0 };
  });
  await page.route(/https:\/\/www\.googletagmanager\.com\/.*/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: '' }));
  await page.route(/https:\/\/cdn\.tailwindcss\.com\/.*/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: 'window.tailwind = {};' }));
  await page.route(/\/js\/telemetry\.js(\?.*)?$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: '' }));
  await page.route(/\/js\/schedule-watch-cta\.js(\?.*)?$/, (route) => route.fulfill({
    status: 200,
    contentType: 'application/javascript',
    body: 'export function hasReplayVideoEvidence() { return false; } export function resolveScheduleWatchCta() { return null; }'
  }));
  await page.route(/\/js\/utils\.js(\?.*)?$/, (route) => route.fulfill({
    status: 200,
    contentType: 'application/javascript',
    body: `
      export function renderHeader() {}
      export function renderFooter() {}
      export function escapeHtml(value) { return String(value || ''); }
      export async function fetchAndParseCalendar() { return []; }
      export function extractOpponent(value) { return String(value || ''); }
      export function isPracticeEvent() { return false; }
      export function expandRecurrence() { return []; }
      export function getCalendarEventTrackingId() { return ''; }
      export function isTrackedCalendarEvent() { return false; }
    `
  }));
  await page.route(/\/js\/db\.js(\?.*)?$/, (route) => route.fulfill({
    status: 200,
    contentType: 'application/javascript',
    body: `
      export async function getFamilyShareView() {
        window.__familyShareProjectionSmoke.projectionCalls += 1;
        throw { code: 'functions/permission-denied', details: { reason: 'revoked' } };
      }
      export async function getFamilyShareToken() {
        window.__familyShareProjectionSmoke.rawTokenCalls += 1;
        return { active: true, label: 'Must not render', children: [] };
      }
      export async function resolveFamilyShareTokenChildren() { return []; }
      export async function getTeam() { return null; }
      export async function getGames() { return []; }
      export async function getTrackedCalendarEventUids() { return []; }
    `
  }));

  await page.goto(`${baseURL}/family.html?token=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`, { waitUntil: 'domcontentloaded' });

  expect(pageErrors).toEqual([]);
  await expect(page.getByRole('heading', { name: 'This link has been revoked' })).toBeVisible();
  const evidence = await page.evaluate(() => window.__familyShareProjectionSmoke);
  expect(evidence.projectionCalls).toBe(1);
  expect(evidence.rawTokenCalls).toBe(0);
});

test('legacy family page shows a retry message without fallback reads after projection throttling', async ({ page, baseURL }) => {
  const pageErrors = captureUnexpectedPageErrors(page);
  await page.addInitScript(() => {
    window.__familyShareProjectionSmoke = { projectionCalls: 0, rawTokenCalls: 0, childCalls: 0, scheduleReads: 0 };
  });
  await page.route(/https:\/\/www\.googletagmanager\.com\/.*/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: '' }));
  await page.route(/https:\/\/cdn\.tailwindcss\.com\/.*/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: 'window.tailwind = {};' }));
  await page.route(/\/js\/telemetry\.js(\?.*)?$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: '' }));
  await page.route(/\/js\/schedule-watch-cta\.js(\?.*)?$/, (route) => route.fulfill({
    status: 200,
    contentType: 'application/javascript',
    body: 'export function hasReplayVideoEvidence() { return false; } export function resolveScheduleWatchCta() { return null; }'
  }));
  await page.route(/\/js\/utils\.js(\?.*)?$/, (route) => route.fulfill({
    status: 200,
    contentType: 'application/javascript',
    body: `
      export function renderHeader() {}
      export function renderFooter() {}
      export function escapeHtml(value) { return String(value || ''); }
      export async function fetchAndParseCalendar() { throw new Error('calendar fallback forbidden'); }
      export function extractOpponent(value) { return String(value || ''); }
      export function isPracticeEvent() { return false; }
      export function expandRecurrence() { return []; }
      export function getCalendarEventTrackingId() { return ''; }
      export function isTrackedCalendarEvent() { return false; }
    `
  }));
  await page.route(/\/js\/db\.js(\?.*)?$/, (route) => route.fulfill({
    status: 200,
    contentType: 'application/javascript',
    body: `
      export async function getFamilyShareView() {
        window.__familyShareProjectionSmoke.projectionCalls += 1;
        throw { code: 'functions/resource-exhausted', details: { retryAfterSeconds: 29 } };
      }
      export async function getFamilyShareToken() {
        window.__familyShareProjectionSmoke.rawTokenCalls += 1;
        throw new Error('raw token fallback forbidden');
      }
      export async function resolveFamilyShareTokenChildren() {
        window.__familyShareProjectionSmoke.childCalls += 1;
        return [];
      }
      export async function getTeam() { window.__familyShareProjectionSmoke.scheduleReads += 1; return null; }
      export async function getGames() { window.__familyShareProjectionSmoke.scheduleReads += 1; return []; }
      export async function getTrackedCalendarEventUids() { window.__familyShareProjectionSmoke.scheduleReads += 1; return []; }
    `
  }));

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${baseURL}/family.html?token=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`, { waitUntil: 'domcontentloaded' });

  expect(pageErrors).toEqual([]);
  await expect(page.getByRole('heading', { name: 'Family page temporarily busy' })).toBeVisible();
  await expect(page.getByText('Please wait about 29 seconds, then retry.')).toBeVisible();
  expect(await page.evaluate(() => window.__familyShareProjectionSmoke)).toEqual({
    projectionCalls: 1,
    rawTokenCalls: 0,
    childCalls: 0,
    scheduleReads: 0
  });
});

test('legacy family page shows replay CTAs only for publicly accessible completed games', async ({ page, baseURL }) => {
  const pageErrors = captureUnexpectedPageErrors(page);
  // Keep every replay eligibility fixture in Past Events, including cancelled controls.
  await page.clock.setFixedTime(new Date('2100-07-21T12:00:00Z'));
  await page.route(/https:\/\/www\.googletagmanager\.com\/.*/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: '' }));
  await page.route(/https:\/\/cdn\.tailwindcss\.com\/.*/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: 'window.tailwind = {};' }));
  await page.route(/\/js\/telemetry\.js(\?.*)?$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: '' }));
  await page.route(/\/js\/utils\.js(\?.*)?$/, (route) => route.fulfill({
    status: 200,
    contentType: 'application/javascript',
    body: `
      export function renderHeader() {}
      export function renderFooter() {}
      export function escapeHtml(value) { return String(value || ''); }
      export async function fetchAndParseCalendar() { throw new Error('raw calendar fetch must not run'); }
      export function extractOpponent(value) { return String(value || ''); }
      export function isPracticeEvent(value) { return /practice/i.test(String(value || '')); }
      export function expandRecurrence() { return []; }
      export function getCalendarEventTrackingId(value) { return value?.uid || ''; }
      export function isTrackedCalendarEvent() { return false; }
    `
  }));
  await page.route(/\/js\/db\.js(\?.*)?$/, (route) => route.fulfill({
    status: 200,
    contentType: 'application/javascript',
    body: `
      export async function getFamilyShareView() {
        const longSharedPath = 'organizations/' + 'o'.repeat(128) + '/sharedGames/' + 'g'.repeat(128);
        const longSharedId = 'shared_' + encodeURIComponent(longSharedPath);
        const game = (id, opponent, status, liveStatus, hasReplayVideo, canOpenPublicViewer = true) => ({
          id,
          gameId: id,
          type: 'game',
          teamId: 'team-1',
          date: '2100-07-20T18:00:00.000Z',
          opponent,
          location: 'Court 1',
          status,
          liveStatus,
          hasReplayVideo,
          canOpenPublicViewer
        });
        return {
          projectionVersion: 2,
          presentation: { label: 'Replay Family', expiresAt: '2100-08-01T00:00:00.000Z' },
          children: [{ teamId: 'team-1', teamName: 'Bears', playerId: 'player-1', playerName: 'Pat Star' }],
          teams: [{
            teamId: 'team-1',
            teamName: 'Bears',
            games: [
              game('canonical-replay', 'Canonical Replay', 'completed', 'scheduled', true),
              game('completed-live', 'Completed Live', 'completed', 'live', true),
              game('completed-cancelled', 'Completed Cancelled', 'completed', 'cancelled', true),
              game('cancelled-game', 'Cancelled Game', 'cancelled', 'scheduled', true),
              game('reverse-lifecycle', 'Reverse Lifecycle', 'scheduled', 'completed', true),
              game('no-evidence', 'No Evidence', 'completed', 'scheduled', false),
              game('private-replay', 'Private Replay', 'completed', 'scheduled', true, false),
              game('timeline-replay', 'Timeline Replay', null, 'completed', false),
              game(longSharedId, 'Long Shared Replay', 'completed', 'scheduled', true)
            ]
          }],
          externalEvents: [],
          calendarWarnings: []
        };
      }
      export async function getFamilyShareToken() { throw new Error('raw token access forbidden'); }
      export async function resolveFamilyShareTokenChildren() { return []; }
      export async function getTeam() { throw new Error('direct team read forbidden'); }
      export async function getGames() { throw new Error('direct games read forbidden'); }
      export async function getTrackedCalendarEventUids() { throw new Error('direct tracking read forbidden'); }
    `
  }));

  await page.goto(`${baseURL}/family.html?token=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`, { waitUntil: 'domcontentloaded' });

  await expect(page.getByRole('heading', { name: 'Replay Family' })).toBeVisible();
  await page.locator('#schedule-filter-past-all').press('Enter');
  expect(pageErrors).toEqual([]);
  const cardFor = (opponent) => page.locator('#schedule-list > div').filter({ hasText: `vs. ${opponent}` });
  const canonicalCard = cardFor('Canonical Replay');
  await expect(canonicalCard.getByRole('link', { name: 'Watch Replay' })).toHaveAttribute(
    'href',
    'live-game-overlay.html?teamId=team-1&gameId=canonical-replay&replay=true'
  );
  for (const opponent of [
    'Completed Live',
    'Completed Cancelled',
    'Cancelled Game',
    'Reverse Lifecycle',
    'No Evidence',
    'Private Replay'
  ]) {
    await expect(cardFor(opponent)).toBeVisible();
    await expect(cardFor(opponent).getByRole('link', { name: 'Watch Replay' })).toHaveCount(0);
  }
  await expect(cardFor('Timeline Replay').getByRole('link', { name: 'Watch Replay' })).toHaveCount(1);
  const longSharedPath = `organizations/${'o'.repeat(128)}/sharedGames/${'g'.repeat(128)}`;
  const longSharedId = `shared_${encodeURIComponent(longSharedPath)}`;
  await expect(cardFor('Long Shared Replay').getByRole('link', { name: 'Watch Replay' })).toHaveAttribute(
    'href',
    `live-game-overlay.html?teamId=team-1&gameId=${encodeURIComponent(longSharedId)}&replay=true`
  );
  await expect(page.getByRole('link', { name: 'Watch Replay' })).toHaveCount(3);
});

test('legacy family page fails closed on generic projection failure and unsupported projection version without raw token reads', async ({ page, baseURL }) => {
  const pageErrors = captureUnexpectedPageErrors(page);
  for (const mode of ['generic-error', 'unsupported-version']) {
    await page.addInitScript(() => {
      window.__familyShareProjectionSmoke = { projectionCalls: 0, rawTokenCalls: 0, scheduleReads: 0 };
    });
    await page.route(/https:\/\/www\.googletagmanager\.com\/.*/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: '' }));
    await page.route(/https:\/\/cdn\.tailwindcss\.com\/.*/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: 'window.tailwind = {};' }));
    await page.route(/\/js\/telemetry\.js(\?.*)?$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: '' }));
    await page.route(/\/js\/schedule-watch-cta\.js(\?.*)?$/, (route) => route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: 'export function hasReplayVideoEvidence() { return false; } export function resolveScheduleWatchCta() { return null; }'
    }));
    await page.route(/\/js\/utils\.js(\?.*)?$/, (route) => route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: `
        export function renderHeader() {}
        export function renderFooter() {}
        export function escapeHtml(value) { return String(value || ''); }
        export function expandRecurrence() { return []; }
      `
    }));
    await page.route(/\/js\/db\.js(\?.*)?$/, (route) => route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: `
        export async function getFamilyShareView() {
          window.__familyShareProjectionSmoke.projectionCalls += 1;
          if (${JSON.stringify(mode)} === 'unsupported-version') {
            return {
              projectionVersion: 1,
              presentation: { label: 'Unsupported Legacy' },
              children: [{ teamId: 'team-1', teamName: 'Bears', playerId: 'player-1', playerName: 'Hidden Child' }],
              teams: []
            };
          }
          throw new Error('projection service unavailable');
        }
        export async function getFamilyShareToken() {
          window.__familyShareProjectionSmoke.rawTokenCalls += 1;
          throw new Error('raw token access forbidden');
        }
        export async function getTeam() { window.__familyShareProjectionSmoke.scheduleReads += 1; return null; }
        export async function getGames() { window.__familyShareProjectionSmoke.scheduleReads += 1; return []; }
      `
    }));

    await page.goto(`${baseURL}/family.html?token=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`, { waitUntil: 'domcontentloaded' });

    expect(pageErrors).toEqual([]);
    await expect(page.getByRole('heading', { name: 'Unable to load family page' })).toBeVisible();
    await expect(page.getByText('Hidden Child')).toHaveCount(0);
    expect(await page.evaluate(() => window.__familyShareProjectionSmoke)).toEqual({
      projectionCalls: 1,
      rawTokenCalls: 0,
      scheduleReads: 0
    });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

const projectedToken = 'a'.repeat(40);
const nextProjectedToken = 'b'.repeat(40);
const activeProjection = {
  projectionVersion: 2,
  presentation: { label: 'Projection Test Family', expiresAt: '2100-08-01T00:00:00.000Z' },
  children: [
    { teamId: 'private-team', teamName: 'Family Bears', playerId: 'pat', playerName: 'Pat Star' },
    { teamId: 'other-team', teamName: 'Family Owls', playerId: 'ari', playerName: 'Ari Sky' }
  ],
  teams: [{
    teamId: 'private-team',
    teamName: 'Family Bears',
    games: [
      {
        id: 'private-game', type: 'game', date: '2100-07-20T18:00:00.000Z',
        opponent: 'Private Comets', isPrivate: true, canOpenPublicViewer: false
      },
      {
        id: 'series', type: 'practice', title: 'Bears Training', date: '2100-07-21T18:00:00.000Z',
        isSeriesMaster: true, recurrence: { freq: 'weekly', count: 2 }
      }
    ]
  }],
  externalEvents: [{
    id: 'shared-calendar-event', type: 'practice', eventKey: 'shared-calendar-event',
    date: '2100-07-22T18:00:00.000Z', title: 'Shared Calendar Clinic',
    childIds: ['pat', 'ari'], childNames: ['Pat Star', 'Ari Sky'], sourceLabel: 'Shared calendar'
  }],
  calendarWarnings: ['Calendar 2']
};

function callableError(status, details) {
  return { error: { status, message: 'Synthetic projection failure', details } };
}

async function mockProjectionTransport(page, results) {
  const calls = [];
  const forbiddenReads = [];
  await page.clock.setFixedTime(new Date('2100-07-19T12:00:00.000Z'));
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname.endsWith('.cloudfunctions.net') && url.pathname === '/getFamilyShareView') {
      if (request.method() === 'OPTIONS') {
        return route.fulfill({
          status: 204,
          headers: {
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'POST',
            'access-control-allow-headers': request.headers()['access-control-request-headers'] || 'content-type'
          }
        });
      }
      const tokenId = request.postDataJSON()?.data?.tokenId;
      calls.push(tokenId);
      const result = results[tokenId];
      return route.fulfill({
        status: result?.error ? 400 : 200,
        headers: { 'access-control-allow-origin': '*' },
        json: result || callableError('INVALID_ARGUMENT', { reason: 'invalid' })
      });
    }
    // The React shell initializes Firebase Installations independently of the viewer.
    if (url.hostname === 'firebaseinstallations.googleapis.com' && url.pathname.endsWith('/installations')
      && request.method() === 'POST') {
      return route.fulfill({
        headers: { 'access-control-allow-origin': '*' },
        json: { fid: request.postDataJSON().fid, refreshToken: 'smoke-refresh', authToken: { token: 'smoke-auth', expiresIn: '3600s' } }
      });
    }
    if (url.hostname.endsWith('.cloudfunctions.net') || url.hostname === 'firestore.googleapis.com'
      || /\.ics$/.test(url.pathname)) {
      forbiddenReads.push(url.pathname);
      return route.abort();
    }
    if (['localhost', '127.0.0.1'].includes(url.hostname)) return route.continue();
    // Never send a smoke-test request to a real backend or analytics endpoint.
    return route.abort();
  });
  return { calls, forbiddenReads };
}

const projectionCases = [
  ['invalid', callableError('INVALID_ARGUMENT', { reason: 'invalid' }), 'This link is no longer valid', 'This link is no longer valid'],
  ['expired', callableError('PERMISSION_DENIED', { reason: 'expired' }), 'This link has expired', 'This link has expired'],
  ['revoked', callableError('PERMISSION_DENIED', { reason: 'revoked' }), 'This link has been revoked', 'This link was revoked'],
  ['throttled', callableError('RESOURCE_EXHAUSTED', { retryAfterSeconds: 29 }), 'Family page temporarily busy', 'Family page temporarily busy'],
  ['unavailable', callableError('UNAVAILABLE'), 'Unable to load family page', 'This link is no longer valid'],
  ['string version', { data: { ...activeProjection, projectionVersion: '2' } }, 'Unable to load family page', 'This link is no longer valid']
];

for (const surface of ['legacy', 'app']) {
  test.describe(`${surface} Family Share projection transport`, () => {
    const isApp = surface === 'app';
    test.skip(isApp && !process.env.SMOKE_APP_BASE_URL, 'SMOKE_APP_BASE_URL is required for React smoke');
    function familyUrl(baseURL, tokenId) {
      if (isApp) {
        const url = new URL(process.env.SMOKE_APP_BASE_URL);
        url.hash = `/family/${tokenId}`;
        return url.toString();
      }
      return new URL(`family.html?token=${tokenId}`, baseURL).toString();
    }

    test('renders the scoped schedule, warnings and recurring dates', async ({ page, baseURL }) => {
      const evidence = await mockProjectionTransport(page, { [projectedToken]: { data: activeProjection } });
      const pageErrors = captureUnexpectedPageErrors(page);
      await page.goto(familyUrl(baseURL, projectedToken));
      await expect(page.getByRole('heading', { name: 'Projection Test Family' })).toBeVisible();
      await expect(page.getByText('Pat Star', { exact: true }).first()).toBeVisible();
      await expect(page.getByText('Ari Sky', { exact: true }).first()).toBeVisible();
      await expect(page.getByText(/vs\.? Private Comets/)).toHaveCount(1);
      await expect(page.getByText('Bears Training', { exact: true })).toHaveCount(2);
      await expect(page.getByText('Shared Calendar Clinic', { exact: true })).toHaveCount(1);
      await expect(page.getByText(/Calendar 2/).first()).toBeVisible();
      await expect(page.getByRole('link', { name: /watch/i })).toHaveCount(0);
      if (!isApp) {
        await page.locator('#player-filter').selectOption('ari');
        await expect(page.getByText(/vs\.? Private Comets/)).toHaveCount(0);
        await expect(page.getByText('Shared Calendar Clinic', { exact: true })).toHaveCount(1);
        const [download] = await Promise.all([
          page.waitForEvent('download'),
          page.getByRole('button', { name: 'Add to Calendar (.ics)' }).click()
        ]);
        const stream = await download.createReadStream();
        let ics = '';
        for await (const chunk of stream) ics += chunk;
        expect(download.suggestedFilename()).toBe('ari-sky-schedule.ics');
        expect(ics.match(/BEGIN:VEVENT/g)).toHaveLength(1);
        expect(ics).toContain('DTSTART:21000722T180000Z');
        expect(ics).not.toContain('Private Comets');
      }
      expect(evidence.calls.length).toBeGreaterThan(0);
      expect(new Set(evidence.calls)).toEqual(new Set([projectedToken]));
      expect(evidence.forbiddenReads).toEqual([]);
      expect(pageErrors).toEqual([]);
    });

    test('treats an empty allowed scope as final, including after app navigation', async ({ page, baseURL }) => {
      const evidence = await mockProjectionTransport(page, {
        [projectedToken]: { data: activeProjection },
        [nextProjectedToken]: {
          data: { projectionVersion: 2, presentation: { label: 'Empty Family Scope' }, children: [], teams: [], externalEvents: [] }
        }
      });
      await page.goto(familyUrl(baseURL, projectedToken));
      await expect(page.getByRole('heading', { name: 'Projection Test Family' })).toBeVisible();
      await page.goto(familyUrl(baseURL, nextProjectedToken));
      await expect(page.getByRole('heading', { name: 'Empty Family Scope' })).toBeVisible();
      await expect(page.getByText(/Pat Star|Private Comets|Shared Calendar Clinic/)).toHaveCount(0);
      expect(new Set(evidence.calls)).toEqual(new Set([projectedToken, nextProjectedToken]));
      expect(evidence.forbiddenReads).toEqual([]);
    });

    for (const [label, result, legacyHeading, appHeading] of projectionCases) {
      test(`fails closed for ${label}`, async ({ page, baseURL }) => {
        const evidence = await mockProjectionTransport(page, {
          [projectedToken]: { data: activeProjection },
          [nextProjectedToken]: result
        });
        await page.goto(familyUrl(baseURL, projectedToken));
        await expect(page.getByRole('heading', { name: 'Projection Test Family' })).toBeVisible();
        await page.goto(familyUrl(baseURL, nextProjectedToken));
        await expect(page.getByRole('heading', { name: isApp ? appHeading : legacyHeading })).toBeVisible();
        await expect(page.getByText(/Pat Star|Private Comets|Shared Calendar Clinic/)).toHaveCount(0);
        if (label === 'throttled') {
          await expect(page.getByText('Please wait about 29 seconds, then retry.')).toBeVisible();
        }
        expect(new Set(evidence.calls)).toEqual(new Set([projectedToken, nextProjectedToken]));
        expect(evidence.forbiddenReads).toEqual([]);
      });
    }
  });
}
